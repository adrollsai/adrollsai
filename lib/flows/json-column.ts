/**
 * Reading a JSON-shaped TEXT column.
 *
 * `leads.custom_fields` (and a few siblings) are TEXT columns that hold JSON, so PostgREST hands
 * them back as a STRING. Reading one as an object — `lead.custom_fields?.[name]`, or
 * `name in lead.custom_fields` — silently yields undefined for every real row. The write succeeds,
 * the read returns nothing, and nobody sees an error.
 *
 * That failure has now caused three separate bugs: duplicate `call_logs` rows (the idempotency key
 * vanished), lost CRM bookkeeping on re-write, and — the one this module exists for — a flow
 * condition on `custom_fields.budget` that was false for every lead no matter what they answered.
 * The engine's own error message tells the owner to branch on `custom_fields.<name>`, so the engine
 * had better be able to read it.
 *
 * One definition, used by the condition evaluators, the branch gates and the voice payload builder.
 */

/** Parse a JSON-shaped column into an object. Always an object: never null, never throws. */
export function readJsonObject(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, any>;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : {};
  } catch {
    return {};
  }
}

/**
 * Walk a dotted path, opening a JSON-shaped column on the way down.
 *
 * `lead.custom_fields.budget` is the path the flow validator itself recommends, and it must work
 * whether `custom_fields` arrived as an object (a fixture, an in-memory lead) or as the JSON string
 * PostgREST actually returns. Indexing the string directly yields `undefined` for the third
 * segment, so the recommended path was the one that could never read anything in production.
 */
export function descendPath(start: unknown, keys: string[]): any {
  let value: any = start;
  for (const key of keys) {
    if (value == null) return undefined;
    if (typeof value === 'string') value = readJsonObject(value);
    value = value[key];
  }
  return value;
}
