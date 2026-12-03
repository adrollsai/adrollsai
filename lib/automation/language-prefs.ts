/**
 * WHICH LANGUAGE EACH CHANNEL SPEAKS.
 *
 * The daily poster, the routine video and the AI phone call are three different products that reach
 * three different moments, so they get three independent languages. A plot developer in Sindagi wants
 * the call, the poster and the reel all in Kannada; a Delhi broker may want Hinglish calls but English
 * posters. A single account-wide "language" cannot say that, and until now there was no setting at all:
 * the creative pipeline always wrote English and the video pipeline always wrote Hinglish, whatever
 * the business actually spoke.
 *
 * Stored on `tenant_automations` — the row every cron already reads — as three nullable text columns
 * (`creative_language`, `video_language`, `calling_language`). NULL means "not chosen", and every
 * helper below then returns the old hardcoded default, so an account that never touches the setting
 * behaves exactly as it did before.
 */

export interface OutputLanguage {
  /** Stored value. Matches the vocabulary the script/voice routes already use. */
  id: string;
  /** What the operator sees. */
  label: string;
  /** The language's own name, so a Kannada speaker recognises ಕನ್ನಡ on the dropdown. */
  native: string;
  /**
   * How to tell a generator to write in it. Empty for English.
   *
   * These are instructions, not translations: "write the on-image text in Kannada script" is what an
   * image or script model needs. Numbers, prices and the brand name stay as they are — a price
   * rendered as Kannada words is unreadable at thumbnail size.
   */
  instruction: string;
}

export const OUTPUT_LANGUAGES: OutputLanguage[] = [
  { id: 'english', label: 'English', native: 'English', instruction: '' },
  {
    id: 'hinglish',
    label: 'Hinglish (Hindi in Latin script)',
    native: 'Hinglish',
    instruction:
      'Write the spoken/written copy in natural conversational Hinglish — everyday Hindi words in Latin letters mixed with English.',
  },
  {
    id: 'hindi',
    label: 'Hindi',
    native: 'हिन्दी',
    instruction: 'Write the copy in natural spoken Hindi, in Devanagari script.',
  },
  {
    id: 'kannada',
    label: 'Kannada',
    native: 'ಕನ್ನಡ',
    instruction:
      'Write the copy in natural spoken Kannada, in Kannada script. Keep the brand name, the price figure and the phone number in their existing Latin/numeric form — do not spell numbers out in words.',
  },
  {
    id: 'telugu',
    label: 'Telugu',
    native: 'తెలుగు',
    instruction: 'Write the copy in natural spoken Telugu, in Telugu script.',
  },
  {
    id: 'tamil',
    label: 'Tamil',
    native: 'தமிழ்',
    instruction: 'Write the copy in natural spoken Tamil, in Tamil script.',
  },
  {
    id: 'malayalam',
    label: 'Malayalam',
    native: 'മലയാളം',
    instruction: 'Write the copy in natural spoken Malayalam, in Malayalam script.',
  },
  {
    id: 'marathi',
    label: 'Marathi',
    native: 'मराठी',
    instruction: 'Write the copy in natural spoken Marathi, in Devanagari script.',
  },
  {
    id: 'gujarati',
    label: 'Gujarati',
    native: 'ગુજરાતી',
    instruction: 'Write the copy in natural spoken Gujarati, in Gujarati script.',
  },
  {
    id: 'bengali',
    label: 'Bengali',
    native: 'বাংলা',
    instruction: 'Write the copy in natural spoken Bengali, in Bengali script.',
  },
  {
    id: 'punjabi',
    label: 'Punjabi',
    native: 'ਪੰਜਾਬੀ',
    instruction: 'Write the copy in natural spoken Punjabi, in Gurmukhi script.',
  },
  {
    id: 'urdu',
    label: 'Urdu',
    native: 'اردو',
    instruction: 'Write the copy in natural spoken Urdu, in Urdu script.',
  },
];

const BY_ID = new Map(OUTPUT_LANGUAGES.map((l) => [l.id, l]));

export function isOutputLanguage(value: unknown): boolean {
  return typeof value === 'string' && BY_ID.has(value.trim().toLowerCase());
}

/** The language row for a stored value, or null. */
export function outputLanguage(value: unknown): OutputLanguage | null {
  if (typeof value !== 'string') return null;
  return BY_ID.get(value.trim().toLowerCase()) || null;
}

/** Any Language → instruction text, or '' when the language needs no special handling. */
function instructionFor(value: unknown): string {
  return outputLanguage(value)?.instruction || '';
}

/**
 * The language the daily creative should be written in.
 *
 * Default `english` — that is what the creative pipeline produced before this setting existed, so an
 * account that never chooses keeps getting exactly what it got yesterday.
 */
export function creativeLanguageInstruction(policy: { creative_language?: string | null } | null | undefined): string {
  return instructionFor(policy?.creative_language);
}

/** The language the routine video's script, voiceover and on-screen text should be in. Default `hinglish`. */
export function videoLanguage(policy: { video_language?: string | null } | null | undefined): string {
  const chosen = outputLanguage(policy?.video_language);
  return chosen ? chosen.id : 'hinglish';
}

export function videoLanguageInstruction(policy: { video_language?: string | null } | null | undefined): string {
  return instructionFor(policy?.video_language);
}

/**
 * The starting language for an AI phone call.
 *
 * Order: the explicit per-channel choice, then the account's own `business_info.default_calling_language`
 * (which older accounts set through the voice panel), then Hinglish as the shipped default.
 */
export function callingLanguage(
  policy: { calling_language?: string | null } | null | undefined,
  businessInfo?: { default_calling_language?: string | null } | null
): string {
  const chosen = outputLanguage(policy?.calling_language);
  if (chosen) return chosen.id;
  const inherited = outputLanguage(businessInfo?.default_calling_language);
  return inherited ? inherited.id : 'hinglish';
}
