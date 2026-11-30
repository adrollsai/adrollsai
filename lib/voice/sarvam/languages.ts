/**
 * How Sarvam binds a VOICE to a LANGUAGE — and why a call that sounds great in Hindi can sound
 * robotic the moment the caller switches to Punjabi.
 *
 * THE RULE, from Sarvam's own docs (Build → Voices / Conversation settings → Language personalisation):
 *
 *   "The agent selects the voice mapped to the STARTING language. The assigned speaker then remains
 *    consistent for the duration of the call, even if the caller switches languages mid-conversation."
 *
 * So a call has exactly ONE speaker for its whole life, chosen at second zero. Switching language
 * mid-call changes the words, not the voice. A Hindi Bulbul speaker reading Punjabi text is a Hindi
 * speaker doing an impression of Punjabi — which is precisely what "robotic Punjabi" sounds like.
 *
 * Consequences that shape this module:
 *
 *   1. The STARTING language is the most important setting on a call. Everything else about
 *      multilingual behaviour is downstream of it.
 *   2. Mid-call language switching is only as good as the languages the chosen voice can actually
 *      speak. It is a convenience, not a replacement for starting correctly.
 *   3. Per-language voices ("Overrides default voice") must be configured ON THE AGENT, per language,
 *      before a language is offered to callers. That is a console setting — no public API exposes
 *      the voice — so this module carries the documented catalogue and the readiness warning.
 */

import type { SarvamLanguage } from './types';

/** The one-sentence rule, surfaced in the panel and in logs. */
export const VOICE_BINDING_RULE =
  'Sarvam picks the speaker from the call’s STARTING language and keeps it for the whole call. ' +
  'Switching language mid-call changes the words, not the voice — so starting correctly is what decides quality.';

export interface LanguageVoiceGuide {
  /**
   * `documented` — Sarvam's docs name a voice for this language.
   * `unverified` — no voice named in the docs we hold; assume the default voice until configured.
   */
  coverage: 'documented' | 'unverified';
  /** A voice the docs give as an example for this language, when they give one. */
  exampleVoice: string | null;
  /** Why it matters for our product, in plain words. */
  note: string;
}

/**
 * Per-language voice guidance, from Sarvam's voice docs.
 *
 * Only the languages their documentation names a voice for are marked `documented`. The rest are
 * marked `unverified` on purpose: claiming a language is "ready" when nobody has listened to it is
 * how a customer hears robotic Punjabi on a live sales call.
 */
export const LANGUAGE_VOICE_GUIDE: Record<SarvamLanguage, LanguageVoiceGuide> = {
  Hindi: {
    coverage: 'documented',
    exampleVoice: 'Mansi',
    note: 'The default for most Indian real-estate audiences. Hinglish is spoken by dedicated Hinglish voices (Simran, Ishita, Shubh).',
  },
  English: {
    coverage: 'documented',
    exampleVoice: 'Arjun Bhatt',
    note: 'Indian-English voice; good when the audience is urban-professional.',
  },
  Gujarati: {
    coverage: 'documented',
    exampleVoice: 'Pooja',
    note: 'The V4 catalogue ships a Gujarati conversational voice.',
  },
  Odia: {
    coverage: 'documented',
    exampleVoice: 'Cynthia',
    note: 'Named in the docs as an example per-language voice.',
  },
  Telugu: {
    coverage: 'documented',
    exampleVoice: 'Tanya',
    note: 'A Telugu-mix narrator exists in V4.',
  },
  Punjabi: {
    coverage: 'unverified',
    exampleVoice: null,
    note: 'NO Punjabi voice is named in Sarvam’s docs. Until a Punjabi speaker is mapped under per-language voices, a Punjabi conversation is spoken by the starting language’s voice — the exact cause of the “robotic Punjabi” report.',
  },
  Bengali: { coverage: 'unverified', exampleVoice: null, note: 'No voice named in the docs; map one under per-language voices before offering it.' },
  Kannada: { coverage: 'unverified', exampleVoice: null, note: 'No voice named in the docs; map one under per-language voices before offering it.' },
  Malayalam: { coverage: 'unverified', exampleVoice: null, note: 'No voice named in the docs; map one under per-language voices before offering it.' },
  Tamil: { coverage: 'unverified', exampleVoice: null, note: 'No voice named in the docs; map one under per-language voices before offering it.' },
  Marathi: { coverage: 'unverified', exampleVoice: null, note: 'No voice named in the docs; map one under per-language voices before offering it.' },
  Sanskrit: { coverage: 'unverified', exampleVoice: null, note: 'Not a conversation language for outbound sales.' },
  Assamese: { coverage: 'unverified', exampleVoice: null, note: 'No voice named in the docs; map one under per-language voices before offering it.' },
};

/** Languages we are willing to START a call in, i.e. the ones with a documented native voice. */
export function languagesReadyToStart(): SarvamLanguage[] {
  return (Object.keys(LANGUAGE_VOICE_GUIDE) as SarvamLanguage[]).filter(
    (language) => LANGUAGE_VOICE_GUIDE[language].coverage === 'documented',
  );
}

export interface LanguageDecision {
  /** The language the call will start in — and therefore the voice it will use. */
  startingLanguage: SarvamLanguage;
  /** Where that choice came from, so a wrong-sounding call is traceable in one hop. */
  source: 'lead' | 'scenario' | 'account' | 'default';
  /** True when a voice for this language is documented by Sarvam. */
  voiceReady: boolean;
  /** Operators' warning, or null when there is nothing to warn about. */
  warning: string | null;
}

/**
 * Decide the starting language for one call.
 *
 * Order matters and reflects reality: what the LEAD told us beats an account-wide default, because
 * the lead is who has to understand the call. `pinned` (an explicit per-call choice, e.g. from the
 * panel's test-call button) wins outright.
 */
export function decideStartingLanguage(input: {
  pinned?: string | null;
  leadPreference?: string | null;
  scenarioLanguage?: string | null;
  accountDefault?: string | null;
  normalise: (raw: unknown) => SarvamLanguage;
}): LanguageDecision {
  const { normalise } = input;

  let startingLanguage: SarvamLanguage;
  let source: LanguageDecision['source'];

  if (String(input.pinned || '').trim()) {
    startingLanguage = normalise(input.pinned);
    source = 'scenario';
  } else if (String(input.leadPreference || '').trim()) {
    startingLanguage = normalise(input.leadPreference);
    source = 'lead';
  } else if (String(input.scenarioLanguage || '').trim()) {
    startingLanguage = normalise(input.scenarioLanguage);
    source = 'scenario';
  } else if (String(input.accountDefault || '').trim()) {
    startingLanguage = normalise(input.accountDefault);
    source = 'account';
  } else {
    startingLanguage = 'Hindi';
    source = 'default';
  }

  const guide = LANGUAGE_VOICE_GUIDE[startingLanguage];
  const voiceReady = guide.coverage === 'documented';

  return {
    startingLanguage,
    source,
    voiceReady,
    warning: voiceReady
      ? null
      : `This call starts in ${startingLanguage}, but Sarvam’s docs name no ${startingLanguage} voice. ` +
        `Unless a ${startingLanguage} speaker is mapped under the agent’s per-language voices, the ` +
        `default (Hindi) voice will speak ${startingLanguage} — the “robotic” sound. ` +
        'Set the lead’s preferred language, or map the voice, before judging quality.',
  };
}

/**
 * The guidance a caller should hear about mid-call switching, for insertion into the agent prompt.
 *
 * This is the part of the "bad Punjabi" problem that a prompt CAN fix: do not invite the agent to
 * switch into languages its voice cannot carry. Politeness is cheaper than a bad impression.
 */
export function languageSwitchingGuidance(allowed: SarvamLanguage[] = languagesReadyToStart()): string {
  const allowedList = allowed.join(', ');
  return [
    `You can hold this call in: ${allowedList}.`,
    'If the caller asks for another language, say warmly that you will continue in Hindi/English for',
    'clarity, and continue in one of the languages above. Never read another language’s script in a',
    'voice that cannot speak it — it sounds robotic and costs the business the call.',
  ].join('\n');
}
