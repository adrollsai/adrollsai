/**
 * The fence around the v3 agent's workspace.
 *
 * THE DESIGN THIS ENFORCES
 * ------------------------
 * The v3 agent works the way DeepSeek Harness works: it gets a shell, a checkout of this repo,
 * and a scratch directory, and it does its job by reading the real code and running real scripts.
 * That is what makes it finish tasks instead of hunting for tools.
 *
 * It also means the agent can run arbitrary code. So the fence cannot be "we asked it not to".
 * The fence is three layers, and it matters which one is doing the work:
 *
 *   1. THE CREDENTIALS ARE THE REAL FENCE. The sandbox gets a single, short-lived, tenant-scoped
 *      token. No service-role key. No other tenant's data is reachable even by a script that
 *      tries, because Postgres row-level security answers to the token, not to our good manners.
 *      Everything in this file is convenience and defence in depth ON TOP of that. If this file
 *      were deleted, the credentials would still hold.
 *   2. THE FILESYSTEM LAYOUT. The repo is mounted read-only, so a script cannot rewrite the
 *      product it is operating. Writes land in `scratch/` and `out/` only. Path resolution
 *      refuses to escape the workspace, so `../../etc/passwd` and symlink tricks are dead.
 *   3. REDACTION ON THE WAY OUT. Tool output is scrubbed of anything shaped like a credential
 *      before it enters the model's context. Not because the model would misuse it, but because
 *      it gets quoted back into chat, into transcripts, and into logs.
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT DO
 * ---------------------------------------
 * It does not allowlist shell commands. An allowlist would break the entire point (the agent must
 * be able to write and run its own script), and it would give false comfort: `npx tsx x.ts` is one
 * allowed command that can do anything. The command guard below refuses only things that are never
 * legitimate — printing the environment, reading secret files, or shelling into a host — and it is
 * documented as hygiene, not as the boundary.
 */

/** Where things live inside the sandbox. One place, so the prompt, the tools and the bootstrap agree. */
export const WORKSPACE = {
  /** The agent's home. Scripts run from here, so `npx tsx scratch/x.ts` resolves. */
  root: '/home/user/ws',
  /** The read-only checkout of this app. */
  repo: '/home/user/repo',
  /** Writable. Throwaway scripts the agent writes for itself. */
  scratch: '/home/user/ws/scratch',
  /** Writable. Finished artefacts: images, videos, HTML, reports. */
  out: '/home/user/ws/out',
  /** Read-only. The generated wiring map, copied in by the bootstrap. */
  map: '/home/user/ws/map',
  /** Read-only. House skills, copied in by the bootstrap. */
  skills: '/home/user/ws/skills',
} as const;

/**
 * The virtual root the model sees.
 *
 * The prompt tells the agent to read `repo/lib/x.ts` and write `scratch/y.ts`. Those are not real
 * paths — they are names in a two-level namespace that map onto five real directories. Getting this
 * wrong is silent and expensive: the first version resolved `repo/lib/x.ts` to
 * `scratch/repo/lib/x.ts`, which does not exist, so every read of the repo would have failed while
 * passing a "is it allowed?" check. The e2e run is what caught it, because it tried to open real
 * files instead of only asking whether it was permitted to.
 */
const VIRTUAL_ROOTS: Record<string, string> = {
  repo: WORKSPACE.repo,
  map: WORKSPACE.map,
  skills: WORKSPACE.skills,
  scratch: WORKSPACE.scratch,
  out: WORKSPACE.out,
};

/** Directories a write is allowed into. Everything else is read-only. */
const WRITABLE_ROOTS = [WORKSPACE.scratch, WORKSPACE.out];

/**
 * Paths that are never readable, wherever they appear.
 *
 * `.env*` because the sandbox env is the credential boundary and the agent has no legitimate need
 * to read the file form of it — the tools that need a key get it injected at run time. `/proc`
 * because `/proc/self/environ` is a way to read the environment that no path check would catch.
 */
const NEVER_READABLE = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.env\.[a-z]+$/i,
  /^\/proc\//,
  /(^|\/)\.ssh\//,
  /(^|\/)id_[rd]sa/,
  /(^|\/)\.git\/config$/,
  /(^|\/)firebase-service-account\.json$/,
  /(^|\/)\.supabase\//,
];

export class PathDenied extends Error {
  constructor(
    readonly requested: string,
    readonly reason: string
  ) {
    super(`Denied: ${requested} — ${reason}`);
    this.name = 'PathDenied';
  }
}

/**
 * Normalises a path without touching the filesystem.
 *
 * `path.posix.normalize` alone is not enough: it happily resolves `..` and would let a request for
 * `scratch/../../etc` become `/etc`. So `..` is refused outright rather than resolved. The agent
 * has no legitimate reason to write `..`; when it does, it is either confused or being steered,
 * and both cases want a clear refusal rather than a clever interpretation.
 */
function normalise(requested: string): string {
  const raw = (requested || '').trim();
  if (!raw) throw new PathDenied(requested, 'empty path');
  // Strip a leading ./ and collapse duplicate slashes. Do NOT resolve ..
  const cleaned = raw.replace(/^\.\//, '').replace(/\/{2,}/g, '/');
  if (cleaned.split('/').includes('..')) {
    throw new PathDenied(requested, 'path contains ".." — give a path inside the workspace');
  }
  if (cleaned.includes('\0')) throw new PathDenied(requested, 'path contains a null byte');
  return cleaned;
}

/**
 * Turn a name the model used into a real path.
 *
 * `repo/lib/x.ts` → the checkout. `scratch/x.ts` → the scratch dir. A bare `x.ts` → scratch, because
 * a script the agent just wrote is the commonest thing it will name.
 */
function absolute(requested: string): string {
  const cleaned = normalise(requested);
  if (cleaned.startsWith('/')) return cleaned;
  /**
   * `.` is the workspace root, not a name inside it.
   *
   * A model asked to run a command "from where I am" passes `cwd: "."`. Before this, `.` fell through
   * to the scratch default, so `npx tsx scratch/x.ts` resolved to `scratch/scratch/x.ts` and failed
   * with a module-not-found that looks like the agent's mistake. One alias makes the obvious thing
   * work.
   */
  if (cleaned === '.' || cleaned === './' || cleaned === '') return WORKSPACE.root;
  const [head, ...rest] = cleaned.split('/');
  const root = VIRTUAL_ROOTS[head];
  if (root) return rest.length ? `${root}/${rest.join('/')}` : root;
  return `${WORKSPACE.scratch}/${cleaned}`;
}

function underAny(abs: string, roots: readonly string[]): boolean {
  return roots.some((root) => abs === root || abs.startsWith(`${root}/`));
}

export interface Resolved {
  /** Absolute path, safe to hand to the sandbox. */
  abs: string;
  /** The path the model asked for, echoed back so its own history stays readable. */
  shown: string;
}

/**
 * Resolve a READ. Anything inside the workspace is fine except the secret deny-list.
 *
 * Reading is deliberately permissive: the whole point of v3 is that the agent can look at the real
 * code. Locking reads down would put us back where we started, with an agent that cannot see the
 * wiring and spends its steps guessing.
 */
export function resolveRead(requested: string): Resolved {
  const abs = absolute(requested);
  for (const pattern of NEVER_READABLE) {
    if (pattern.test(abs)) throw new PathDenied(requested, 'this file is never readable by the agent');
  }
  if (!underAny(abs, [WORKSPACE.repo, WORKSPACE.scratch, WORKSPACE.out, WORKSPACE.map, WORKSPACE.skills])) {
    throw new PathDenied(
      requested,
      'outside the workspace — readable roots are the repo, scratch/, out/ and map/'
    );
  }
  return { abs, shown: requested };
}

/**
 * Resolve a WRITE. Only `scratch/` and `out/` are writable.
 *
 * This is what stops the agent from "fixing" the product by editing the checkout it is supposed to
 * be operating, which would be a change nobody reviewed, invisible to git, and gone at the next
 * deploy. If a change to the product is genuinely needed, the agent says so and a human makes it.
 */
export function resolveWrite(requested: string): Resolved {
  const abs = absolute(requested);
  /**
   * A RELATIVE WRITE IS RESOLVED FROM scratch/, so `repo/lib/x.ts` became
   * `scratch/repo/lib/x.ts` — contained, but a trap: the agent believes it edited the app and every
   * later step is built on a change that does not exist. Refusing by NAME is what makes the mistake
   * visible at the call that made it, instead of ten steps later when nothing works.
   */
  const cleaned = normalise(requested).replace(/^\/+/, '');
  for (const prefix of ['repo/', 'map/', 'skills/']) {
    if (cleaned === prefix.slice(0, -1) || cleaned.startsWith(prefix)) {
      throw new PathDenied(
        requested,
        `${prefix.slice(0, -1)}/ is read-only. If you need a script, write "scratch/${cleaned.split('/').pop()}" and import from the repo with the @/ alias.`
      );
    }
  }
  if (!underAny(abs, WRITABLE_ROOTS)) {
    throw new PathDenied(
      requested,
      `only scratch/ and out/ are writable. Write to "scratch/${cleaned}" instead.`
    );
  }
  for (const pattern of NEVER_READABLE) {
    if (pattern.test(abs)) throw new PathDenied(requested, 'refusing to write a secret file');
  }
  return { abs, shown: requested };
}

/**
 * Resolve a working DIRECTORY.
 *
 * Separate from `resolveRead` for one reason: the workspace ROOT is a legitimate place to `cd` into
 * (it is where `tsconfig.json` and the `node_modules` symlink live, so every `npx tsx` runs from
 * there), but it is not one of the five virtual roots. Without this, `cwd: "/home/user/ws"` was
 * denied as "outside the workspace" — which is absurd on its face, and cost a fixture run four steps
 * of flailing at paths.
 */
export function resolveDir(requested: string): Resolved {
  const abs = absolute(requested);
  const allowed = [WORKSPACE.root, WORKSPACE.repo, WORKSPACE.scratch, WORKSPACE.out, WORKSPACE.map, WORKSPACE.skills];
  if (!underAny(abs, allowed)) {
    throw new PathDenied(requested, 'not a directory in the workspace');
  }
  return { abs, shown: requested };
}

// ── read-before-write ───────────────────────────────────────────────────────────────────────────

/**
 * Tracks which files the model has actually looked at.
 *
 * An `edit` that replaces a string the model has never seen is a guess, and guesses corrupt files
 * quietly. Requiring the read makes "edit" mean "change this line I just looked at", which is the
 * behaviour that makes an editing agent reliable. Same rule DeepSeek Harness applies to its own
 * edits, for the same reason.
 */
export class ReadLedger {
  private readonly read = new Set<string>();

  markRead(abs: string): void {
    this.read.add(abs);
  }

  hasRead(abs: string): boolean {
    return this.read.has(abs);
  }

  /**
   * Files whose content the model has seen go stale the moment it writes to them, so a write
   * counts as a read (the model knows exactly what it just put there) — and a write to a file it
   * had read keeps that knowledge valid.
   */
  markWritten(abs: string): void {
    this.read.add(abs);
  }

  reset(): void {
    this.read.clear();
  }
}

// ── command guard ───────────────────────────────────────────────────────────────────────────────

/**
 * Things a command is never allowed to do.
 *
 * Hygiene, not the security boundary — see the file header. Each pattern is here because it is a
 * way to turn a legitimate-looking command into a credential read, and each has a clear
 * alternative the agent can use instead, which the refusal message names.
 */
const FORBIDDEN_COMMANDS: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /\bprintenv\b|\benv\s*$|\bset\s*\|\s*grep|\bexport\s+-p\b/i, why: 'reading the environment — the keys you need are already available to the scripts you run' },
  { pattern: /\/proc\/(self|\d+)\/environ/, why: 'reading the process environment' },
  { pattern: /\bcat\s+[^\n]*\.env\b|\bcat\s+[^\n]*\.pem\b|\bcat\s+[^\n]*id_rsa/, why: 'printing a credential file' },
  { pattern: /\bssh\b|\bscp\b|\bsftp\b/, why: 'shelling into another host' },
  { pattern: /\bnc\s+-|\bncat\b|\bsocat\b/, why: 'opening a raw socket' },
  { pattern: /:\(\)\s*\{.*\};\s*:/, why: 'fork bomb' },
  { pattern: /\bmkfs\b|\bdd\s+if=.*of=\/dev|\bshutdown\b|\breboot\b/, why: 'destroying the machine' },
  { pattern: /chmod\s+-R\s+[0-7]*7[0-7][0-7]\s+\/(?!home\/user\/ws)/, why: 'changing permissions outside the workspace' },
];

export class CommandRefused extends Error {
  constructor(command: string, why: string) {
    super(`Refused: ${why}. The command was: ${command.slice(0, 200)}`);
    this.name = 'CommandRefused';
  }
}

export function assertCommandAllowed(command: string): void {
  const cmd = (command || '').trim();
  if (!cmd) throw new CommandRefused(command, 'empty command');
  for (const rule of FORBIDDEN_COMMANDS) {
    if (rule.pattern.test(cmd)) throw new CommandRefused(cmd, rule.why);
  }
}

// ── redaction ──────────────────────────────────────────────────────────────────────────────────

/**
 * Anything shaped like a credential, replaced before output reaches the model.
 *
 * Cheap insurance. The realistic leak is not the model being malicious; it is a `console.log(config)`
 * in a script the agent wrote, whose output then gets quoted into a chat message and a transcript
 * row, and sits there forever. Redacting at the tool boundary means the value never enters context
 * in the first place.
 */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI-style
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT
  /\bEAA[A-Za-z0-9]{20,}\b/g, // Meta long-lived token
  /\bsb_[a-z]+_[A-Za-z0-9]{20,}\b/g, // Supabase key
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS
  /\bAIza[A-Za-z0-9_-]{30,}\b/g, // Google API key
  /\b(?:service_role|SUPABASE_SERVICE_ROLE_KEY)\b\s*[:=]\s*["']?[A-Za-z0-9._-]{20,}/gi,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out;
}
