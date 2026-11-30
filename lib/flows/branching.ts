/**
 * Branching in flows: a condition evaluated at STEP TIME, and the branch it does not take skipped.
 *
 * THE DESIGN, AND WHY IT IS THIS ONE
 * The scheduler is a ledger, not a walk: when a flow fires, every step is written down as a row with
 * an absolute time, and a clock picks up whatever is due. That is what lets a flow wait two days
 * without holding a connection open. So a branch cannot be a jump — there is no program counter to
 * jump with.
 *
 * Two designs were possible:
 *   (a) a row for the condition itself, which when due rewrites the other branch's rows to `skipped`;
 *   (b) a PREDICATE RECORDED ON EACH ROW it guards, evaluated when that row is due.
 *
 * (b) is the one implemented, for three reasons:
 *   * it needs no new `kind` in `flow_schedules.kind`, which is a CHECK constraint — (a) would need a
 *     migration, and a migration that cannot be applied is a feature that does not work;
 *   * the decision is made against the lead AS IT IS WHEN THE STEP IS DUE, days after the flow
 *     started, which is the honest time to ask;
 *   * rows are skipped independently and idempotently, so a crash or a retried tick cannot make one
 *     branch run and then also run the other.
 *
 * The refusal is kept for what genuinely cannot run (see UNSUPPORTED_NODES in canvas-translation):
 * this module only removes the refusal for conditions, and only once it can prove a branch.
 *
 * PURE: no database, no network. The evaluation reuses `evaluateCondition`/`readPath` from engine.ts,
 * which the WhatsApp runner already uses, so there is one definition of what "contains" means.
 */

import type { FlowContext } from './engine';
import { COMPARISON_OPERATORS, compareValues, normaliseOperator, scoreQualification, splitBucket } from './engine';
import { readJsonObject, descendPath } from './json-column';
import { queryableTable } from '@/lib/agent/data/column-map';

/**
 * One predicate a scheduled step has to satisfy before it may run.
 *
 * `want` is the side of the condition this step sits on: a step on the TRUE branch carries
 * `want: true`. Nested conditions produce more than one gate, and ALL of them must pass.
 */
export interface BranchGate {
  /** The id of the condition node that produced this gate, so a skip can name it. */
  conditionId: string;
  /** Human label from the editor, for the skip reason and the run log. */
  label: string;
  /** Which side of the condition this step belongs to. */
  want: boolean;
  /** The comparison itself, in the editor's own vocabulary. */
  field: string;
  operator: string;
  value: unknown;
  /**
   * How the condition reads the lead. Kept as data so a gate can be re-evaluated (and reported)
   * without the flow definition to hand.
   */
  evaluationType?: string;
  /** `qualify` gates: the question set the score was produced from. */
  questions?: any[];
}

/**
 * The operator vocabulary is NOT defined here any more.
 *
 * This file used to carry its own alias table and its own comparator. They were a superset of
 * engine.ts's — `>=` and `<=` worked here and not there — so the same stored condition evaluated one
 * way at plan time and the other way at step time. Both now come from `engine.ts`, which is the only
 * place a comparison is implemented.
 */
export { normaliseOperator };

/** The fields a lead row actually has, dotted paths allowed (`custom_fields.budget`). */
function leadFieldIsReal(field: string): boolean {
  const spec = queryableTable('leads');
  if (!spec) return true; // no map: do not block on it
  const clean = String(field ?? '').trim().replace(/^lead\./, '').replace(/^\{\{|\}\}$/g, '');
  if (!clean) return false;
  const [head, ...rest] = clean.split('.');
  if (!spec.columns.includes(head)) return false;
  // A dotted path must start at a JSON-shaped column; anything else is a typo.
  if (rest.length && !['custom_fields', 'timeline'].includes(head)) return false;
  return true;
}

export interface ConditionInput {
  id?: string;
  title?: string;
  config?: Record<string, any>;
  data?: Record<string, any>;
}

export interface BuiltCondition {
  conditionId: string;
  label: string;
  field: string;
  operator: string;
  value: unknown;
  evaluationType: string;
  /** Why this condition cannot be trusted, if it cannot. Blocks activation. */
  problem?: string;
  /** `qualify` conditions: the question set the score comes from. */
  questions?: any[];
}

/**
 * Read a condition node into the shape the scheduler gates on.
 *
 * A condition that names no field, or a field a lead does not have, is a PROBLEM rather than a
 * condition that is quietly always false: a flow that looks branched and silently takes one side is
 * the exact failure this whole subsystem exists to stop.
 */
export function readCondition(node: ConditionInput): BuiltCondition {
  const cfg = node.config ?? node.data ?? {};
  const label = String(node.title ?? cfg.title ?? node.id ?? 'condition');
  const evaluationType = String(cfg.evaluationType ?? 'crm_attribute');
  const field = String(cfg.field ?? cfg.left ?? '').trim();
  const operator = String(cfg.operator ?? cfg.op ?? '==').trim();
  const value = cfg.value ?? cfg.right ?? null;

  const built: BuiltCondition = {
    conditionId: String(node.id ?? label),
    label,
    field,
    operator: normaliseOperator(operator),
    value,
    evaluationType,
  };

  if (!field) {
    built.problem = `"${label}" is a branch with no field to compare, so there is no way to choose a side`;
    return built;
  }
  if (!leadFieldIsReal(field)) {
    built.problem =
      `"${label}" branches on "${field}", which is not a field a lead has — the flow would take the ` +
      `same side for every lead. Branch on a CRM field (for example pipeline_stage, source, value, ` +
      `or custom_fields.<name> where the answer is actually stored).`;
    return built;
  }
  const op = built.operator;
  if (!(COMPARISON_OPERATORS as string[]).includes(op)) {
    built.problem = `"${label}" uses the comparison "${operator}", which this runner cannot evaluate`;
  }
  return built;
}

/** The gate a step on one side of a condition carries. */
export function gateFor(condition: BuiltCondition, want: boolean): BranchGate {
  return {
    conditionId: condition.conditionId,
    label: condition.label,
    want,
    field: condition.field,
    operator: condition.operator,
    value: condition.value,
    evaluationType: condition.evaluationType,
    ...(condition.questions?.length ? { questions: condition.questions } : {}),
  };
}

export interface GateEvaluation {
  ok: boolean;
  /** One line per gate, so a skip can say which predicate decided it. */
  detail: string;
}

/**
 * Evaluate every gate against a lead. Pure.
 *
 * `ok` is true only when EVERY gate's side matches the lead — a step nested under two conditions has
 * to satisfy both, which is what an owner drawing "if A and B" expects.
 */
export function evaluateGates(gates: BranchGate[] | undefined, lead: Record<string, any> | null): GateEvaluation {
  if (!gates?.length) return { ok: true, detail: 'no gates' };
  const ctx: FlowContext = { lead: lead ?? {} };
  const lines: string[] = [];
  for (const gate of gates) {
    const verdict = decideGate(gate, ctx);
    lines.push(verdict.detail);
    if (verdict.met !== gate.want) return { ok: false, detail: lines.join('; ') };
  }
  return { ok: true, detail: lines.join('; ') };
}

/**
 * What one gate decides, for the three kinds of branch a flow can have.
 *
 * An A/B split and a qualify score are not field comparisons: they are decisions computed from the
 * lead, and neither had any way to run on the scheduled path — a split node or a qualify node was
 * dropped by the planner, so a flow that looked like it tested two variants told every lead the same
 * thing. Both decisions already exist in `engine.ts` (`splitBucket`, `scoreQualification`) and the
 * WhatsApp runner already uses them, so this delegates rather than reimplementing: one definition of
 * which bucket a lead is in, everywhere.
 */
function decideGate(gate: BranchGate, ctx: FlowContext): { met: boolean; detail: string } {
  const lead = ctx.lead ?? {};

  if (gate.evaluationType === 'split') {
    const percentA = Number(gate.value ?? 50);
    const bucket = splitBucket(lead?.id, percentA);
    return {
      met: bucket === 'a',
      detail: `${gate.label}: ${percentA}% A/B split -> lead ${String(lead?.id ?? '(no id)').slice(0, 8)} is in bucket ${bucket}`,
    };
  }

  if (gate.evaluationType === 'qualify') {
    const stored = readJsonObject(lead?.custom_fields);
    const answers = (stored?.qualification_answers ?? stored?.answers ?? {}) as Record<string, string>;
    const result = scoreQualification({ passScore: Number(gate.value ?? 70), questions: gate.questions ?? [] }, { answers });
    return {
      met: result.passed,
      detail: `${gate.label}: qualification score ${result.score} vs pass ${Number(gate.value ?? 70)} -> ${result.passed ? 'passed' : 'failed'}`,
    };
  }

  const actual = readLeadValue(ctx, gate.field);
  const met = meets(gate, actual);
  return {
    met,
    detail:
      `${gate.label}: ${gate.field} ${gate.operator} ${JSON.stringify(gate.value)} -> actual ` +
      `${JSON.stringify(actual ?? null)} = ${met ? 'true' : 'false'}, this step is on the ` +
      `${gate.want ? 'TRUE' : 'FALSE'} branch`,
  };
}

/** Read a lead value the same way the WhatsApp runner does (`lead.x`, `custom_fields.x`, `{{x}}`). */
export function readLeadValue(ctx: FlowContext, field: string): unknown {
  const clean = String(field ?? '')
    .trim()
    .replace(/^\{\{|\}\}$/g, '')
    .replace(/^lead\./, '');
  if (!clean) return undefined;
  const lead = ctx.lead ?? {};
  const [head, ...rest] = clean.split('.');
  let value: any = lead[head];
  // `custom_fields` is a TEXT column holding JSON, so it arrives as a string from PostgREST and as
  // an object from a fixture. Both must read the same, or a gate is false only in production.
  if (value === undefined && lead.custom_fields) {
    const custom = readJsonObject(lead.custom_fields);
    if (head in custom) value = custom[head];
  }
  return descendPath(value, rest);
}

/** Does `actual` satisfy `gate`'s comparison, before the want/mirror step? */
function meets(gate: BranchGate, actual: unknown): boolean {
  // Delegates to the engine's single comparator, so a gate and a plan cannot disagree.
  return compareValues(actual, gate.operator, gate.value);
}

/** The editor writes `branch: 'true' | 'false' | 'main'` on the node itself. */
export function branchSideOf(node: { branch?: string }): boolean | null {
  const raw = String(node?.branch ?? '').trim().toLowerCase();
  if (raw === 'true' || raw === 'yes' || raw === 'a' || raw === 'passed' || raw === 'pass') return true;
  if (raw === 'false' || raw === 'no' || raw === 'b' || raw === 'failed' || raw === 'fail') return false;
  return null;
}
