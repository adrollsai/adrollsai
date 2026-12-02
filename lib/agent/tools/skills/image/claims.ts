/**
 * MONEY, PERCENTAGE AND PHONE CLAIMS — found by tokenising, not by matching substrings.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The previous check was three regular expressions run over the raw brief, one of them:
 *
 *     /(?:₹|rs\.?|inr|\$|usd|aed|€|£)\s?[\d,.]+.../gi
 *
 * That pattern does not require a word boundary in front of `rs`, so it matched the
 * "rs" inside ordinary English words. Measured on a live funnel brief (2 Dec 2026):
 *
 *     "…for Indian real estate builders and developers"
 *                                     ^^^ "rs,"      ^^^ "rs."
 *
 * Both were reported as invented rupee amounts, so the image skill refused a brief that
 * contained no money at all. The agent burned four attempts rewording English before it
 * gave up and shipped 1 of 8 creatives. A false refusal is not a safe failure here: it
 * silently costs the whole job.
 *
 * Regex over prose is the wrong instrument for a money check, because prose is not a
 * string — it is words and numbers with roles. So this module tokenises first (words,
 * numbers, symbols, with positions), and then a small explicit state machine decides
 * what a token *is*. A currency word only counts when it is a whole token AND a number
 * follows it. "builders" is a word; "Rs." followed by digits is money; nothing is
 * inferred from a substring.
 *
 * Matching against facts is exact set membership of canonical numbers, never a substring
 * search. The old code asked `supportedString.includes(digits)`, which accepted "147" for
 * a verified "1,477" — the guard could be defeated by a prefix of the true number.
 */

export type ClaimKind = 'money' | 'percentage' | 'phone' | 'number';

export interface Claim {
  kind: ClaimKind;
  /** Exactly the characters the claim occupied, trimmed — what the error message quotes. */
  raw: string;
  /** Canonical numeric value: separators removed, decimal point kept. e.g. "1477", "1.2". */
  amount: string;
  /** Scale word that followed the number, when there was one. */
  scale?: string;
  /** The amount with its scale expanded to digits, e.g. "1.2 cr" -> "12000000". */
  expanded?: string;
  start: number;
  end: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Lexer
// ────────────────────────────────────────────────────────────────────────────

type TokenType = 'number' | 'word' | 'symbol';

interface Token {
  type: TokenType;
  text: string;
  start: number;
  end: number;
  /** True when no whitespace separates this token from the previous one. */
  joined: boolean;
}

const isDigit = (ch: string) => ch >= '0' && ch <= '9';
/** Letters, including Devanagari — a brief may be Hinglish or Hindi. */
const isLetter = (ch: string) => /[A-Za-z\u0900-\u097F]/.test(ch);

/**
 * Split text into number, word and symbol tokens.
 *
 * A number token is a run of digits with optional thousands separators and one decimal
 * part — "1,477", "1.2", "120000". A word token is a run of letters. Everything else is a
 * single-character symbol. No semantics happen here; that is the point.
 */
export function tokenise(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let sawSpace = true;

  while (i < text.length) {
    const ch = text[i];

    if (/\s/.test(ch)) {
      sawSpace = true;
      i += 1;
      continue;
    }

    const start = i;

    if (isDigit(ch)) {
      // digits, with commas and at most one decimal point swallowed
      let seenDot = false;
      while (i < text.length) {
        const c = text[i];
        if (isDigit(c)) { i += 1; continue; }
        if (c === ',' && isDigit(text[i + 1] ?? '')) { i += 1; continue; }
        if (c === '.' && !seenDot && isDigit(text[i + 1] ?? '')) { seenDot = true; i += 1; continue; }
        break;
      }
      tokens.push({ type: 'number', text: text.slice(start, i), start, end: i, joined: !sawSpace });
      sawSpace = false;
      continue;
    }

    if (isLetter(ch)) {
      while (i < text.length && isLetter(text[i])) i += 1;
      tokens.push({ type: 'word', text: text.slice(start, i), start, end: i, joined: !sawSpace });
      sawSpace = false;
      continue;
    }

    i += 1;
    tokens.push({ type: 'symbol', text: ch, start, end: i, joined: !sawSpace });
    sawSpace = false;
  }

  return tokens;
}

// ────────────────────────────────────────────────────────────────────────────
// Vocabulary
// ────────────────────────────────────────────────────────────────────────────

/** Symbols that mean "the number after me is money". */
const CURRENCY_SYMBOLS = new Set(['₹', '$', '€', '£', '¥']);

/** Words that mean "the number after me is money". Compared as whole tokens. */
const CURRENCY_WORDS = new Set([
  'rs', 'rs.', 'inr', 'usd', 'aed', 'gbp', 'eur', 'mrp', 'rupee', 'rupees', '₹',
]);

/** Words that mean "the number before me was money" (Indian usage: "999 rs"). */
const TRAILING_CURRENCY_WORDS = new Set(['rs', 'inr', 'rupee', 'rupees', 'only']);

/**
 * Scale words.
 *
 * `monetaryOnly` scales are unambiguous money in this product's vertical (no builder
 * writes "1.2 lakh" about anything but a price). The `attachedOrMarked` scales (k, m, mn,
 * million, thousand) are only treated as money when they are glued to the number ("50k")
 * or when a currency marker is already present — otherwise "5 m wide" would be a price.
 */
const SCALE_WORDS: Readonly<Record<string, { factor: number; monetaryOnly: boolean }>> = {
  cr: { factor: 10_000_000, monetaryOnly: true },
  crore: { factor: 10_000_000, monetaryOnly: true },
  crores: { factor: 10_000_000, monetaryOnly: true },
  lakh: { factor: 100_000, monetaryOnly: true },
  lakhs: { factor: 100_000, monetaryOnly: true },
  lac: { factor: 100_000, monetaryOnly: true },
  lacs: { factor: 100_000, monetaryOnly: true },
  k: { factor: 1_000, monetaryOnly: false },
  m: { factor: 1_000_000, monetaryOnly: false },
  mn: { factor: 1_000_000, monetaryOnly: false },
  million: { factor: 1_000_000, monetaryOnly: false },
  thousand: { factor: 1_000, monetaryOnly: false },
};

/** Words that turn the number before them into a percentage. */
const PERCENT_WORDS = new Set(['percent', 'percentage', 'pct', 'pc']);

/** Trailing currency words that are too generic to imply money on their own. */
const GENERIC_TRAILING = new Set(['only']);

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function isPunct(token: Token | undefined): boolean {
  return Boolean(token && token.type === 'symbol' && !CURRENCY_SYMBOLS.has(token.text) && token.text !== '%');
}

/** Skip punctuation between a marker and its number ("Rs." -> the dot -> "999"). */
function nextSignificant(tokens: Token[], from: number): number {
  let i = from;
  while (i < tokens.length && isPunct(tokens[i])) i += 1;
  return i;
}

function canonicalAmount(raw: string): string {
  return raw.replace(/,/g, '');
}

function expand(amount: string, scale: string | undefined): string | undefined {
  if (!scale) return undefined;
  const meta = SCALE_WORDS[scale];
  if (!meta) return undefined;
  const value = Number(amount);
  if (!Number.isFinite(value)) return undefined;
  // Rounded to an integer because that is how the figure is spoken and stored.
  return String(Math.round(value * meta.factor));
}

function digitsOf(text: string): string {
  return text.replace(/\D/g, '');
}

function normaliseWord(text: string): string {
  return text.toLowerCase();
}

// ────────────────────────────────────────────────────────────────────────────
// The scanner
// ────────────────────────────────────────────────────────────────────────────

/**
 * Every money, percentage and phone claim in a piece of text.
 *
 * Deterministic, pure, and safe to run twice. A claim needs a *role*, not a coincidence:
 * a currency marker with a number after it, a number with a scale word, a number with a
 * percent sign, or ten-plus digits in a row.
 */
export function scanClaims(text: string, options: { includeBareNumbers?: boolean } = {}): Claim[] {
  const source = String(text ?? '');
  const includeBareNumbers = options.includeBareNumbers === true;
  const tokens = tokenise(source);
  const claims: Claim[] = [];
  const consumed = new Set<number>();

  const push = (claim: Claim) => {
    if (!claims.some((c) => c.start === claim.start && c.end === claim.end)) claims.push(claim);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];

    // (1) A currency marker in front of a number: "₹999", "Rs. 1,499", "INR 2499".
    const isCurrencyMarker =
      (token.type === 'symbol' && CURRENCY_SYMBOLS.has(token.text)) ||
      (token.type === 'word' && CURRENCY_WORDS.has(normaliseWord(token.text)));

    if (isCurrencyMarker) {
      // "Rs." lexes as word "Rs" + symbol "."; either shape is fine.
      const j = nextSignificant(tokens, i + 1);
      const number = tokens[j];
      if (number && number.type === 'number' && !consumed.has(j)) {
        const k = nextSignificant(tokens, j + 1);
        const scaleToken = tokens[k];
        const scaleWord =
          scaleToken && scaleToken.type === 'word' ? normaliseWord(scaleToken.text) : undefined;
        const scale = scaleWord && SCALE_WORDS[scaleWord] ? scaleWord : undefined;
        const end = scale ? tokens[k].end : number.end;
        const amount = canonicalAmount(number.text);
        consumed.add(j);
        if (scale) consumed.add(k);
        push({
          kind: 'money',
          raw: source.slice(token.start, end).trim(),
          amount,
          ...(scale ? { scale, expanded: expand(amount, scale) } : {}),
          start: token.start,
          end,
        });
        i = scale ? k : j;
        continue;
      }
    }

    if (token.type !== 'number' || consumed.has(i)) continue;

    const amount = canonicalAmount(token.text);

    // (2) A number followed by a percent sign or the word "percent".
    const j = nextSignificant(tokens, i + 1);
    const after = tokens[j];
    const isPercent =
      (after && after.type === 'symbol' && after.text === '%') ||
      (after && after.type === 'word' && PERCENT_WORDS.has(normaliseWord(after.text)));

    if (isPercent) {
      const end = after.end;
      consumed.add(i);
      push({
        kind: 'percentage',
        raw: source.slice(token.start, end).trim(),
        amount,
        start: token.start,
        end,
      });
      continue;
    }

    // (3) A number with a scale word: "1.2 Cr", "4 crore", "50k".
    if (after && after.type === 'word') {
      const scaleWord = normaliseWord(after.text);
      const meta = SCALE_WORDS[scaleWord];
      if (meta) {
        const attached = after.joined;
        const counted = meta.monetaryOnly || attached;
        if (counted) {
          consumed.add(i);
          consumed.add(j);
          push({
            kind: 'money',
            raw: source.slice(token.start, after.end).trim(),
            amount,
            scale: scaleWord,
            expanded: expand(amount, scaleWord),
            start: token.start,
            end: after.end,
          });
          continue;
        }
      }

      // (4) Trailing currency: "999 rs", "1,499 rupees".
      if (TRAILING_CURRENCY_WORDS.has(scaleWord)) {
        const generic = GENERIC_TRAILING.has(scaleWord);
        if (!generic) {
          consumed.add(i);
          push({
            kind: 'money',
            raw: source.slice(token.start, after.end).trim(),
            amount,
            start: token.start,
            end: after.end,
          });
          continue;
        }
      }
    }

    // (5) A phone number: a run of ten or more digits, ignoring spaces, dashes and
    // brackets. Country code and spacing are presentation, the digit count is the signal.
    //
    // The run is scanned on the RAW text from this token forward, and every token it
    // covers is marked consumed — otherwise "+91 98726 69935" reports twice, once from
    // the 91 and again from the 98726.
    let runStart = token.start;
    const prevToken = tokens[i - 1];
    if (prevToken && prevToken.type === 'symbol' && prevToken.text === '+' && token.joined) {
      runStart = prevToken.start;
    }

    let p = runStart;
    let runDigits = '';
    let runEnd = runStart;
    while (p < source.length) {
      const ch = source[p];
      if (isDigit(ch)) { runDigits += ch; p += 1; runEnd = p; continue; }
      if (ch === '+' && runDigits === '') { p += 1; continue; }
      const separates = ch === '-' || ch === '(' || ch === ')' || ch === ' ' || ch === '.';
      if (separates && isDigit(source[p + 1] ?? '')) { p += 1; continue; }
      break;
    }

    if (runDigits.length >= 10) {
      for (let t = 0; t < tokens.length; t += 1) {
        if (tokens[t].start >= runStart && tokens[t].start < runEnd) consumed.add(t);
      }
      push({
        kind: 'phone',
        raw: source.slice(runStart, runEnd).trim(),
        amount: runDigits,
        start: runStart,
        end: runEnd,
      });
      continue;
    }

    // (6) A bare number, when the caller asked for that strictness. Money, percentage and
    // phone are always claims; a plain number is only a claim when the caller wants every
    // digit in the output to be traceable (see `auditPromptNumbers`). Years are exempt,
    // because "since 1984" and "RERA 2016" are context, not assertions about a figure.
    if (includeBareNumbers) {
      const plain = token.text.replace(/,/g, '');
      const isYear = /^\d{4}$/.test(plain) && Number(plain) >= 1900 && Number(plain) <= 2099;
      const longEnough = plain.replace(/\D/g, '').length >= 3;
      if (!isYear && longEnough) {
        consumed.add(i);
        push({
          kind: 'number',
          raw: token.text,
          amount: canonicalAmount(token.text),
          start: token.start,
          end: token.end,
        });
      }
    }
  }

  return claims.sort((a, b) => a.start - b.start);
}

// ────────────────────────────────────────────────────────────────────────────
// Matching claims against verified facts
// ────────────────────────────────────────────────────────────────────────────

/**
 * Every canonical number a set of facts is allowed to assert.
 *
 * Built by exact extraction — the numbers inside each fact value, plus each value's own
 * digits — so membership is a set lookup, never a substring test.
 */
export function factNumbers(facts: Record<string, unknown> | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!facts) return out;

  const add = (value: string) => {
    const digits = digitsOf(value);
    if (digits) out.add(digits);
    const canonical = canonicalAmount(value).replace(/[^\d.]/g, '');
    if (canonical) out.add(canonical);
  };

  for (const [key, value] of Object.entries(facts)) {
    const text = String(value ?? '');
    add(text);
    // scale-expanded form, so a fact "₹1.2 Cr" also satisfies the claim "1.2 crore"
    for (const claim of scanClaims(text)) {
      add(claim.amount);
      if (claim.expanded) out.add(claim.expanded);
    }
    // the number after a scale word, e.g. fact "1.2 Cr" -> "12000000" also covers 1.2
    void key;
  }

  // Phone numbers match on either the full run or its last ten digits.
  for (const value of [...out]) {
    if (value.length >= 12) out.add(value.slice(-10));
  }

  return out;
}

/** Human-readable form of one claim, as it is quoted back in the refusal. */
function describeClaim(claim: Claim): string {
  return claim.raw;
}

export interface ClaimScanOptions {
  /** Facts the brief is allowed to assert. Absent means: no claim of any kind is allowed. */
  facts?: Record<string, unknown> | null;
}

/**
 * Claims stated in `brief` that `facts` does not support.
 *
 * Empty means the brief is safe to render. A non-empty list is a refusal: the caller must
 * move those numbers into `facts` (having verified them) or take them out of the brief.
 */
export function findUnverifiedClaims(brief: string, facts: Record<string, unknown> | null | undefined): string[] {
  const supported = factNumbers(facts);
  const briefClaims = scanClaims(brief);

  const found: string[] = [];
  for (const claim of briefClaims) {
    const candidates = [claim.amount, claim.expanded].filter((v): v is string => Boolean(v));
    const ok = candidates.some((candidate) => {
      if (supported.has(candidate)) return true;
      // A phone claim may carry a country code the fact omits (or the reverse).
      if (claim.kind === 'phone') {
        const tail = candidate.slice(-10);
        return supported.has(tail);
      }
      return false;
    });
    if (!ok) {
      const described = describeClaim(claim);
      if (!found.includes(described)) found.push(described);
    }
  }

  return found;
}

/**
 * Numbers in a finished prompt that trace back to neither the facts nor the brief.
 *
 * The brief scan stops an invented price reaching the model. This second check exists
 * because the prompt is assembled from facts AND the cleaned brief AND fixed sentences,
 * and only the assembled string is what the provider actually receives — so it is the
 * string worth auditing. Used by the verify script and available to callers that want to
 * prove a prompt before spending a render.
 */
export function auditPromptNumbers(
  prompt: string,
  facts: Record<string, unknown> | null | undefined,
  allowedExtra: readonly string[] = [],
): Claim[] {
  const supported = factNumbers(facts);
  for (const extra of allowedExtra) {
    const digits = digitsOf(extra);
    if (digits) supported.add(digits);
    const canonical = canonicalAmount(extra).replace(/[^\d.]/g, '');
    if (canonical) supported.add(canonical);
  }
  return scanClaims(prompt, { includeBareNumbers: true }).filter((claim) => {
    const candidates = [claim.amount, claim.expanded].filter((v): v is string => Boolean(v));
    if (candidates.some((candidate) => supported.has(candidate))) return false;
    if (claim.kind === 'phone') {
      return !candidates.some((candidate) => supported.has(candidate.slice(-10)));
    }
    return true;
  });
}
