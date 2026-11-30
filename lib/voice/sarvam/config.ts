/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Where Sarvam credentials live, and how they are resolved.
 *
 * TWO LAYERS, ON PURPOSE.
 *
 *   - **Platform** — there is one Sarvam workspace for the whole product: one agent, one rented
 *     number, one API key. Renting a number needs KYC against a real business, so a per-tenant
 *     Sarvam account is not a thing we can automate. Platform credentials are stored in the
 *     `business_info` JSON of the platform super-admin profile (the same row the rest of the code
 *     already treats as "the platform", e.g. `utils/external-apis.ts`), with env vars as the
 *     fallback so a deploy can be configured without touching the database.
 *   - **Account** — a single tenant can be pointed at its own agent/line if we ever need it
 *     (a client with their own Sarvam workspace). Anything set on the account wins.
 *
 * `business_info` is TEXT holding JSON on this database — not a JSON column — so it is parsed very
 * defensively: a malformed row must not take the dialer down.
 */

import {
  SARVAM_FIELD_LABELS,
  SARVAM_LANGUAGES,
  VOICE_ENGINE_DEFAULT,
  type SarvamConfig,
  type SarvamConfigResolution,
  type SarvamConfigSource,
  type SarvamLanguage,
  type VoiceEngine,
} from './types';

/** Any JSON-ish bag: `profiles.business_info` after parsing. */
export type BusinessInfo = Record<string, any>;

/** business_info may arrive as a string, an object, or junk. Never throws. */
export function readBusinessInfo(raw: unknown): BusinessInfo {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as BusinessInfo;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as BusinessInfo) : {};
  } catch {
    return {};
  }
}

function envValue(...names: string[]): string {
  for (const name of names) {
    const v = process.env[name];
    if (v && String(v).trim()) return String(v).trim();
  }
  return '';
}

/** Accept the spellings a human might type and return Sarvam's enum value. */
export function normaliseLanguage(raw: unknown): SarvamLanguage {
  const wanted = String(raw ?? '').trim().toLowerCase();
  if (!wanted) return 'Hindi';
  // Ours are lowercase English names; theirs are capitalised. "hinglish" is the product default
  // and maps to Hindi, because Sarvam's Hindi agent code-switches into English on its own.
  if (wanted === 'hinglish' || wanted === 'hi' || wanted === 'hi-in') return 'Hindi';
  if (wanted === 'en' || wanted === 'en-in') return 'English';
  const match = SARVAM_LANGUAGES.find((l) => l.toLowerCase() === wanted);
  return match || 'Hindi';
}

/**
 * Which engine should answer this account's calls.
 *
 * Reads the account's own setting first. A global env default (`VOICE_ENGINE_DEFAULT`) exists so a
 * deploy can flip every account to Sarvam for a pilot without a database write — but an explicit
 * per-account choice always wins over it.
 */
export function resolveVoiceEngine(input: {
  businessInfo?: unknown;
  /** Set when the profile row was read with `voice_provider`; only consulted as a nudge. */
  allowEnvDefault?: boolean;
}): VoiceEngine {
  const bi = readBusinessInfo(input.businessInfo);
  const explicit = String(bi.voice_engine || '').trim().toLowerCase();
  if (explicit === 'sarvam') return 'sarvam';
  if (explicit === 'gemini' || explicit === 'gemini_live') return 'gemini_live';
  if (input.allowEnvDefault !== false) {
    const fromEnv = String(process.env.VOICE_ENGINE_DEFAULT || '').trim().toLowerCase();
    if (fromEnv === 'sarvam') return 'sarvam';
  }
  return VOICE_ENGINE_DEFAULT;
}

export interface ResolvedCredentials {
  resolution: SarvamConfigResolution;
}

function pick(
  field: keyof SarvamConfig,
  account: BusinessInfo,
  platform: BusinessInfo,
  envNames: string[],
  sources: Record<string, SarvamConfigSource>,
): string {
  const accountKey = `sarvam_${field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
  const fromAccount = String(account?.[accountKey] ?? '').trim();
  if (fromAccount) {
    sources[field] = 'account';
    return fromAccount;
  }
  const fromPlatform = String(platform?.[accountKey] ?? '').trim();
  if (fromPlatform) {
    sources[field] = 'platform';
    return fromPlatform;
  }
  const fromEnv = envValue(...envNames);
  if (fromEnv) {
    sources[field] = 'env';
    return fromEnv;
  }
  return '';
}

/**
 * Merge account → platform → env into one config.
 *
 * Pure: no database access, so it can be unit-tested and so the caller decides where the platform
 * row comes from. Use {@link loadSarvamConfig} when you actually need to hit the database.
 */
export function mergeSarvamConfig(input: {
  accountBusinessInfo?: unknown;
  platformBusinessInfo?: unknown;
}): SarvamConfigResolution {
  const account = readBusinessInfo(input.accountBusinessInfo);
  const platform = readBusinessInfo(input.platformBusinessInfo);
  const sources: Record<string, SarvamConfigSource> = {};

  const apiKey = pick('apiKey', account, platform, ['SARVAM_API_KEY', 'SARVAM_APP_API_KEY'], sources);
  const orgId = pick('orgId', account, platform, ['SARVAM_ORG_ID'], sources);
  const workspaceId = pick('workspaceId', account, platform, ['SARVAM_WORKSPACE_ID'], sources);
  const appId = pick('appId', account, platform, ['SARVAM_APP_ID', 'SARVAM_AGENT_ID'], sources);
  const versionRaw = pick('appVersion', account, platform, ['SARVAM_APP_VERSION'], sources);
  const connectionId = pick('connectionId', account, platform, ['SARVAM_CONNECTION_ID'], sources);
  const agentNumber = pick('agentNumber', account, platform, ['SARVAM_AGENT_NUMBER'], sources);
  const secret = pick('webhookSecret', account, platform, ['SARVAM_WEBHOOK_SECRET'], sources);
  const webhookId = pick('webhookId', account, platform, ['SARVAM_WEBHOOK_ID'], sources);
  const webhookSigningSecret = pick('webhookSigningSecret', account, platform, ['SARVAM_WEBHOOK_SIGNING_SECRET'], sources);

  const languageRaw =
    String(account?.sarvam_language ?? '').trim() ||
    String(platform?.sarvam_language ?? '').trim() ||
    envValue('SARVAM_LANGUAGE') ||
    'Hindi';

  const appVersion = Number.parseInt(versionRaw, 10);

  const config: SarvamConfig = {
    apiKey,
    orgId,
    workspaceId,
    appId,
    appVersion: Number.isFinite(appVersion) && appVersion > 0 ? appVersion : 0,
    connectionId,
    agentNumber,
    language: normaliseLanguage(languageRaw),
    webhookSecret: secret || null,
    webhookId: webhookId || null,
    webhookSigningSecret: webhookSigningSecret || null,
  };

  const missing: string[] = [];
  for (const field of ['apiKey', 'orgId', 'workspaceId', 'appId', 'appVersion', 'connectionId', 'agentNumber'] as const) {
    const value = config[field];
    const empty = field === 'appVersion' ? !(typeof value === 'number' && value > 0) : !value;
    if (empty) missing.push(SARVAM_FIELD_LABELS[field] || field);
  }

  return { config, sources, missing, ok: missing.length === 0 };
}

/** A short cache so a burst of calls does not re-read the platform row per dial. */
const PLATFORM_CACHE_MS = 60_000;
let platformCache: { at: number; businessInfo: BusinessInfo } | null = null;

/**
 * The platform's Sarvam config lives on the platform super-admin row.
 *
 * Deliberately tolerant: if the query fails or no super-admin exists, we return `{}` and the
 * resolver falls through to env vars. Failing closed here would take dialing down for everyone
 * because of one unreadable row.
 */
export async function loadPlatformBusinessInfo(
  supabaseAdmin: any,
  opts: { forceRefresh?: boolean } = {},
): Promise<BusinessInfo> {
  if (!opts.forceRefresh && platformCache && Date.now() - platformCache.at < PLATFORM_CACHE_MS) {
    return platformCache.businessInfo;
  }
  let businessInfo: BusinessInfo = {};
  try {
    const { data } = await supabaseAdmin
      .from('profiles')
      .select('id, role, email, business_info')
      .eq('role', 'super_admin');
    const rows = Array.isArray(data) ? data : [];
    // Prefer a row that actually carries Sarvam settings — with more than one super admin, "the
    // platform" must mean "the one that was configured", not "whichever row came back first".
    const configured = rows.find((r: any) => {
      const bi = readBusinessInfo(r?.business_info);
      return Boolean(String(bi?.sarvam_api_key || '').trim());
    });
    const chosen = configured || rows[0];
    businessInfo = readBusinessInfo(chosen?.business_info);
  } catch {
    businessInfo = {};
  }
  platformCache = { at: Date.now(), businessInfo };
  return businessInfo;
}

/** Clear the platform cache — used by the admin panel right after credentials are saved. */
export function invalidatePlatformCache(): void {
  platformCache = null;
}

/** Full resolution against the database: account first, then the platform row, then env. */
export async function loadSarvamConfig(
  supabaseAdmin: any,
  input: { accountBusinessInfo?: unknown; platformBusinessInfo?: unknown; forceRefresh?: boolean } = {},
): Promise<SarvamConfigResolution> {
  const platform =
    input.platformBusinessInfo !== undefined
      ? readBusinessInfo(input.platformBusinessInfo)
      : await loadPlatformBusinessInfo(supabaseAdmin, { forceRefresh: input.forceRefresh });
  return mergeSarvamConfig({ accountBusinessInfo: input.accountBusinessInfo, platformBusinessInfo: platform });
}

/**
 * Which webhook target to hand Sarvam: the stored config when there is one, else the raw URL.
 *
 * This is not cosmetic. Only a stored config makes Sarvam sign the delivery, so preferring it is
 * what upgrades the endpoint from "trusts anything that reaches it" to "verifies the sender".
 */
export function webhookTarget(
  config: SarvamConfig,
  appUrl: string,
): { webhook_id: string } | { url: string } {
  if (config.webhookId) return { webhook_id: config.webhookId };
  return { url: sarvamWebhookUrl(appUrl, { secret: config.webhookSecret }) };
}

/** The webhook URL Sarvam should POST call outcomes to. */
export function sarvamWebhookUrl(appUrl: string, opts: { secret?: string | null } = {}): string {
  const base = `${appUrl.replace(/\/$/, '')}/api/voice/sarvam/webhook`;
  const secret = String(opts.secret || envValue('SARVAM_WEBHOOK_SECRET')).trim();
  return secret ? `${base}?secret=${encodeURIComponent(secret)}` : base;
}

/** The Sarvam dashboard deep link for the steps we cannot do over the API (KYC, renting a number). */
export const SARVAM_CONSOLE = {
  workspace: 'https://indus.sarvam.ai/samvaad',
  phoneNumbers: 'https://indus.sarvam.ai/samvaad/deploy/phone-numbers',
  agents: 'https://indus.sarvam.ai/samvaad/build',
} as const;
