/**
 * Tool groups — NAMES ONLY. The router that selected them is deleted.
 *
 * WHAT WAS HERE
 * -------------
 * `selectToolGroups(text)` matched phrases in the conversation against capability groups, so a turn
 * only carried the schemas it might need. In principle good; in practice it was the single largest
 * source of the agent's failure. Measured: "hello" pulled 78 tools / 32,744 tokens of prompt; "make a
 * 30 second video" matched the sandbox group and loaded no video tool at all; "greeting" pulled the
 * whole automation suite; "pause my facebook campaign" pulled 114 tools / 52,445 tokens. The signal
 * lists were deliberately greedy — "a MISSING group costs a failed task, which is far worse" — so the
 * router could only ever fail in the expensive direction.
 *
 * WHY IT IS GONE RATHER THAN TUNED
 * --------------------------------
 * Tuning it was tried, repeatedly, for months. The v3 engine removes the need for it: eight verbs,
 * always present, and capability reached through the repo instead of through a per-turn selection of
 * schemas. There is nothing to route.
 *
 * The TYPE and the LIST survive because they are still useful vocabulary — `app/api/mcp` exposes every
 * group over MCP, and the verification scripts use ALL_GROUPS to assert a capability's module is
 * registered. Nothing selects a subset by keyword any more.
 */

export type ToolGroup =
  | 'core'
  | 'sandbox'
  | 'media'
  | 'meta'
  | 'sites'
  | 'publishing'
  | 'recipes'
  | 'reporting'
  | 'automation'
  | 'research'
  | 'vision'
  | 'ops';

/** Every group, for the MCP surface and for scripts that assert a module is registered. */
export const ALL_GROUPS: ToolGroup[] = [
  'core',
  'sandbox',
  'media',
  'meta',
  'sites',
  'publishing',
  'recipes',
  'reporting',
  'automation',
  'research',
  'vision',
  'ops',
];
