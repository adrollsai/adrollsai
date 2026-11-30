/**
 * Turn a WhatsApp group export into a categorised property list.
 *
 * WHY THIS IS A SCRIPT AND NOT A MODEL TASK
 * -----------------------------------------
 * "Read my property groups and tell me what is for sale" is not a judgement problem. A WhatsApp export is a
 * flat text file with a very regular shape, and the work is: split it into messages, pull out what looks
 * like a property from each one, normalise the numbers (45 lakh / 4.5L / 45,00,000 are the same price),
 * then group the duplicates — because in a broker group the SAME flat gets posted by three people.
 *
 * Doing that with a model means hundreds of messages through a context window, an invented price per
 * message, and no way to check the arithmetic. Doing it here means the output is reproducible, the input
 * file is the record, and the agent's job becomes the interesting part: reading the result and telling the
 * owner what is actually in their market.
 *
 * WHAT IT UNDERSTANDS
 *   Android export:  `12/11/26, 9:41 am - Ramesh: 3BHK Sector 82, 45 lakh, call 98xxxxxx21`
 *   iOS export:      `[12/11/26, 09:41:12] Ramesh: 3BHK Sector 82, 45 lakh`
 *   Multi-line messages (a continuation line belongs to the message above it)
 *   `<Media omitted>`, `This message was deleted`, forwarded markers
 *
 * USAGE
 *   npx tsx /home/user/repo/scripts/categorise-property-chat.ts \
 *     --file /home/user/ws/scratch/attachments/property-group.txt \
 *     --out /home/user/ws/out/properties.json \
 *     --csv /home/user/ws/out/properties.csv
 *
 * Prints JSON: totals, every group, and — importantly — what it could NOT classify, so nothing is silently
 * dropped.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const filePath = arg('file');
if (!filePath) {
  console.error('--file is required (the exported .txt or .csv)');
  process.exit(2);
}

const outPath = arg('out');
const csvPath = arg('csv');
const city = (arg('city') || '').trim();

// ── parsing ─────────────────────────────────────────────────────────────────────────────────────

interface Msg {
  at: string | null;
  sender: string;
  text: string;
}

/**
 * Both export shapes, anchored at line start. The date format varies by phone locale (dd/mm/yy is the
 * default in India, mm/dd/yy in the US), so the date is captured but never interpreted — nothing here
 * depends on knowing the exact day, only on knowing which messages are separate.
 */
const ANDROID = /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?)\s*[-–]\s*([^:]{1,60}):\s?([\s\S]*)$/i;
const IOS = /^\[(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?)\]\s*([^:]{1,60}):\s?([\s\S]*)$/i;

function parseMessages(raw: string): Msg[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const messages: Msg[] = [];
  let current: Msg | null = null;

  for (const line of lines) {
    const m = line.match(ANDROID) || line.match(IOS);
    if (m) {
      if (current) messages.push(current);
      current = { at: `${m[1]} ${m[2]}`.trim(), sender: m[3].trim(), text: m[4] ?? '' };
    } else if (current) {
      // A line without a timestamp belongs to the message above it. This is why a multi-line listing
      // ("3BHK Sector 82\n45 lakh\nCall Ramesh") is ONE property and not three fragments.
      current.text += `\n${line}`;
    }
  }
  if (current) messages.push(current);
  return messages;
}

// ── extraction ──────────────────────────────────────────────────────────────────────────────────

const NOISE = /^(<media omitted>|image omitted|video omitted|sticker omitted|this message was deleted|you deleted this message|null)$/i;

/**
 * Monthly rent, which is a different market from a sale price and must not be banded like one.
 *
 * "Office in Sector 62, 1500 sqft, rent 45,000/month" previously produced no price at all (45,000 is not
 * ≥ ₹10,000 by the lakh/crore shapes and has no ₹ sign), so a rental listing looked like a listing with an
 * unknown price. Rent is captured separately, and the sale-price band is left empty for it — mixing a
 * ₹45,000 rent into a "25L-50L" band would put a tenant in a buyer's group.
 */
const RENT_PRICE =
  /(?:rent|rental|per\s*month|monthly|pcm|lease)\D{0,14}?(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)\s*(k|thousand|lakh|lacs?|l\b)?/i;

function parseRent(text: string): { rupees: number; raw: string } | null {
  const m = text.match(RENT_PRICE);
  if (!m) return null;
  const base = Number(m[1].replace(/[,\s]/g, ''));
  if (!Number.isFinite(base) || base <= 0) return null;
  const unit = (m[2] || '').toLowerCase();
  const rupees = /^(k|thousand)$/.test(unit) ? base * 1_000 : /^(lakh|lacs?|l)$/.test(unit) ? base * 1_00_000 : base;
  // A "rent" figure below ₹1,000 is almost certainly "rent agreement" or a phone number, not a monthly rent.
  return rupees >= 1_000 ? { rupees: Math.round(rupees), raw: m[0].trim() } : null;
}

/** ₹45,00,000 / 45 lakh / 4.5L / 1.2 cr / 45k → rupees. Returns null when there is no price at all. */
function parsePrice(text: string): { rupees: number; raw: string; unit: string } | null {
  const cleaned = text.replace(/(\d),(?=\d{3}\b)/g, '$1'); // 45,000 stays 45000 not 45.0k
  const crore = cleaned.match(/(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:crore|cr\b)/i);
  if (crore) return { rupees: Math.round(Number(crore[1]) * 1_00_00_000), raw: crore[0].trim(), unit: 'crore' };
  const lakh = cleaned.match(/(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:lakhs?|lacs?|laksh?|l\b)/i);
  if (lakh) return { rupees: Math.round(Number(lakh[1]) * 1_00_000), raw: lakh[0].trim(), unit: 'lakh' };
  const thousand = cleaned.match(/(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d+)?)\s*(?:thousand|k\b)/i);
  if (thousand) return { rupees: Math.round(Number(thousand[1]) * 1_000), raw: thousand[0].trim(), unit: 'thousand' };
  // A bare number of 5+ digits with Indian grouping or a ₹ sign is a price.
  const plain = text.match(/(?:₹|rs\.?\s*)(\d{4,})/i) || text.match(/\b(\d{2},\d{2},\d{3}|\d{1,3},\d{3},\d{3}|\d{6,8})\b/);
  if (plain) {
    const digits = Number(plain[1].replace(/[,\s]/g, ''));
    if (digits >= 10_000) return { rupees: digits, raw: plain[0].trim(), unit: 'absolute' };
  }
  return null;
}

const PROPERTY_TYPES: Array<{ re: RegExp; label: string }> = [
  { re: /\b(plot|plots|land|khasra|agricultural)\b/i, label: 'plot' },
  { re: /\b(villa|bungalow|independent house|kothi)\b/i, label: 'villa' },
  { re: /\b(shop|showroom|retail)\b/i, label: 'shop' },
  { re: /\b(office|co-?working|commercial)\b/i, label: 'office' },
  { re: /\b(warehouse|godown|industrial|shed)\b/i, label: 'warehouse' },
  { re: /\b(flat|apartment|builder floor|studio|1bhk|2bhk|3bhk|4bhk|bhk)\b/i, label: 'flat' },
];

const RENT = /\b(rent|rental|lease|per month|monthly|pcm|tenants?)\b/i;
const SALE = /\b(sale|selling|sell|resale|available for sale|outright)\b/i;

/** 3BHK / 2 BHK / 1200 sqft / 100 sq yards */
function parseSize(text: string): { bhk: number | null; sqft: number | null; raw: string | null } {
  const bhk = text.match(/(\d)\s*(?:bhk|b\.h\.k|bedroom|bed)/i);
  const sqft = text.match(/(\d{3,5})\s*(?:sq\.?\s*ft|sqft|square feet)/i);
  const sqyd = text.match(/(\d{2,4})\s*(?:sq\.?\s*yd|sqyd|gaj|gaz)/i);
  return {
    bhk: bhk ? Number(bhk[1]) : null,
    sqft: sqft ? Number(sqft[1]) : sqyd ? Math.round(Number(sqyd[1]) * 9) : null,
    raw: (sqft || sqyd || bhk)?.[0]?.trim() ?? null,
  };
}

function parsePhones(text: string): string[] {
  const found = text.match(/(?:\+?91[\s-]?)?[6-9]\d{9}\b|(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]\d{5}\b/g) || [];
  const out: string[] = [];
  for (const raw of found) {
    const digits = raw.replace(/\D/g, '').slice(-10);
    if (digits.length === 10 && !out.includes(digits)) out.push(digits);
  }
  return out;
}

/**
 * Locality, the part that decides whether two messages are the same market.
 *
 * No gazetteer — a hardcoded list of city localities is wrong the moment the business is somewhere else.
 * Instead: an Indian address tapers to a proper-noun cluster, so take the phrase after a locative word
 * ("in/at/near Sector 82"), else a sector/phase phrase, else the capitalised run.
 *
 * THE FIRST VERSION OF THIS WAS USELESS, and the failure is worth keeping in mind: it captured "Sector 82
 * 1200sqft 45 lakh ca" as a locality and "44" out of "at 44.5 lakh", so the SAME flat posted by two brokers
 * landed in two different groups and the duplicate detection — the whole point of the exercise — reported
 * zero. A place name does not contain a price, so the phrase is cut at the first size/price token, then at
 * the first stop-word, and anything that is only a number is rejected outright.
 */
const LOCATIVE = /\b(?:in|at|near|opposite|behind|beside|towards|next to|off)\s+([A-Za-z0-9][\w.\- ]{2,48})/;
const PLACE_HEAD = /^(?:sector|phase|block|khasra|gali|marg|road|nagar|colony|extension|layout|chowk|vihar|puram|enclave|greater|new)\b/i;

/** Where a place name stops: a number with a unit is a size or a price, never part of the address. */
const SIZE_OR_PRICE = /\b\d+(?:[.,]\d+)?\s*(?:bhk|b\.h\.k|bed|sq\.?\s*ft|sqft|sq\.?\s*yd|sqyd|gaj|gaz|lakhs?|lacs?|l|cr\b|crore|k\b|thousand)\b|\b\d{1,3}(?:,\d{2,3}){1,3}\b/i;
const STOP_WORD = /\b(?:call|contact|whatsapp|wa\b|price|rs\b|inr|only|urgent|available|ready|with|and|dm\b|pm\b|sir|madam|broker|deal|possession|floor|park|facing|corner|registry|negotiable|for)\b/i;

function tidyPlace(raw: string): string | null {
  let place = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!place) return null;

  const sizeCut = place.search(SIZE_OR_PRICE);
  if (sizeCut > 0) place = place.slice(0, sizeCut);
  const stopCut = place.search(STOP_WORD);
  if (stopCut > 0) place = place.slice(0, stopCut);
  place = place.replace(/[\s,.;:!?\-–]+$/, '').replace(/^[\s,.;:!?\-–]+/, '').trim();

  if (!place || /^\d+$/.test(place)) return null;
  // "44" out of "at 44.5 lakh" is a price, not a place. A numeral is only part of a name after a head word
  // (Sector 82, Phase 2) or as a sector-style token.
  if (/^\d/.test(place) && !PLACE_HEAD.test(place)) return null;

  const words = place.split(' ').slice(0, 4).join(' ');
  return words.length >= 2 ? words.charAt(0).toUpperCase() + words.slice(1) : null;
}

function parseLocality(text: string): string | null {
  const candidates: Array<string | undefined> = [];

  const locative = text.match(LOCATIVE);
  if (locative) candidates.push(locative[1]);

  const placePhrase = text.match(
    /\b(?:sector|phase|block|khasra|gali|nagar|colony|extension|layout|chowk|vihar|puram|enclave)\s*[-#]?\s*\d{0,3}(?:[\w ]{0,24})/i
  );
  if (placePhrase) candidates.push(placePhrase[0]);

  const capitalised = text.match(/\b([A-Z][a-zA-Z]{2,}(?:\s+[A-Z][a-zA-Z]{2,}){0,2})\b/);
  if (capitalised) candidates.push(capitalised[1]);

  for (const candidate of candidates) {
    const tidied = tidyPlace(candidate ?? '');
    if (tidied) return tidied;
  }
  return null;
}

/** The band a price falls in, so a group is readable: "40L–60L" beats 47,50,000 next to 58,00,000. */
function priceBand(rupees: number | null): string | null {
  if (!rupees) return null;
  const lakh = rupees / 1_00_000;
  if (lakh < 10) return 'under 10L';
  if (lakh < 25) return '10L-25L';
  if (lakh < 50) return '25L-50L';
  if (lakh < 100) return '50L-1Cr';
  if (lakh < 300) return '1Cr-3Cr';
  return '3Cr+';
}

// ── classify ───────────────────────────────────────────────────────────────────────────────────

interface Item {
  locality: string | null;
  type: string;
  band: string | null;
  bhk: number | null;
  sqft: number | null;
  priceRupees: number | null;
  priceRaw: string | null;
  /** Monthly rent when the listing is a rental; `band` stays empty for those. */
  rentRupees: number | null;
  rentRaw: string | null;
  intent: 'sale' | 'rent' | 'unknown';
  phones: string[];
  senders: string[];
  messages: number;
  firstHeard: string | null;
  lastHeard: string | null;
  examples: string[];
}

function classify(messages: Msg[]) {
  const items = new Map<string, Item>();
  const unclassified: Array<{ sender: string; at: string | null; text: string; why: string }> = [];
  let noise = 0;
  let fromSenders = new Set<string>();

  for (const msg of messages) {
    const text = msg.text.trim();
    if (!text || NOISE.test(text)) {
      noise++;
      continue;
    }
    fromSenders.add(msg.sender);

    const type = PROPERTY_TYPES.find((t) => t.re.test(text))?.label ?? null;
    const price = parsePrice(text);
    const size = parseSize(text);
    const locality = parseLocality(text);
    const phones = parsePhones(text);
    const rent = parseRent(text);
    /**
     * A rent figure settles the intent on its own. "rent 45,000/month" says rental without ever saying the
     * word "rent" in the way the SALE/RENT word lists expect, and a rental grouped with sales is the single
     * most misleading thing this script could produce.
     */
    const intent: 'sale' | 'rent' | 'unknown' = rent
      ? 'rent'
      : RENT.test(text)
        ? 'rent'
        : SALE.test(text)
          ? 'sale'
          : // A property quoted at lakhs or crores, with no rent figure, is being sold. Left 'unknown' this
            // put every ordinary listing in an "unstated" bucket and made the intent column useless.
            price && ['lakh', 'crore', 'absolute'].includes(price.unit) && price.rupees >= 5_00_000
            ? 'sale'
            : 'unknown';

    /**
     * WHAT COUNTS AS A PROPERTY MENTION.
     *
     * Two of: a type, a price, a size. One alone is a message about property in general ("rates going up
     * in Sector 82?"); two is a listing. This is the only judgement call in the file, and it is written
     * down so the agent can defend or override it rather than guess why a message was skipped.
     */
    const signals = [Boolean(type), Boolean(price || rent), Boolean(size.bhk || size.sqft)].filter(Boolean).length;
    if (!type && !price && !rent) {
      unclassified.push({ sender: msg.sender, at: msg.at, text: text.slice(0, 300), why: 'no property type and no price' });
      continue;
    }
    if (signals < 2) {
      unclassified.push({ sender: msg.sender, at: msg.at, text: text.slice(0, 300), why: 'only one signal (type, price or size)' });
      continue;
    }

    /**
     * The group key is the market, not the message: same place, same kind of thing, same price band — and
     * rentals are their own market, so they never share a key with a sale listing of the same size.
     */
    const marketBand = intent === 'rent' ? `rent-${priceBand(rent?.rupees ?? null) ?? 'unknown'}` : priceBand(price?.rupees ?? null) ?? 'unknown-price';
    const key = [locality ?? 'unknown-locality', type ?? 'property', marketBand].join(' | ').toLowerCase();

    const existing = items.get(key);
    if (existing) {
      existing.messages++;
      if (!existing.senders.includes(msg.sender)) existing.senders.push(msg.sender);
      for (const p of phones) if (!existing.phones.includes(p)) existing.phones.push(p);
      existing.lastHeard = msg.at;
      if (!existing.priceRupees && price) {
        existing.priceRupees = price.rupees;
        existing.priceRaw = price.raw;
        existing.band = priceBand(price.rupees);
      }
      if (!existing.rentRupees && rent) {
        existing.rentRupees = rent.rupees;
        existing.rentRaw = rent.raw;
      }
      if (!existing.sqft && size.sqft) existing.sqft = size.sqft;
      if (!existing.bhk && size.bhk) existing.bhk = size.bhk;
      if (existing.examples.length < 3) existing.examples.push(text.slice(0, 400));
    } else {
      items.set(key, {
        locality,
        type: type ?? 'property',
        band: intent === 'rent' ? null : priceBand(price?.rupees ?? null),
        bhk: size.bhk,
        sqft: size.sqft,
        priceRupees: price?.rupees ?? null,
        priceRaw: price?.raw ?? null,
        rentRupees: rent?.rupees ?? null,
        rentRaw: rent?.raw ?? null,
        intent,
        phones,
        senders: [msg.sender],
        messages: 1,
        firstHeard: msg.at,
        lastHeard: msg.at,
        examples: [text.slice(0, 400)],
      });
    }
  }

  const groups = [...items.entries()]
    .map(([key, item]) => ({ key, ...item }))
    .sort((a, b) => b.messages - a.messages || a.type.localeCompare(b.type));

  /**
   * Duplicates are the whole point of a broker group: one flat, three brokers, three prices. Anything
   * posted by more than one sender is flagged rather than silently counted three times as three flats.
   */
  const repeated = groups.filter((g) => g.senders.length > 1 || g.messages > 1);

  return {
    messages: messages.length,
    noise,
    senders: fromSenders.size,
    properties: groups.length,
    repeated,
    groups,
    unclassified,
  };
}

// ── output ─────────────────────────────────────────────────────────────────────────────────────

function csvEscape(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function main() {
  const raw = readFileSync(filePath!, 'utf8');

  // A CSV or JSON pasted instead of a chat export is still useful: treat the biggest text column as the
  // message body rather than refusing the file.
  let messages: Msg[];
  if (/\.json$/i.test(filePath!)) {
    const parsed = JSON.parse(raw);
    const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.messages) ? parsed.messages : [];
    messages = rows.map((r: any) => ({
      at: r.at ?? r.timestamp ?? r.created_at ?? null,
      sender: String(r.sender ?? r.name ?? r.from ?? 'unknown'),
      text: String(r.text ?? r.message ?? r.body ?? r.description ?? ''),
    }));
  } else if (/\.csv$/i.test(filePath!)) {
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const header = lines.shift()!.split(',').map((h) => h.trim().toLowerCase());
    const idx = (names: string[]) => header.findIndex((h) => names.includes(h));
    const textIdx = idx(['message', 'text', 'body', 'description', 'caption', 'notes']);
    const senderIdx = idx(['sender', 'name', 'from', 'author']);
    messages = lines.map((line) => {
      const cells = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || [];
      const clean = cells.map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
      return {
        at: null,
        sender: senderIdx >= 0 ? clean[senderIdx] || 'unknown' : 'unknown',
        text: textIdx >= 0 ? clean[textIdx] || '' : clean.join(' '),
      };
    });
  } else {
    messages = parseMessages(raw);
  }

  if (!messages.length) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          stage: 'parse',
          error: 'No messages found. WhatsApp export looks like `12/11/26, 9:41 am - Name: text`; if the file is something else, pass a .csv/.json or say what format it is.',
          file: filePath,
        },
        null,
        2
      )
    );
    return;
  }

  const result = classify(messages);

  const summary = result.groups.slice(0, 12).map((g) => ({
    what: `${g.bhk ? `${g.bhk}BHK ` : ''}${g.type}${g.locality ? ` in ${g.locality}` : ''}`,
    price: g.priceRaw ?? (g.rentRaw ? g.rentRaw + ' (rent)' : null),
    band: g.band,
    heard: g.messages,
    brokers: g.senders.length,
    contact: g.phones[0] ?? null,
  }));

  const payload = {
    ok: true,
    file: filePath,
    city: city || null,
    counts: {
      messages: result.messages,
      ignored: result.noise,
      people: result.senders,
      propertyListings: result.properties,
      repeatedAcrossSenders: result.repeated.length,
      couldNotClassify: result.unclassified.length,
    },
    /** The readable answer. Everything below it is the evidence. */
    summary,
    groups: result.groups,
    notClassified: result.unclassified.slice(0, 40),
    rules: {
      whatsappShapes: ['12/11/26, 9:41 am - Name: text', '[12/11/26, 09:41:12] Name: text'],
      propertyNeeds: 'at least two of: a property type, a price, a size',
      priceForms: ['45 lakh', '4.5L', '1.2 cr', '45,00,000', 'Rs 45,000'],
      localitySource: 'the place after in/at/near, else a sector/phase phrase, else the capitalised run',
      groupedBy: 'locality + property type + price band',
      duplicateSignal: 'more than one sender, or more than one message, in the same group',
    },
    next: 'Report the summary first, then the duplicates (they are the same property posted twice), and say plainly what could not be classified. Do not invent a price for a group whose priceRaw is null.',
  };

  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify({ ...payload, groups: result.groups, notClassified: result.unclassified }, null, 2), 'utf8');
    (payload as any).jsonPath = outPath;
  }

  if (csvPath) {
    const header = ['locality', 'type', 'bhk', 'sqft', 'price_raw', 'price_rupees', 'rent_raw', 'rent_rupees', 'band', 'intent', 'brokers', 'messages', 'phones', 'first_heard', 'last_heard', 'example'];
    const rows = result.groups.map((g) =>
      [
        g.locality,
        g.type,
        g.bhk,
        g.sqft,
        g.priceRaw,
        g.priceRupees,
        g.rentRaw,
        g.rentRupees,
        g.band,
        g.intent,
        g.senders.length,
        g.messages,
        g.phones.join(' '),
        g.firstHeard,
        g.lastHeard,
        g.examples[0]?.replace(/\n/g, ' '),
      ]
        .map(csvEscape)
        .join(',')
    );
    mkdirSync(dirname(csvPath), { recursive: true });
    writeFileSync(csvPath, [header.join(','), ...rows].join('\n') + '\n', 'utf8');
    (payload as any).csvPath = csvPath;
  }

  console.log(JSON.stringify(payload, null, 2));
}

main();

/** A module, so top-level names do not join the global scope (which silently collides with scratch files). */
export {};
