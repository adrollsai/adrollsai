/**
 * The eight verbs. This is the agent's entire toolkit.
 *
 * WHY EIGHT, AND WHY THESE
 * -----------------------
 * The v2 agent carried 58 to 136 tool schemas depending on which regex fired, had to search a
 * directory to find the one it wanted, and re-sent all of it on every step. Measured: 32,744 to
 * 57,828 tokens of preamble per step, and 191 of ~250 interactive calls were proxy overhead.
 *
 * These eight are the same verbs DeepSeek Harness ships, and they are chosen because they COMPOSE:
 * anything can be done with `run` alone, `read`/`search` find what to run, `write`/`edit` make the
 * script, `see` checks the result looks right, `ask` handles the irreversible, `todo` keeps a plan
 * visible. There is no capability that needs a ninth verb, and nothing to discover.
 *
 * THE ONE THING THAT CHANGED STRUCTURALLY
 * ---------------------------------------
 * Every domain capability the old tool set had (launch a campaign, make a video, publish a page)
 * is still reachable — but through the repo, not through a schema. The agent reads
 * `lib/agent/tools/ads.ts`, writes a 15-line script that imports it, and runs it. That is exactly
 * how a coding agent operates a codebase, and it is why this version can do things v2 could not,
 * not fewer.
 *
 * EVERY MUTATING VERB MUST PROVE ITSELF. `run` returns the real exit code and real stderr; there
 * is no path where a failed command reports success. The proof layer lives in `proof.ts` and the
 * loop refuses to let the model claim completion without it.
 */
import { tool } from 'ai';
import { z } from 'zod';
import {
  CommandRefused,
  PathDenied,
  ReadLedger,
  WORKSPACE,
  assertCommandAllowed,
  redactSecrets,
  resolveDir,
  resolveRead,
  resolveWrite,
} from './workspace';

/** Indentation a sandbox file operation needs. Injected so verbs are testable without E2B. */
export interface Executor {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  listDir(path: string): Promise<Array<{ name: string; isDir: boolean; size: number }>>;
  run(
    command: string,
    opts?: { cwd?: string; timeoutMs?: number }
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface VerbDeps {
  executor: Executor;
  /** Shared across the whole run so `edit` can insist the file was read first. */
  ledger?: ReadLedger;
  /**
   * How a question reaches a human. Injected because the transport differs per surface (chat card,
   * WhatsApp reply, CLI). Must resolve with the human's answer, or throw if they never answer.
   */
  askHuman?: (input: { question: string; options?: string[]; kind?: 'question' | 'approval' }) => Promise<string>;
  /**
   * How the agent looks at an image or a video frame. Injected because vision is a different model
   * call and the sandbox has the bytes, not the model.
   */
  describeImage?: (input: { path: string; question: string }) => Promise<string>;
  /**
   * How an approval is requested, and where it lands.
   *
   * THE POINT OF THE SPLIT
   * ----------------------
   * v2 gated this by intercepting the tool call: the review gate wrapped every spending tool, refused
   * it, staged a card, and re-ran the approved call verbatim. v3 cannot do that — the agent spends
   * money by calling the app's own API with its token, and there is no tool to intercept.
   *
   * So the approval happens BEFORE the attempt, out of band: the agent asks, a real
   * `PENDING_ACTION_APPROVAL` row is written (the same row the existing approval UI and WhatsApp
   * notifier already read), and the agent is told to stop and report that it is waiting. On a later
   * turn the approved actions for the session are handed back to it in the prompt, so it can then do
   * the thing — and a grant is spent once, exactly as in v2.
   */
  requestApproval?: (input: {
    actionType: string;
    summary: string;
    question: string;
  }) => Promise<{ ok: boolean; approvalId?: string; error?: string }>;
  /** Default timeout for `run`. Long renders need longer, so the model can raise it per call. */
  defaultRunTimeoutMs?: number;
}

/**
 * Per-result output budget.
 *
 * One `run` of `npx tsc --noEmit` on this repo can emit 40,000 characters of errors, and v2 proved
 * exactly what that costs: a single 57 KB tool result re-sent on every later step of the turn. The
 * cap keeps the head (where the first error is) and the tail (where the count is), and appends the
 * exact command to see more. Losing the middle of a long output has never cost a task; carrying it
 * on ten subsequent steps costs every task.
 */
const OUTPUT_BUDGET = 12_000;

/**
 * How long a single line may be before it is cut.
 *
 * A match count is not a size limit. Measured: one `search` returned **1,514,911 characters** —
 * ~379k tokens — because it matched inside minified bundles and long data rows, and every later step
 * of that turn re-sent all of it. The turn cost 2.4M input tokens and the model's context was
 * poisoned by a wall of minified text. Capping the number of matches capped nothing that mattered.
 *
 * Lines are cut in the SHELL (`cut -c`), so the megabytes never travel; the byte total is then capped
 * here as well, because a hundred 400-character lines is still a lot to re-send twelve times.
 */
const MAX_LINE_CHARS = 400;

function cap(text: string, nextHint: string): string {
  if (text.length <= OUTPUT_BUDGET) return text;
  const head = text.slice(0, OUTPUT_BUDGET * 0.7);
  const tail = text.slice(-OUTPUT_BUDGET * 0.25);
  const omitted = text.length - head.length - tail.length;
  return `${head}\n\n… [${omitted.toLocaleString()} characters omitted] …\n\n${tail}\n\n[next: ${nextHint}]`;
}

/** Line numbers are how a model cites a file to itself, and how humans read a diff. */
function numbered(content: string, startLine: number): string {
  return content
    .split('\n')
    .map((line, i) => `${String(startLine + i).padStart(5)}  ${line}`)
    .join('\n');
}

/** Errors are the most useful thing a tool can return, so they are formatted, not swallowed. */
function denial(err: unknown): { ok: false; error: string; hint?: string } {
  if (err instanceof PathDenied) return { ok: false, error: err.message, hint: 'paths: repo/, scratch/, out/, map/' };
  if (err instanceof CommandRefused) return { ok: false, error: err.message };
  return { ok: false, error: (err as Error)?.message || String(err) };
}

export function createVerbs(deps: VerbDeps) {
  const { executor } = deps;
  const ledger = deps.ledger ?? new ReadLedger();
  const runTimeout = deps.defaultRunTimeoutMs ?? 120_000;

  /** The plan, kept in the loop's own memory. Cheap, and it is what stops step-to-step drift. */
  const todos: Array<{ item: string; status: 'todo' | 'doing' | 'done' }> = [];

  return {
    // ── 1. read ────────────────────────────────────────────────────────────────────────────────
    read: tool({
      description:
        'Read a file. Returns numbered lines so you can cite and edit precisely. ' +
        'Paths: `repo/<path>` for the app source (read-only), `scratch/...` and `out/...` for your own files, ' +
        '`map/schema.md`, `map/lib.md`, `map/routes.md` for the generated wiring map. ' +
        'For a large file, read a window with offset/limit rather than the whole thing.',
      inputSchema: z.object({
        path: z.string().describe('e.g. "repo/lib/agent/tools/ads.ts" or "map/lib.md"'),
        offset: z.number().int().min(1).optional().describe('1-based first line'),
        limit: z.number().int().min(1).max(2000).optional().describe('how many lines (default 400)'),
      }),
      execute: async ({ path, offset, limit }) => {
        try {
          const { abs } = resolveRead(path);
          const raw = await executor.readFile(abs);
          if (raw === '' || raw == null) return { ok: true, path, content: '(empty file)', lines: 0 };
          const all = raw.split('\n');
          const start = Math.max(0, (offset ?? 1) - 1);
          const count = limit ?? 400;
          const slice = all.slice(start, start + count);
          ledger.markRead(abs);
          const more = start + slice.length < all.length
            ? `\n\n[next: ${all.length - (start + slice.length)} more lines — call read with offset=${start + slice.length + 1}]`
            : '';
          return {
            ok: true,
            path,
            lines: all.length,
            range: `${start + 1}-${start + slice.length}`,
            // Byte-capped for the same reason as `search`: a minified file or one enormous line is a
            // 300k-token wall, and it would be re-sent on every later step of the turn.
            content: cap(numbered(slice.join('\n'), start + 1), `read with a smaller limit, or offset=${start + 40}`) + more,
          };
        } catch (err) {
          return denial(err);
        }
      },
    }),

    // ── 2. search ──────────────────────────────────────────────────────────────────────────────
    search: tool({
      description:
        'Find where something lives. Greps the repo (or a subdirectory) and returns file:line matches. ' +
        'This is almost always cheaper than reading a file to find out whether it mentions something. ' +
        'Example: search "createComposedAdTools" to find where ad launches are wired.',
      inputSchema: z.object({
        pattern: z.string().describe('Regular expression, ripgrep syntax'),
        path: z.string().optional().describe('Where to search, e.g. "repo/lib/agent". Defaults to the whole repo.'),
        glob: z.string().optional().describe('Only files matching this, e.g. "*.ts"'),
        ignoreCase: z.boolean().optional(),
        maxMatches: z.number().int().min(1).max(400).optional(),
      }),
      execute: async ({ pattern, path, glob, ignoreCase, maxMatches }) => {
        try {
          const target = path ? resolveRead(path).abs : WORKSPACE.repo;
          const limit = maxMatches ?? 120;
          /**
           * THE TARGET IS CHECKED EXPLICITLY, IN BAND.
           *
           * The first version was `(...) | head -n N`, so a `cd` into a directory that did not exist
           * reported `head`'s exit status — SUCCESS — and the resulting `bash: cd: ...: No such file
           * or directory` came back as a one-line "match". The model read that as "the repo mentions
           * `lead` once", which is worse than an error: it is a confident wrong answer delivered by a
           * tool. Nothing here pipes, and a missing target is its own sentinel.
           */
          const cmd =
            `test -e ${JSON.stringify(target)} || { echo "__AGENT3_MISSING__ ${target}"; exit 3; }; ` +
            `(command -v rg >/dev/null 2>&1 && rg -n${ignoreCase ? 'i' : ''} --no-heading --color never ` +
            `${glob ? `--glob ${JSON.stringify(glob)}` : '--glob "!node_modules" --glob "!.next"'} ` +
            `-e ${JSON.stringify(pattern)} ${JSON.stringify(target)} || ` +
            `grep -r -n${ignoreCase ? 'i' : ''} --exclude-dir=node_modules --exclude-dir=.next ` +
            `-E ${JSON.stringify(pattern)} ${JSON.stringify(target)}) 2>&1 | cut -c1-${MAX_LINE_CHARS}`;
          const res = await executor.run(cmd, { timeoutMs: 60_000 });
          const raw = redactSecrets(res.stdout || res.stderr || '').trim();

          if (raw.startsWith('__AGENT3_MISSING__')) {
            return {
              ok: false,
              error: `${target} does not exist in this workspace. Readable roots are repo/, scratch/, out/, map/, skills/. The workspace may not be provisioned yet.`,
            };
          }

          if (!raw) {
            // grep exits 1 when it simply finds nothing, which is a successful search with no hits.
            return {
              ok: true,
              matches: 0,
              note: `No match for /${pattern}/. Try a shorter pattern, or open map/lib.md and look for the module name.`,
            };
          }

          const lines = raw.split('\n').filter(Boolean);
          const truncated = lines.length > limit;
          const shown = lines
            .slice(0, limit)
            .map((l) => l.replace(`${WORKSPACE.repo}/`, 'repo/').replace(`${WORKSPACE.root}/`, ''));
          // Byte cap as well as a match cap: the line cut above bounds each line, this bounds the
          // whole answer, so a broad search cannot hand the model 400 lines it will re-send forever.
          const body = cap(shown.join('\n'), 'narrow with path/glob, or raise maxMatches for more lines');
          return {
            ok: true,
            matches: truncated ? `${limit}+` : shown.length,
            results: body,
            ...(truncated ? { note: `Showing the first ${limit}. Narrow with path/glob, or raise maxMatches.` } : {}),
          };
        } catch (err) {
          return denial(err);
        }
      },
    }),

    // ── 3. write ───────────────────────────────────────────────────────────────────────────────
    write: tool({
      description:
        'Create or fully replace a file. Only `scratch/` and `out/` are writable — the repo checkout is ' +
        'read-only on purpose, so use `scratch/try.ts` to run code that imports from `@/lib/...`. ' +
        'Always print what you built: a script that reports its own result is how you prove it worked.',
      inputSchema: z.object({
        path: z.string().describe('e.g. "scratch/launch.ts" or "out/report.md"'),
        content: z.string(),
      }),
      execute: async ({ path, content }) => {
        try {
          const { abs } = resolveWrite(path);
          await executor.writeFile(abs, content);
          ledger.markWritten(abs);
          return { ok: true, path, bytes: content.length };
        } catch (err) {
          return denial(err);
        }
      },
    }),

    // ── 4. edit ────────────────────────────────────────────────────────────────────────────────
    edit: tool({
      description:
        'Replace an exact string in a file you have already read. Fails if the string is not found, or ' +
        'appears more than once (then either give more context or set replaceAll). Use this instead of ' +
        'rewriting a whole file, so you cannot silently drop the parts you did not look at.',
      inputSchema: z.object({
        path: z.string(),
        old: z.string().describe('Exact text to replace, including indentation'),
        new: z.string(),
        replaceAll: z.boolean().optional(),
      }),
      execute: async ({ path, old, new: replacement, replaceAll }) => {
        try {
          const { abs } = resolveWrite(path);
          if (!ledger.hasRead(abs)) {
            return {
              ok: false,
              error: `You have not read ${path} in this run. Read it first — an edit to text you have not seen is a guess.`,
            };
          }
          const current = await executor.readFile(abs);
          const occurrences = current.split(old).length - 1;
          if (occurrences === 0) {
            return { ok: false, error: `Text not found in ${path}. Read the file again and copy the exact text, including indentation.` };
          }
          if (occurrences > 1 && !replaceAll) {
            return { ok: false, error: `That text appears ${occurrences} times in ${path}. Include more surrounding context to make it unique, or pass replaceAll: true.` };
          }
          const next = replaceAll ? current.split(old).join(replacement) : current.replace(old, replacement);
          await executor.writeFile(abs, next);
          ledger.markWritten(abs);
          return { ok: true, path, replaced: replaceAll ? occurrences : 1 };
        } catch (err) {
          return denial(err);
        }
      },
    }),

    // ── 5. run ─────────────────────────────────────────────────────────────────────────────────
    run: tool({
      description:
        'Run a shell command in the sandbox and get the real exit code, stdout and stderr. ' +
        'This is how you do the actual work: `npx tsx scratch/try.ts` to run a script you wrote, ' +
        '`npx tsc --noEmit -p tsconfig.json` to check you did not break anything, `ls`, `cat`, `ffmpeg`. ' +
        'A non-zero exit code means it did not work — read stderr before trying anything else.',
      inputSchema: z.object({
        command: z.string(),
        cwd: z
          .string()
          .optional()
          .describe(
            'Working directory. Defaults to the workspace root, which is where `repo/`, `map/`, `scratch/`, `out/` and `skills/` all sit as ordinary relative paths. Use "." or omit it; "repo" or "scratch" also work.'
          ),
        timeoutMs: z.number().int().min(1000).max(900_000).optional(),
      }),
      execute: async ({ command, cwd, timeoutMs }) => {
        try {
          assertCommandAllowed(command);
          /**
           * ONE TRUTH ABOUT WHERE FILES ARE.
           *
           * This line used to be
           *   `cwd === 'repo' ? WORKSPACE.repo : cwd ? resolveRead(cwd).abs : WORKSPACE.scratch`
           * and each of its three branches contradicted something else the agent was told:
           *
           *   - the DEFAULT was `scratch/`, so `ls map/` and `grep map/recipes.md` failed with
           *     "No such file or directory" while the identical command with `cd /home/user/ws &&`
           *     in front of it worked. The prompt has said "run from the workspace root, cwd
           *     defaults there" for months; only the code disagreed. Measured in a live session:
           *     nine of ninety tool calls were lost to this, and the model's own notes say
           *     "cwd is scratch by default", having worked it out the hard way.
           *   - `resolveRead(cwd)` REFUSED the workspace root itself ("Denied: /home/user/ws —
           *     outside the workspace"), which is absurd on its face: the root is where tsconfig and
           *     the node_modules symlink live, so it is the one directory `npx tsx` must run from.
           *     `resolveDir` exists precisely for this and was never wired up here.
           *
           * So: the directory rules answer the directory question, and the root is the default.
           * `resolveDir` also accepts `repo`, `scratch`, `out`, `map`, `skills` and `.`, so no
           * special cases are needed.
           */
          const resolvedCwd = cwd ? resolveDir(cwd).abs : WORKSPACE.root;
          const started = Date.now();
          const res = await executor.run(command, { cwd: resolvedCwd, timeoutMs: timeoutMs ?? runTimeout });
          const elapsed = Date.now() - started;
          const stdout = redactSecrets(res.stdout || '');
          const stderr = redactSecrets(res.stderr || '');
          const combined = [stdout, stderr].filter(Boolean).join('\n');
          return {
            ok: res.exitCode === 0,
            exitCode: res.exitCode,
            ms: elapsed,
            output: cap(combined, 're-run with a smaller scope, e.g. add `| head -n 60` or run on one file') || '(no output)',
          };
        } catch (err) {
          return denial(err);
        }
      },
    }),

    // ── 6. see ─────────────────────────────────────────────────────────────────────────────────
    see: tool({
      description:
        'Look at an image or a frame from a video that exists in the workspace. Use it to check your own ' +
        'output before delivering it: a poster that renders wrong, a layout that is empty, a caption that ' +
        'overflows. Extract a frame with ffmpeg first, then look at it.',
      inputSchema: z.object({
        path: z.string().describe('An image in scratch/ or out/, e.g. "out/poster.png"'),
        question: z.string().optional().describe('What you want to know about it'),
      }),
      execute: async ({ path, question }) => {
        try {
          const { abs } = resolveRead(path);
          if (!deps.describeImage) {
            return { ok: false, error: 'Image inspection is not wired for this surface.' };
          }
          const answer = await deps.describeImage({
            path: abs,
            question: question || 'Describe what this image actually shows, and whether text is legible and nothing is cut off.',
          });
          return { ok: true, path, answer };
        } catch (err) {
          return denial(err);
        }
      },
    }),

    // ── 7. ask ─────────────────────────────────────────────────────────────────────────────────
    ask: tool({
      description:
        'Ask the human a question and WAIT for the answer. Use it when a real choice is theirs: which ' +
        'price, which of two photos, whether to spend money now. ' +
        'For anything that spends budget or messages real customers, use kind: "approval" together with ' +
        '`action` and `summary` — that writes a real approval request the owner sees in their approval ' +
        'inbox, and returns immediately with status "pending". Nothing is approved inside this turn.',
      inputSchema: z.object({
        question: z.string(),
        options: z.array(z.string()).max(6).optional(),
        kind: z.enum(['question', 'approval']).optional(),
        /** Required for an approval: what kind of action this is. */
        action: z
          .enum(['ad_spend', 'whatsapp_broadcast', 'bulk_call', 'create_asset', 'create_routine', 'delete_data', 'custom'])
          .optional()
          .describe(
            'create_asset = one generated image. create_routine = a recurring scheduled job, which spends every time it fires.'
          ),
        /** Required for an approval: exactly what will happen if the owner says yes. */
        summary: z
          .string()
          .optional()
          .describe('One or two sentences naming the exact action and its cost or audience.'),
      }),
      execute: async ({ question, options, kind, action, summary }) => {
        // ── approval: out of band, and it does not block the turn ──
        if (kind === 'approval') {
          if (!deps.requestApproval) {
            return {
              ok: false,
              error:
                'Approvals are not wired for this surface, so this cannot be authorised. Say so, and do not attempt the action.',
            };
          }
          const res = await deps.requestApproval({
            actionType: action || 'custom',
            summary: summary || question,
            question,
          });
          if (!res.ok) {
            return { ok: false, error: res.error || 'Could not record the approval request.' };
          }
          return {
            ok: true,
            status: 'pending',
            approvalId: res.approvalId,
            answer:
              'Approval requested and NOT yet granted. Nothing has been done and nothing will be done this ' +
              'turn. Tell the person exactly what you are waiting to do, that it is in their approval ' +
              'inbox, and stop. Do not claim it was approved, and do not attempt the action.',
          };
        }

        // ── a plain question: needs a human on the other end ──
        if (!deps.askHuman) return { ok: false, error: 'Asking is not wired for this surface.' };
        const answer = await deps.askHuman({ question, options, kind: 'question' });
        return { ok: true, answer };
      },
    }),

    // ── 8. todo ────────────────────────────────────────────────────────────────────────────────
    todo: tool({
      description:
        'Keep the plan visible. Send the whole list every time; it replaces the previous one. ' +
        'For any task longer than about three steps, write the steps down before you start, and keep ' +
        'exactly one marked "doing". This is what stops a long task drifting.',
      inputSchema: z.object({
        items: z.array(
          z.object({
            item: z.string(),
            status: z.enum(['todo', 'doing', 'done']),
          })
        ),
      }),
      execute: async ({ items }) => {
        todos.length = 0;
        todos.push(...items);
        const doing = items.filter((t) => t.status === 'doing').length;
        return {
          ok: true,
          rendered: items.map((t) => `${t.status === 'done' ? '[x]' : t.status === 'doing' ? '[~]' : '[ ]'} ${t.item}`).join('\n'),
          ...(doing > 1 ? { warning: 'More than one item is "doing". Pick one.' } : {}),
          remaining: items.filter((t) => t.status !== 'done').length,
        };
      },
    }),
  };
}

/** What the loop reports and what the UI can render, without importing the tools. */
export type VerbName = keyof ReturnType<typeof createVerbs>;

export const VERB_NAMES: VerbName[] = ['read', 'search', 'write', 'edit', 'run', 'see', 'ask', 'todo'];
