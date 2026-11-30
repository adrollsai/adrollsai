/**
 * FIND THE THING THE OWNER JUST NAMED.
 *
 * THE FAILURE THIS EXISTS FOR (measured, 30 Nov, a real owner session)
 * -------------------------------------------------------------------
 * The owner attached a reference poster and wrote: "Create a 4:5 based creative image for **Gulnar
 * Serene**." The agent looked, could not find it, wrote FIVE near-identical search scripts
 * (`find-gulnar.ts` through `find-gulnar5.ts`), gave up, and told the customer:
 *
 *     "Gulnar Serene is not in your catalogue. I searched your listings, assets, landing pages and
 *      automations — no row, no price, no configuration, no location, no renders."
 *
 * That statement was false. The catalogue had TWO Gulnaar products the whole time, both live, both
 * with meta campaigns running. Two independent traps combined:
 *
 * TRAP 1 — THE NAME IS NOT IN A COLUMN CALLED `name`.
 *   `properties` has no `tags` column at all. The internal project name lives inside a JSON blob:
 *     properties.configurations = {"tags":["Gulnaar Serene"],"auto_gen_settings":{...}}
 *   The app's own UI searches it ("Tags Only" in Products & Services) and `utils/property-tags.ts`
 *   knows how to read it. An agent searching `title` and `description` — the obvious columns, and the
 *   only ones that look like a name — finds nothing, every time.
 *
 * TRAP 2 — ONE LETTER.
 *   The owner wrote "Guln**a**r". The record says "Guln**aa**r". A substring search for "gulnar"
 *   matches 0 of the account's 27 products; "gulnaar" matches 2. People type their own project names
 *   from memory, at speed, on a phone. Exact matching turns a one-letter slip into "you don't have
 *   that project", which is the single most expensive sentence an assistant can say to a customer
 *   about their own business.
 *
 * WHY THIS IS A MODULE AND NOT A PROMPT RULE
 * ------------------------------------------
 * A prompt can ask the model to "search loosely", and it will still hand-write a query with
 * `ilike '%gulnar%'`, because that is the natural translation of the instruction. The rules that
 * make a near-miss findable belong in code that is tested against the real pair of spellings. The
 * agent imports this; the app's own tag reader does the reading, so a change to where tags are stored
 * cannot leave this behind.
 */
import { getPropertyTags } from '@/utils/property-tags';

/** Anything the account might have named. Only `name`-ish text is read; ids and numbers are ignored. */
export interface NamedRow {
  id?: string;
  title?: string | null;
  name?: string | null;
  description?: string | null;
  configurations?: unknown;
  [key: string]: unknown;
}

export interface CatalogueMatch<T extends NamedRow = NamedRow> {
  row: T;
  /** The exact text that matched, so the agent can quote it back to the owner. */
  matchedOn: string;
  /** Where the name came from: 'title', 'tag', 'description'. */
  source: 'title' | 'tag' | 'description';
  score: number;
}

/**
 * Fold a name down to what it *means*, so spelling noise stops mattering.
 *
 *  - lowercase, so Gulnaar === gulnaar
 *  - strip everything that is not a letter or digit, so "Gulnaar-Serene" === "gulnaar serene"
 *  - COLLAPSE RUNS OF THE SAME LETTER, so "gulnaar" === "gulnar"
 *
 * The collapse is the whole trick. It is not a general spell-corrector and it is not meant to be: it
 * fixes the two mistakes people actually make typing a name they know — a doubled letter and a
 * dropped one — without ever mapping two genuinely different names onto each other, which a
 * vowel-stripping or aggressive-stemming approach would.
 */
export function foldName(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/(.)\1+/g, '$1');
}

/** Levenshtein distance, capped — enough to catch one wrong letter in a token. */
export function editDistance(a: string, b: string, cap = 3): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  const prev = new Array(b.length + 1).fill(0).map((_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
      if (Math.min(...prev) > cap) return cap + 1;
    }
  }
  return prev[b.length];
}

/**
 * Words that describe a CATEGORY, not a project.
 *
 * The gate caught this: with a plain "candidate contains the query" rule, the query "Apartment"
 * scored 0.92 against the title "4+1BHK Luxury Apartment" — a confident match on a generic word. On
 * a poster that is a wrong project silently chosen, which is worse than a question.
 *
 * In this business these words are everywhere and mean nothing on their own, because every catalogue
 * title is built out of them ("Low-density Premium Residential Living" is a whole product title). A
 * query made only of them cannot identify anything, so it is capped below the confident threshold and
 * the agent is expected to ask.
 */
const GENERIC_TOKENS = new Set([
  'apartment', 'apartments', 'flat', 'flats', 'floor', 'floors', 'villa', 'villas', 'plot', 'plots',
  'residential', 'commercial', 'luxury', 'premium', 'living', 'house', 'home', 'homes', 'project',
  'projects', 'society', 'tower', 'towers', 'property', 'properties', 'real', 'estate', 'land',
  'low', 'high', 'density', 'ready', 'move', 'new', 'launch', 'offer', 'offerings', 'offering',
  'space', 'spaces', 'studio', 'farmhouse', 'bhk', 'the', 'and', 'for', 'with',
]);

function hasDistinctiveToken(tokens: string[]): boolean {
  return tokens.some((t) => t.length >= 3 && !GENERIC_TOKENS.has(t) && !/^\d/.test(t));
}

/** Do two folded words plausibly name the same thing? */
function tokenMatches(queryToken: string, candidateToken: string): boolean {
  if (queryToken === candidateToken) return true;
  // "guln" (what an owner abbreviates to) should find "gulnaar"
  if (queryToken.length >= 3 && candidateToken.startsWith(queryToken)) return true;
  if (candidateToken.length >= 3 && queryToken.startsWith(candidateToken)) return true;
  if (queryToken.length >= 4 && editDistance(queryToken, candidateToken) <= 1) return true;
  return false;
}

/**
 * How well does `candidate` answer `query`? 0 = not at all, 1 = it is the same name.
 *
 * Deliberately generous in the middle of the range and strict at the top: the agent needs to be told
 * "no, nothing like that" only when there really is nothing, and needs a confident "yes" to act
 * without asking. Anything ambiguous lands between and the caller can ask one short question.
 */
export function nameScore(query: string, candidate: string): number {
  const q = foldName(query);
  const c = foldName(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1;

  const qTokens = q.split(' ').filter((t) => t.length >= 3);
  const cTokens = c.split(' ').filter(Boolean);
  if (!qTokens.length) return 0;

  /**
   * The containment shortcut applies only to MULTI-WORD queries. "Gulnaar Serene" inside
   * "Gulnaar Serene Tower Wing B" is the same project; "Apartment" inside a title is a category.
   */
  if (qTokens.length > 1 && (c.includes(q) || q.includes(c))) return 0.92;

  let matched = 0;
  for (const qt of qTokens) if (cTokens.some((ct) => tokenMatches(qt, ct))) matched++;
  const coverage = matched / qTokens.length;

  let score = coverage === 1 ? 0.85 : coverage >= 0.5 ? 0.5 + coverage * 0.2 : 0;
  // All the words matched, but they were all category words: this is a question, not a match.
  if (score > 0 && !hasDistinctiveToken(qTokens)) score = Math.min(score, 0.5);
  return score;
}

/** Every name a catalogue row can be known by, using the app's own tag reader. */
export function namesOf(row: NamedRow): Array<{ text: string; source: CatalogueMatch['source'] }> {
  const out: Array<{ text: string; source: CatalogueMatch['source'] }> = [];
  for (const v of [row.title, row.name]) {
    if (typeof v === 'string' && v.trim()) out.push({ text: v.trim(), source: 'title' });
  }
  // THE APP'S OWN READER — so `configurations.tags`, `internal_tags` and a real `tags` array are all
  // covered by the same code the Products screen uses, and this file cannot drift from it.
  for (const tag of getPropertyTags(row)) {
    if (tag && String(tag).trim()) out.push({ text: String(tag).trim(), source: 'tag' });
  }
  if (typeof row.description === 'string' && row.description.trim()) {
    out.push({ text: row.description.trim(), source: 'description' });
  }
  return out;
}

/**
 * Find every row in a catalogue that plausibly answers `query`, best first.
 *
 * A description participates only weakly: matching a whole paragraph on a token is how you end up
 * confidently choosing the wrong project, and a wrong project on a poster is worse than a question.
 */
export function findCatalogueMatches<T extends NamedRow>(query: string, rows: T[]): CatalogueMatch<T>[] {
  const ranked: CatalogueMatch<T>[] = [];
  for (const row of rows) {
    let best: CatalogueMatch<T> | null = null;
    for (const { text, source } of namesOf(row)) {
      let score = nameScore(query, text);
      // A description mention is corroboration, never proof.
      if (source === 'description') score = Math.min(score, 0.55);
      if (score > 0 && (!best || score > best.score)) best = { row, matchedOn: text, source, score };
    }
    if (best) ranked.push(best);
  }
  return ranked.sort((a, b) => b.score - a.score);
}

/** What a caller should do with a match set. */
export type MatchVerdict = 'found' | 'ambiguous' | 'none';

/**
 * Decide whether to act or to ask.
 *
 * THE TIE THAT COST A WRONG POSTER (found by running this against the live catalogue, not a fixture):
 * this account has TWO live Gulnaar projects — "Gulnaar Serene" and "Gulnaar Zenium". The owner saying
 * just "Gulnar" scores BOTH at 0.85, and a rule of "top score is high enough, go" picks whichever
 * sorted first. That is how an assistant confidently puts the wrong project on a poster, which is
 * worse for the customer than being asked one question.
 *
 * So a near-tie between two real candidates is `ambiguous`, not `found`. Only a clear winner with a
 * distinctive name in it earns the right to act unasked.
 */
export function judgeMatches(matches: Array<{ score: number }>): MatchVerdict {
  if (!matches.length) return 'none';
  const top = matches[0].score;
  if (top < 0.8) return 'ambiguous';
  const second = matches[1]?.score ?? 0;
  // Two names the owner could have meant, separated by nothing: ask which.
  if (second >= 0.8 && top - second < 0.05) return 'ambiguous';
  return 'found';
}

/**
 * The line the agent is told to obey, in one place so the prompt and the recipe cannot disagree.
 *
 * This text is the behaviour: it names WHERE the internal name lives, forbids the exact-match trap,
 * and forbids the five-script spiral that made one session unusable.
 */
export const CATALOGUE_LOOKUP_RULE =
  'When the owner names a project, property or product, it is almost always in `properties.configurations.tags` — ' +
  '`properties` has NO tags column, and the title is generic ("4+1BHK Luxury Apartment"). Owners misspell their ' +
  'own projects ("Gulnar" for "Gulnaar"), so NEVER match the whole name: read the catalogue once ' +
  '(`select=id,title,description,configurations`) and run `findCatalogueMatches(query, rows)` from ' +
  '`repo/lib/catalog/find-product.ts`, which reads tags through the app\'s own reader and tolerates a doubled ' +
  'or dropped letter. One lookup, not five scripts. If it returns nothing, say you looked in the catalogue and ' +
  'ask them for the name as it appears under Products & Services — do not conclude their project does not exist.';
