'use client';

import * as React from 'react';
import { AlertTriangle, CheckCircle2, Info, Loader2, RefreshCw, ShieldQuestion, Sparkles, TrendingUp } from 'lucide-react';

/**
 * Yesterday, in findings.
 *
 * The endpoint (`/api/agent/ceo/findings`) returns findings already ordered blocked → risk →
 * win → note, each with the evidence it came from. This component only has to render them
 * honestly and let the owner refresh.
 *
 * THREE DECISIONS WORTH KNOWING
 *   1. The EVIDENCE is shown, not hidden behind a tooltip. "Cost per lead is up" without the
 *      numbers is an opinion; with them the owner can disagree with the conclusion and still
 *      trust the arithmetic. Collapsing it would undo the point of the engine.
 *   2. Anything needing approval says so on the row, and asks before it happens. The card CAN act
 *      now — but only on work the server has already resolved to specific rows, and only through the
 *      approval list, which is why the row says which of the two it is: a fix with a yes in front of
 *      it, or a conversation.
 *   3. It reads only what the server sends. If something could not be measured, the server
 *      says so in `missing` and this shows a quiet note — it never fills the gap with a zero
 *      that reads like a fact.
 *
 * WHY THIS NO LONGER USES TAILWIND `dark:` PAIRS
 * It used to be written as `bg-white dark:bg-slate-950` and so on. Tailwind's `dark:` variant
 * keys off the OS colour scheme (or a `dark` class), but this UI switches theme with
 * `data-theme` on the `.dsh` element — so those pairs always resolved to the LIGHT branch and
 * the card sat there white inside a dark conversation. Same failure the HTML artifact preview
 * had. Colour now comes from the harness tokens, which is the only mechanism that sees
 * `data-theme`: `--dsw-alias-state-*-tertiary` is a pale tint in light and a deep tint in
 * dark, which is exactly what a severity chip needs.
 */

type Severity = 'blocked' | 'risk' | 'win' | 'note';

interface Finding {
  id: string;
  severity: Severity;
  title: string;
  evidence: string;
  recommendation: string;
  needsReview: boolean;
  /**
   * The resolved work this finding can carry out. Present means the report knows exactly which rows
   * to change, so the fix is one approval away; absent means the finding is a judgement call and the
   * only honest button is "ask".
   */
  actions?: { kind: string }[];
}

interface FindingsPayload {
  ok?: boolean;
  window?: { from: string; to: string };
  findings?: Finding[];
  summary?: string;
  missing?: string[];
  error?: string;
}

const TINTED_CHIP = (state: string): React.CSSProperties => ({
  background: `var(--dsw-alias-state-${state}-tertiary)`,
  color: `var(--dsw-alias-state-${state}-primary)`,
  borderColor: `var(--dsw-alias-state-${state}-primary)`,
});

const STYLES: Record<Severity, { chip: React.CSSProperties; dot: string; Icon: typeof Info; label: string }> = {
  blocked: {
    chip: TINTED_CHIP('error'),
    dot: 'var(--dsw-alias-state-error-primary)',
    Icon: AlertTriangle,
    label: 'Needs you now',
  },
  risk: {
    chip: TINTED_CHIP('warn'),
    dot: 'var(--dsw-alias-state-warn-primary)',
    Icon: AlertTriangle,
    label: 'Watch',
  },
  win: {
    chip: TINTED_CHIP('success'),
    dot: 'var(--dsw-alias-state-success-primary)',
    Icon: TrendingUp,
    label: 'Working',
  },
  note: {
    chip: {
      background: 'var(--dsw-alias-interactive-bg-active)',
      color: 'var(--dsw-alias-label-secondary)',
      borderColor: 'var(--dsw-alias-border-l2)',
    },
    dot: 'var(--dsw-alias-label-caption)',
    Icon: Info,
    label: 'Note',
  },
};

const CARD: React.CSSProperties = {
  background: 'var(--nobo-card, var(--dsw-alias-bg-layer-1))',
  borderColor: 'var(--dsw-alias-border-l2)',
};

const ROW: React.CSSProperties = { borderColor: 'var(--dsw-alias-border-l1)' };

interface FixStep {
  kind: string;
  description: string;
}

interface FixLine {
  kind: string;
  ok: boolean;
  changed: number;
  detail: string;
  alreadyDone?: boolean;
  dryRun?: boolean;
}

/**
 * ONE FINDING, FIXED — OR APPROVED FIRST, WHEN APPROVAL IS OWED.
 *
 * THE TWO PATHS, AND WHY THERE ARE TWO
 * A finding that would spend money or message a customer is previewed before anything happens: the
 * server returns the exact list it will run, in plain words, and nothing moves until the owner says
 * yes. A finding that merely switches something back on runs on the tap, because asking permission to
 * turn the daily marketing back on is the kind of yes that trains people to tap without reading.
 *
 * WHAT THE BUTTON IS NOT
 * It is not a link into a chat. The old version pasted the finding's prose into a fresh agent session,
 * which then re-read the whole account to reach the same conclusion — minutes and a large bill for a
 * decision that was already made. The work is resolved on the server before the button is drawn, so
 * the tap executes a list rather than starting an investigation.
 */
function FixControl({ finding, impersonateId }: { finding: Finding; impersonateId?: string | null }) {
  const [stage, setStage] = React.useState<'idle' | 'preview' | 'running' | 'done'>('idle');
  const [steps, setSteps] = React.useState<FixStep[]>([]);
  const [lines, setLines] = React.useState<FixLine[]>([]);
  const [error, setError] = React.useState<string | null>(null);

  const send = async (confirm: boolean) => {
    setError(null);
    setStage(confirm ? 'running' : 'idle');
    try {
      const response = await fetch('/api/agent/ceo/fix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          findingId: finding.id,
          confirm,
          ...(impersonateId ? { impersonate: impersonateId } : {}),
        }),
      });
      const body: any = await response.json().catch(() => ({}));
      if (Array.isArray(body?.results)) setLines(body.results);
      if (Array.isArray(body?.preview)) setSteps(body.preview);
      if (!response.ok || body?.ok === false) {
        setError(body?.error || `That did not go through (${response.status})`);
        setStage('done');
        return;
      }
      setStage(confirm ? 'done' : 'preview');
    } catch (err: any) {
      setError(String(err?.message ?? err));
      setStage('done');
    }
  };

  const chipButton = (label: string, onClick: () => void, primary: boolean) => (
    <button
      type="button"
      onClick={onClick}
      disabled={stage === 'running'}
      className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition disabled:opacity-60"
      style={{
        background: primary ? 'var(--dsw-alias-bg-layer-3)' : 'transparent',
        borderColor: 'var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-brand-text)',
      }}
    >
      {label}
    </button>
  );

  if (stage === 'idle') {
    return chipButton(
      finding.needsReview ? 'Approve & fix' : 'Fix this',
      () => void send(!finding.needsReview),
      true,
    );
  }

  if (stage === 'preview') {
    return (
      <div className="mt-2 rounded-lg border p-2.5" style={{ borderColor: 'var(--dsw-alias-border-l2)' }}>
        <p className="text-[11px] font-bold dsh-label-primary">This is what I will do — say yes and I will do it:</p>
        <ul className="mt-1.5 space-y-1">
          {steps.map((step, index) => (
            <li key={`${step.kind}-${index}`} className="text-[11px] dsh-label-secondary">
              · {step.description}
            </li>
          ))}
        </ul>
        <div className="mt-2 flex items-center gap-2">
          {chipButton('Yes, do it', () => void send(true), true)}
          {chipButton('Not now', () => setStage('idle'), false)}
        </div>
      </div>
    );
  }

  if (stage === 'running') {
    return (
      <p className="mt-2 inline-flex items-center gap-1.5 text-[11px] dsh-label-secondary">
        <Loader2 size={11} className="animate-spin" /> Doing it now…
      </p>
    );
  }

  return (
    <div className="mt-2 rounded-lg border p-2.5" style={{ borderColor: 'var(--dsw-alias-border-l2)' }}>
      {lines.map((line, index) => (
        <p
          key={`${line.kind}-${index}`}
          className="text-[11px] flex items-start gap-1.5"
          style={{ color: line.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)' }}
        >
          {line.ok ? <CheckCircle2 size={11} className="mt-0.5 shrink-0" /> : <AlertTriangle size={11} className="mt-0.5 shrink-0" />}
          <span>{line.detail}</span>
        </p>
      ))}
      {error && (
        <p className="text-[11px] mt-1" style={{ color: 'var(--dsw-alias-state-error-primary)' }}>
          {error}
        </p>
      )}
      <p className="mt-1.5 text-[11px] dsh-label-caption">
        Refresh the report to see what the numbers say now.
      </p>
    </div>
  );
}

export default function CeoFindingsCard({ impersonateId }: { impersonateId?: string | null } = {}) {
  const [payload, setPayload] = React.useState<FindingsPayload | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [expanded, setExpanded] = React.useState(false);

  // Whose findings these are: a super admin inspecting a tenant must read that
  // tenant's report, not their own.
  const impParam = impersonateId ? `?impersonate=${encodeURIComponent(impersonateId)}` : '';

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/agent/ceo/findings${impParam}`, { cache: 'no-store' });
      const body = (await response.json()) as FindingsPayload;
      if (!response.ok || body?.ok === false) {
        setError(body?.error || `Could not load the report (${response.status})`);
        setPayload(null);
      } else {
        setPayload(body);
      }
    } catch (err: any) {
      setError(String(err?.message ?? err));
      setPayload(null);
    } finally {
      setLoading(false);
    }
  }, [impParam]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const findings = payload?.findings ?? [];
  const shown = expanded ? findings : findings.slice(0, 4);
  const hidden = Math.max(0, findings.length - shown.length);
  const span = payload?.window ? `${payload.window.from}` : '';

  return (
    <section
      className="rounded-2xl border overflow-hidden"
      style={CARD}
      aria-label="CEO findings"
    >
      <header
        className="flex items-start gap-3 px-4 py-3 border-b"
        style={{ borderColor: 'var(--dsw-alias-border-l1)' }}
      >
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold dsh-label-primary">What happened yesterday</h2>
          <p className="text-xs dsh-label-tertiary mt-0.5 truncate">
            {loading ? 'Reading the numbers…' : payload?.summary || 'Nothing to report.'}
            {span && !loading ? ` · ${span}` : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          aria-label="Refresh findings"
          className="shrink-0 p-2 rounded-lg dsh-label-tertiary dsh-interactive transition disabled:opacity-50"
        >
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </header>

      <div className="p-3">
        {loading ? (
          <div className="space-y-2" role="status" aria-label="Loading findings">
            {[88, 72, 80].map((width, index) => (
              <div
                key={index}
                className="animate-pulse flex items-center gap-2 rounded-xl border p-3"
                style={ROW}
              >
                <div
                  className="h-2.5 w-2.5 rounded-full shrink-0"
                  style={{ background: 'var(--dsw-alias-label-dimmed)' }}
                />
                <div
                  className="h-3 rounded-full"
                  style={{ width: `${width}%`, background: 'var(--dsw-alias-interactive-bg-active)' }}
                />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="rounded-xl border p-3" style={TINTED_CHIP('error')}>
            <p className="text-xs font-semibold">{error}</p>
            <p className="text-xs mt-1 opacity-80">
              The report is read-only; nothing was changed. Try refreshing.
            </p>
          </div>
        ) : findings.length === 0 ? (
          <div className="flex items-center gap-2 rounded-xl border p-3" style={ROW}>
            <CheckCircle2 size={16} className="shrink-0 dsh-success" />
            <p className="text-xs dsh-label-secondary">
              Nothing needs you today. The report will look again tomorrow morning.
            </p>
          </div>
        ) : (
          <ul className="space-y-2">
            {shown.map((finding) => {
              const style = STYLES[finding.severity] ?? STYLES.note;
              const Icon = style.Icon;
              return (
                <li
                  key={finding.id}
                  className="rounded-xl border p-3"
                  style={ROW}
                >
                  <div className="flex items-start gap-2.5">
                    <Icon size={16} className="mt-0.5 shrink-0" style={{ color: style.dot }} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded border"
                          style={style.chip}
                        >
                          {style.label}
                        </span>
                        {finding.needsReview && (
                          <span
                            className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border"
                            style={{
                              borderColor: 'var(--dsw-alias-border-l2)',
                              color: 'var(--dsw-alias-label-secondary)',
                            }}
                          >
                            <ShieldQuestion size={10} /> needs your approval
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-sm font-semibold dsh-label-primary leading-snug">
                        {finding.title}
                      </p>
                      {/* The evidence stays visible: without the numbers this is an opinion. */}
                      <p className="mt-1 text-xs dsh-label-tertiary">{finding.evidence}</p>
                      <p className="mt-1.5 text-xs dsh-label-secondary">
                        <span className="font-semibold">What I would do: </span>
                        {finding.recommendation}
                      </p>
                      {/**
                       * THE FIX, OR THE CONVERSATION — WHICHEVER THIS FINDING ACTUALLY IS.
                       *
                       * A finding whose work is already resolved (this campaign, these enquiries)
                       * gets a button that does it. A finding that needs judgement (what to make
                       * next, which hour to call) keeps the old door into the conversation, because
                       * pretending a paragraph is a plan is how the previous version wasted
                       * minutes of the owner's life and a large language-model bill.
                       */}
                      {(finding.actions?.length ?? 0) > 0 ? (
                        <FixControl finding={finding} impersonateId={impersonateId} />
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            const instruction =
                              `Act on this finding: "${finding.title}". ` +
                              `The numbers: ${finding.evidence} ` +
                              `You suggested: ${finding.recommendation} ` +
                              'Do it now, and stop for my approval before anything that spends money or messages a customer.';
                            const base = impersonateId
                              ? `/dashboard/agent?ceo=1&impersonate=${encodeURIComponent(impersonateId)}`
                              : '/dashboard/agent?ceo=1';
                            window.location.assign(`${base}&ask=${encodeURIComponent(instruction)}`);
                          }}
                          className="mt-2 inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition"
                          style={{
                            background: 'var(--dsw-alias-bg-layer-3)',
                            borderColor: 'var(--dsw-alias-border-l2)',
                            color: 'var(--dsw-alias-brand-text)',
                          }}
                        >
                          <Sparkles size={11} /> Talk it through with Nobo
                        </button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {hidden > 0 && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="mt-2 w-full py-2.5 rounded-xl border text-xs font-semibold dsh-label-secondary dsh-interactive transition"
            style={{ borderColor: 'var(--dsw-alias-border-l2)' }}
          >
            Show {hidden} more
          </button>
        )}

        {/* A gap is stated, never filled with a zero that reads like a fact. */}
        {(payload?.missing?.length ?? 0) > 0 && (
          <p className="mt-2 px-1 text-[11px] dsh-label-caption">
            Not measured for this report: {payload!.missing!.join(', ')}. Those figures are
            unknown, not zero.
          </p>
        )}
      </div>
    </section>
  );
}
