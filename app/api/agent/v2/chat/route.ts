import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { harnessDataClient } from '@/lib/agent/harness/acting-db';
import { streamText, convertToModelMessages } from 'ai';
import { getAgentModel } from '@/lib/agent/deepseek';
import { createAgentContext } from '@/lib/agent/orchestrator';
import { AGENT_MODEL } from '@/lib/agent/models';
import { startUsageMeter, settleUsage } from '@/lib/agent/usage';
import { google } from '@ai-sdk/google';
import { isAvailable, setSessionStatus, appendEvents } from '@/lib/agent/harness/store';
import { createEvent } from '@/lib/agent/harness/events';
import { enqueueRun, runsAvailableCheck, listRunsForSession } from '@/lib/agent/harness/runs';
import { persistStep, persistTurnError, maybeAutoTitle } from '@/lib/agent/harness/persist';
import { buildDiscoverableTools, discoveryPromptSection } from '@/lib/agent/harness/tool-proxy';
import { createTurnGuard } from '@/lib/agent/harness/turn-guard';
import { extractImageAttachments, loadImageParts } from '@/lib/agent/harness/attachments';
import {
  turnStopConditions,
  createTurnStopTracker,
  MAX_CONTINUATIONS_PER_SESSION,
  setTurnDeadline,
  clearTurnDeadline,
  shouldContinueAfterTurn,
} from '@/lib/agent/turn-limits';

// Must stay a literal: Next reads route segment config by static analysis, so
// importing a constant here would be silently ignored. Keep in sync with
// CHAT_MAX_DURATION in lib/agent/turn-limits.ts.
export const maxDuration = 1800;

/**
 * Same-region-as-the-data. See the long note in ../runs/stream/route.ts: the agent loop is
 * chatty with Supabase (which lives in ap-southeast-1) and each cross-Pacific round trip was
 * measured at ~300ms. This is the fallback path for a turn when the session log is
 * unavailable, so it gets the same treatment.
 *
 * Must stay a literal: Next reads route segment config by static analysis.
 */
export const preferredRegion = 'sin1';

export async function POST(req: Request) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('role, email, agency_id')
      .eq('id', user.id)
      .single();

    const isSuperAdmin =
      profile?.role === 'super_admin' ||
      profile?.email === 'rchopra489@gmail.com' ||
      user.email === 'rchopra489@gmail.com';

    const canImpersonate =
      isSuperAdmin || ['agency', 'admin', 'agent'].includes(profile?.role || '');

    // Every authenticated user gets their own harness + E2B workspace.
    // Super admins and agency roles may additionally operate on a sub-account,
    // which is authorised below.

    const url = new URL(req.url);
    const body = await req.json();
    const { messages, impersonateId: bodyImpersonateId } = body;
    const requestedImpersonateId = url.searchParams.get('impersonate') || bodyImpersonateId;

    let targetUserId = user.id;

    if (requestedImpersonateId && requestedImpersonateId !== user.id) {
      if (!canImpersonate) {
        return NextResponse.json({ error: 'Unauthorized client impersonation' }, { status: 403 });
      }
      if (isSuperAdmin) {
        targetUserId = requestedImpersonateId;
      } else {
        const { data: subAccount } = await supabase
          .from('profiles')
          .select('id')
          .eq('id', requestedImpersonateId)
          .eq('agency_id', profile?.agency_id || user.id)
          .single();

        if (subAccount) {
          targetUserId = requestedImpersonateId;
        } else {
          return NextResponse.json({ error: 'Unauthorized client impersonation' }, { status: 403 });
        }
      }
    }

    /**
     * The client every harness write goes through.
     *
     * Authorisation has already happened above: `canImpersonate` plus the super-admin/agency check
     * is what allows `targetUserId` to differ from the caller. But every harness table is RLS-locked
     * to `auth.uid() = user_id`, so writing the impersonated account's session, log and runs with the
     * caller's own client is refused — the tab looked empty and a turn sent while impersonating
     * could not be recorded. See lib/agent/harness/acting-db.ts.
     *
     * When there is no impersonation this is the caller's own client and nothing changes.
     */
    const hdb = await harnessDataClient(supabase, user.id, targetUserId);

    if (!messages || !Array.isArray(messages)) {
      return NextResponse.json({ error: 'Messages array is required' }, { status: 400 });
    }

    // ── durable session log ──────────────────────────────────────────────
    // When the client supplies a sessionId, this turn is written to the event
    // log so the conversation survives a refresh, a deploy, or another device.
    // Without one the route still works (log disabled) — that keeps the
    // harness usable before the migration is applied.
    const wantsLog = typeof body.sessionId === 'string' && body.sessionId.length > 0;
    const logReady = wantsLog ? await isAvailable(hdb) : false;
    let sessionId: string | null = wantsLog && logReady ? body.sessionId : null;

    /**
     * A TURN MUST NOT STREAM INTO NOTHING.
     *
     * Found on a real account: three sessions existed with a single `session.opened` event and no runs at
     * all, and an owner's instruction ("launch a campaign for X on ₹500/day, paused") had vanished — it
     * never reached the server as a durable turn, so a refresh showed the question and no answer. The
     * client had a session id the server did not have a row for, and the only thing that happened was
     * `setSessionStatus` failing quietly against a missing row.
     *
     * So: if the client asked for a log and the row is not there, create it rather than silently running
     * without one. The id is preserved, so the client's optimistic messages and the persisted events are
     * the same conversation, and a refresh finds it.
     */
    if (sessionId) {
      try {
        const { data: existing } = await hdb
          .from('harness_sessions')
          .select('id')
          .eq('id', sessionId)
          .maybeSingle();
        if (!existing) {
          const { error: createErr } = await hdb.from('harness_sessions').insert({
            id: sessionId,
            user_id: targetUserId,
            title: 'New session',
            workspace_id: 'ws_default',
            status: 'idle',
          });
          if (createErr) {
            console.warn(`[agent/chat] could not create session ${sessionId}: ${createErr.message}`);
            sessionId = null;
          }
        }
      } catch (e: any) {
        console.warn(`[agent/chat] session check failed for ${sessionId}: ${e?.message || e}`);
      }
    }

    const lastUser = [...messages].reverse().find((m: any) => m?.role === 'user');
    const lastUserText =
      typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.parts)
        ? lastUser.parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('')
        : '';

    if (sessionId) {
      // The CLIENT writes `user.message` (it owns the displayed message id, so
      // the optimistic row and the persisted row are the same row). This route
      // owns everything the model produces. Exactly one writer per event type.
      // Same gate as the durable path: do not start a turn we cannot bill. Both routes
      // must check, otherwise switching paths becomes the way around it.
      {
        const { canStartTurn } = await import('@/lib/agent/usage');
        const affordable = await canStartTurn(targetUserId);
        if (!affordable.ok) {
          return NextResponse.json(
            { error: 'insufficient_credits', message: affordable.reason },
            { status: 402 }
          );
        }
      }

      await setSessionStatus(hdb, sessionId, 'running');
      if (lastUserText.trim()) {
        void maybeAutoTitle(hdb, targetUserId, sessionId, lastUserText);
      }
    }

    // Tool groups follow the conversation, so the turn only carries the tools it
    // can plausibly need. Recent turns are included, not just the latest, so a
    // follow-up like "and then post it" still resolves.
    const intentText = [
      ...messages
        .filter((m: any) => m?.role === 'user')
        .slice(-4)
        .map((m: any) =>
          Array.isArray(m.parts)
            ? m.parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join(' ')
            : typeof m.content === 'string'
            ? m.content
            : ''
        ),
      lastUserText,
    ]
      .filter(Boolean)
      .join('\n');

    const { systemPrompt, tools, targetProfile } = await createAgentContext(hdb, targetUserId, {
      operatorUserId: user.id,
      // So an approval raised in this turn is attributable to this conversation.
      ...(sessionId ? { sessionId } : {}),
      intentText,
    });
    // The agent always runs on the multimodal flash model.
    const model = await getAgentModel();

    const rawModelMessages = await (async () => {
      if (messages.length > 0 && !messages[0].parts) {
        return messages;
      }
      return convertToModelMessages(messages, {
        ignoreIncompleteToolCalls: true,
      });
    })();

    // Ensure no empty assistant messages (without content and without tool calls) reach any provider
    const modelMessages = rawModelMessages.filter((m: any) => {
      if (!m) return false;
      if (m.role === 'assistant') {
        const hasContent = typeof m.content === 'string'
          ? m.content.trim().length > 0
          : Array.isArray(m.content)
          ? m.content.length > 0
          : Boolean(m.content);
        const hasToolCalls = Array.isArray(m.toolCalls) ? m.toolCalls.length > 0 : Array.isArray(m.tool_calls) ? m.tool_calls.length > 0 : false;
        return hasContent || hasToolCalls;
      }
      return true;
    });

    // ── attach images to the model input ─────────────────────────────────
    // Attachments arrive as URLs inside the message text. Without this step the
    // model never receives the pixels, so image turns were answered blind.
    const imageAttachments = extractImageAttachments(lastUserText);
    if (imageAttachments.length) {
      const imageParts = await loadImageParts(imageAttachments);
      const lastIdx = modelMessages.length - 1;
      const target = modelMessages[lastIdx];
      if (imageParts.length && target && target.role === 'user') {
        const textParts =
          typeof target.content === 'string'
            ? [{ type: 'text' as const, text: target.content }]
            : Array.isArray(target.content)
            ? target.content
            : [];
        modelMessages[lastIdx] = {
          ...target,
          content: [...textParts, ...imageParts] as any,
        };
        console.log(
          `[Nobo Agent] attached ${imageParts.length} image(s) to the vision model: ` +
            imageAttachments.map((a) => a.name).join(', ')
        );
      }
    }

    // Turn-stop bookkeeping, declared before the callbacks that read it.
    const stopTracker = createTurnStopTracker();
    // Tell tool runners how long this turn has left so a long command cannot
    // outlive the request (see clampToTurnBudget).
    setTurnDeadline(Date.now());

    // Metered usage for this turn: model tokens per step, sandbox seconds and
    // media calls attributed by the tools themselves. Settled once at the end.
    const usageMeter = startUsageMeter();

    // Step callbacks shared by the primary model and the Gemini fallback, so a
    // fallback turn is logged exactly like a normal one.
    const onStepFinish = async (step: any) => {
      try { usageMeter?.addModelUsage(AGENT_MODEL, step?.usage); } catch {}
      if (step?.toolCalls?.length) {
        console.log('[Nobo Agent Step Tools]:', step.toolCalls.map((t: any) => t.toolName).join(', '));
      }
      if (step?.text) {
        console.log('[Nobo Agent Step Text]:', step.text.slice(0, 100));
      }
      if (sessionId) await persistStep(hdb, sessionId, step);
    };

    const onFinish = async (event: any) => {
      if (!sessionId) return;
      await setSessionStatus(hdb, sessionId, 'idle');
      clearTurnDeadline();
      // Charge measured usage at 2x margin (model tokens, sandbox seconds, media).
      void settleUsage(targetUserId, usageMeter, 'Agent turn');

      // Did we cut this turn off with work left, or did the model finish?
      // `finishReason` describes only the last step, so the explicit tracker is
      // the reliable signal for "we stopped it".
      const unfinished = shouldContinueAfterTurn({
        stopReason: stopTracker.reason,
        finishReason: event?.finishReason,
        steps: Array.isArray(event?.steps) ? event.steps : [],
        finalText: event?.text,
      });

      if (!unfinished) return;

      if (!(await runsAvailableCheck(hdb))) {
        console.warn('[Nobo Agent] unfinished turn but the durable queue is unavailable.');
        return;
      }

      // Runaway guard: a task that keeps hitting the budget must not re-queue
      // forever and quietly burn credits.
      try {
        const recent = await listRunsForSession(hdb, sessionId, MAX_CONTINUATIONS_PER_SESSION + 2);
        const chained = (recent || []).length;
        if (chained >= MAX_CONTINUATIONS_PER_SESSION) {
          await appendEvents(hdb, sessionId, [
            createEvent('run.status', {
              status: 'failed',
              detail: `Stopped after ${chained} continuations without finishing. This task needs a narrower scope or more time — tell me which part to focus on.`,
            }),
          ]);
          console.warn(`[Nobo Agent] continuation cap reached for session ${sessionId.slice(0, 8)}`);
          return;
        }
      } catch (err: any) {
        console.warn('[Nobo Agent] continuation guard check failed, proceeding:', err?.message);
      }

      try {
        const run = await enqueueRun(hdb, {
          sessionId,
          userId: targetUserId,
          goal: lastUserText || 'Continue the task that was in progress.',
          // Keyed per turn so a retry of the same turn cannot double-enqueue.
          idempotencyKey: `cont_${sessionId}_${turnStartedAt}`,
        });
        if (run) {
          const why =
            stopTracker.reason === 'steps'
              ? `step cap (${stopTracker.steps} steps)`
              : `time budget (${Math.round(stopTracker.elapsedMs / 1000)}s)`;
          await appendEvents(hdb, sessionId, [
            createEvent('run.status', {
              status: 'queued',
              detail: `Hit the ${why} with work remaining — picking it back up automatically in the background.`,
            }),
          ]);
          console.log(`[Nobo Agent] queued continuation run ${run.id.slice(0, 8)} for session ${sessionId.slice(0, 8)}`);
        }
      } catch (err: any) {
        console.warn('[Nobo Agent] could not queue a continuation run:', err?.message);
      }
    };

    // The browser went away mid-turn (tab refreshed/closed). Completed steps are
    // already in the log, but the turn itself is dead — so hand the remaining
    // work to the durable queue rather than silently losing the task.
    const onAbort = async (event: any) => {
      clearTurnDeadline();
      const completedSteps = Array.isArray(event?.steps) ? event.steps.length : 0;
      console.log(`[Nobo Agent] turn aborted by the client after ${completedSteps} step(s).`);
      if (!sessionId) return;

      await setSessionStatus(hdb, sessionId, 'idle');

      // Nothing meaningful had happened yet — treat it as a plain cancel.
      if (completedSteps === 0) return;

      if (!(await runsAvailableCheck(hdb))) return;

      try {
        const run = await enqueueRun(hdb, {
          sessionId,
          userId: targetUserId,
          goal: lastUserText || 'Continue the task that was interrupted.',
          // Keyed on the message so a refresh loop cannot spawn run after run.
          idempotencyKey: `abort_${sessionId}_${Math.floor(Date.now() / 60_000)}`,
        });
        if (run) {
          await appendEvents(hdb, sessionId, [
            createEvent('run.status', {
              status: 'queued',
              detail:
                'The tab closed mid-task. Completed steps were saved and the rest is continuing in the background — press Stop to cancel.',
            }),
          ]);
          console.log(`[Nobo Agent] aborted turn handed to background run ${run.id.slice(0, 8)}`);
        }
      } catch (err: any) {
        console.warn('[Nobo Agent] could not queue a continuation after abort:', err?.message);
      }
    };

    /**
     * THE SAME LEAN SURFACE AS THE LIVE RUNNER — THIS ROUTE WAS THE ONLY PLACE THAT PAID FOR ALL OF IT.
     *
     * Measured: `createAgentContext` returns 36–114 tools on an ordinary request, and their JSON
     * schemas are ~8–40k tokens. The live path (`/api/agent/v2/runs/stream` → runner) has always sent
     * only a hot subset plus `find_tools`/`call_tool`, because discovery was applied THERE and not
     * here. So a turn that fell back to this route sent every schema, on every step — the exact cost
     * the rest of the work removed everywhere else.
     *
     * Both paths now present the same surface, and the same turn guard bounds the results and refuses
     * loops, so a fallback turn cannot behave like a different, more expensive agent.
     */
    const turnGuard = createTurnGuard();
    const guarded: Record<string, any> = {};
    for (const [name, def] of Object.entries(tools as Record<string, any>)) {
      const original = (def as any)?.execute;
      if (typeof original !== 'function') { guarded[name] = def; continue; }
      guarded[name] = {
        ...(def as any),
        execute: async (args: any, options?: any) => {
          const refusal = turnGuard.before(name, args);
          if (refusal) return refusal;
          return turnGuard.after(name, args, await original(args, options));
        },
      };
    }
    const discovery = buildDiscoverableTools(guarded);
    const leanTools = discovery.tools;
    const leanSystemPrompt = `${systemPrompt}\n\n${discoveryPromptSection()}`;
    console.log(
      `[Nobo Agent] tool surface: ${discovery.exposed.length} inline, ${discovery.discoverable} discoverable ` +
        `(was ${Object.keys(tools).length} inline)`,
    );

    let result;
    const turnStartedAt = Date.now();
    try {
      result = streamText({
        model,
        system: leanSystemPrompt,
        messages: modelMessages,
        stopWhen: turnStopConditions(turnStartedAt, 'Nobo Agent', stopTracker),
        tools: leanTools,
        onStepFinish,
        onFinish,
        onAbort,
      });
    } catch (modelErr: any) {
      console.warn('[Nobo Agent] Primary model failed, falling back to Gemini Flash:', modelErr?.message);
      result = streamText({
        model: google('gemini-2.5-flash'),
        system: leanSystemPrompt,
        messages: modelMessages,
        stopWhen: turnStopConditions(turnStartedAt, 'Nobo Agent', stopTracker),
        tools: leanTools,
        onStepFinish,
        onFinish,
        onAbort,
      });
    }

    return result.toUIMessageStreamResponse({
      sendReasoning: true,
      onError: (err) => {
        console.error('[Nobo Agent Stream Error]:', err);
        const message = err instanceof Error ? err.message : String(err || 'An error occurred during generation.');
        /**
         * An empty provider wallet is remembered, so the NEXT turn starts on the fallback model instead of
         * failing this way again. Without this the platform keeps trying a wallet that cannot pay, once per
         * turn, and the owner sees failures that look like their own credits ran out.
         */
        void import('@/lib/agent/deepseek').then(({ isProviderOutOfCreditError, markProviderOutOfCredit }) => {
          if (isProviderOutOfCreditError(message)) markProviderOutOfCredit(message);
        });
        if (sessionId) {
          void persistTurnError(hdb, sessionId, message);
          void setSessionStatus(hdb, sessionId, 'error');
        }
        return message;
      },
    });
  } catch (err: any) {
    console.error('[Agent API] Fatal Error:', err);
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 });
  }
}
