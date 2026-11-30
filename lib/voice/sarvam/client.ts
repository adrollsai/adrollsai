/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * The Sarvam Voice Agents (Samvaad) REST client.
 *
 * Four separate services sit behind one host, each with its own base path — that is their design,
 * not a mistake here:
 *
 *   deployments (agents/inbound)  https://apps.sarvam.ai/api/app-authoring
 *   campaigns + cohorts           https://apps.sarvam.ai/api/scheduling
 *   instant outbound calls        https://apps.sarvam.ai/api/outbounds
 *   analytics (calls, transcripts) https://apps.sarvam.ai/api/analytics
 *
 * Auth is a single `X-API-Key` header. Two things about their errors are worth knowing because
 * they cost real time to discover:
 *
 *   1. An unknown/incorrect org id returns **401**, not 404 — it looks exactly like a bad key.
 *      So `SarvamApiError` reports the status *and* their `details` string, and the panel shows
 *      both; do not assume 401 means the key is wrong.
 *   2. Errors come back as `{ error: { message, type, code, data: { details } } }`, except for
 *      FastAPI validation errors on some paths. Both shapes are read here.
 */

import type { SarvamConfig, SarvamWebhookRef } from './types';

const SERVICES = {
  authoring: 'https://apps.sarvam.ai/api/app-authoring',
  scheduling: 'https://apps.sarvam.ai/api/scheduling',
  outbounds: 'https://apps.sarvam.ai/api/outbounds',
  analytics: 'https://apps.sarvam.ai/api/analytics',
} as const;

export type SarvamService = keyof typeof SERVICES;

export class SarvamApiError extends Error {
  status: number;
  code: string | null;
  details: string | null;
  body: any;

  constructor(message: string, opts: { status?: number; code?: string | null; details?: string | null; body?: any } = {}) {
    super(message);
    this.name = 'SarvamApiError';
    this.status = opts.status ?? 0;
    this.code = opts.code ?? null;
    this.details = opts.details ?? null;
    this.body = opts.body ?? null;
  }

  /** One line an operator can act on: status, their detail string, and nothing private. */
  toOperatorMessage(): string {
    const bits: string[] = [];
    if (this.status) bits.push(`Sarvam returned ${this.status}`);
    if (this.details) bits.push(this.details);
    else if (this.message) bits.push(this.message);
    return bits.join(': ');
  }
}

function parseErrorBody(body: any): { message: string; code: string | null; details: string | null } {
  if (!body || typeof body !== 'object') return { message: '', code: null, details: null };
  const err = body.error ?? body;
  const message = String(err?.message ?? body?.detail ?? body?.message ?? '').trim();
  const code = err?.code != null ? String(err.code) : null;
  const rawDetails = err?.data?.details ?? body?.detail;
  let details: string | null = null;
  if (typeof rawDetails === 'string') details = rawDetails.trim() || null;
  else if (Array.isArray(rawDetails)) {
    details = rawDetails
      .map((d: any) => [Array.isArray(d?.loc) ? d.loc.join('.') : '', d?.msg].filter(Boolean).join(': '))
      .filter(Boolean)
      .join('; ') || null;
  } else if (rawDetails && typeof rawDetails === 'object') {
    details = JSON.stringify(rawDetails).slice(0, 500);
  }
  return { message: message || 'Sarvam request failed', code, details };
}

interface CallOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** Milliseconds. Sarvam is fast; a hung request must not hold a call slot open. */
  timeoutMs?: number;
  /** Query string pairs. Values are encoded; skip null/undefined. */
  query?: Record<string, string | number | boolean | null | undefined>;
  /** Response shape. `json` (default) or `arrayBuffer` for recordings. */
  expect?: 'json' | 'arrayBuffer';
}

function buildUrl(service: SarvamService, path: string, query?: CallOptions['query']): string {
  const base = SERVICES[service];
  const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v === null || v === undefined || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

/**
 * One request, with a timeout and a normalised error.
 *
 * Every call goes through here so that timeouts, auth failures and validation failures all surface
 * as the same exception type with the same information, in the logs and in the admin panel.
 */
export async function sarvamRequest<T = any>(
  config: SarvamConfig,
  service: SarvamService,
  path: string,
  opts: CallOptions = {},
): Promise<T> {
  if (!config.apiKey) {
    throw new SarvamApiError('Sarvam API key is not configured', { status: 0, code: 'no_api_key' });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
  let res: Response;
  try {
    res = await fetch(buildUrl(service, path, opts.query), {
      method: opts.method || 'GET',
      headers: {
        'X-API-Key': config.apiKey,
        Accept: 'application/json',
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
      cache: 'no-store',
    });
  } catch (err: any) {
    clearTimeout(timeout);
    const aborted = err?.name === 'AbortError';
    throw new SarvamApiError(
      aborted ? `Sarvam did not respond within ${opts.timeoutMs ?? 20_000} ms` : err?.message || 'Sarvam request failed',
      { status: 0, code: aborted ? 'timeout' : 'network' },
    );
  }
  clearTimeout(timeout);

  if (!res.ok) {
    let parsed: any = null;
    try {
      parsed = await res.json();
    } catch {
      try {
        parsed = await res.text();
      } catch {
        parsed = null;
      }
    }
    const { message, code, details } = parseErrorBody(parsed);
    throw new SarvamApiError(message, { status: res.status, code, details, body: parsed });
  }

  if (opts.expect === 'arrayBuffer') return (await res.arrayBuffer()) as unknown as T;
  if (res.status === 204) return undefined as unknown as T;
  const text = await res.text();
  if (!text) return undefined as unknown as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SarvamApiError('Sarvam returned a response that was not JSON', { status: res.status, body: text.slice(0, 300) });
  }
}

/* ---------------------------------------------------------------------------------------------
 * Deployments — an agent wired to one or more phone numbers. This is how a number is *allotted*:
 * renting happens in the Sarvam console (it needs KYC), routing it to a tenant's agent happens here.
 * ------------------------------------------------------------------------------------------- */

export interface SarvamDeployment {
  deployment_id: string;
  app_id?: string;
  app_version?: number;
  name?: string | null;
  status?: string | null;
  channel_direction?: string | null;
  connection_configs?: Array<{ connection_id?: string; phone_numbers?: string[]; agent_phone_number?: string }>;
  webhook_config?: { url?: string; metadata?: Record<string, unknown> | null } | null;
  created_at?: string;
  [key: string]: unknown;
}

export async function listDeployments(
  config: SarvamConfig,
  opts: { limit?: number; offset?: number } = {},
): Promise<{ items: SarvamDeployment[]; total: number }> {
  const data = await sarvamRequest<any>(
    config,
    'authoring',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/deployments`,
    { query: { limit: opts.limit ?? 50, offset: opts.offset ?? 0 }, timeoutMs: 15_000 },
  );
  return { items: Array.isArray(data?.items) ? data.items : [], total: Number(data?.total || 0) };
}

export async function createDeployment(
  config: SarvamConfig,
  body: {
    name: string;
    app_id: string;
    app_version: number;
    connection_configs: Array<{ connection_id: string; phone_numbers: string[] }>;
    description?: string;
    webhook_config?: SarvamWebhookRef;
  },
): Promise<SarvamDeployment> {
  return sarvamRequest<SarvamDeployment>(
    config,
    'authoring',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/deployments`,
    { method: 'POST', body },
  );
}

export async function updateDeploymentStatus(
  config: SarvamConfig,
  deploymentId: string,
  status: 'active' | 'paused',
): Promise<unknown> {
  return sarvamRequest(
    config,
    'authoring',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/deployments/${deploymentId}/status`,
    { method: 'PUT', body: { status } },
  );
}

export async function deleteDeployment(config: SarvamConfig, deploymentId: string): Promise<unknown> {
  return sarvamRequest(
    config,
    'authoring',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/deployments/${deploymentId}`,
    { method: 'DELETE' },
  );
}

/* ---------------------------------------------------------------------------------------------
 * Instant outbound — one call, right now, to one number. This is the Sarvam equivalent of
 * `triggerVobizOutboundCall`: it replaces the whole callback/pipeline dance with one POST that
 * returns an `attempt_id`.
 * ------------------------------------------------------------------------------------------- */

export interface InstantOutboundBody {
  app_config: {
    app_id: string;
    app_version: number;
    app_type?: 'agent';
    connection_config: { connection_id: string; agent_phone_number: string };
    agent_variables?: Record<string, unknown> | null;
    app_overrides?: {
      initial_bot_message?: string | null;
      initial_state_name?: string | null;
      initial_language_name?: string | null;
    } | null;
  };
  user_config: { user_phone_number: string };
  webhook_config?: SarvamWebhookRef | null;
}

export async function createInstantOutbound(config: SarvamConfig, body: InstantOutboundBody): Promise<{ attempt_id: string }> {
  const data = await sarvamRequest<{ attempt_id?: string }>(
    config,
    'outbounds',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/outbounds`,
    { method: 'POST', body, timeoutMs: 25_000 },
  );
  const attemptId = String(data?.attempt_id || '').trim();
  if (!attemptId) throw new SarvamApiError('Sarvam accepted the call but returned no attempt id', { status: 200, body: data });
  return { attempt_id: attemptId };
}

/* ---------------------------------------------------------------------------------------------
 * Webhook configs — a stored target, and the only way to get SIGNED deliveries.
 *
 * With a raw `url` on a call, Sarvam posts the outcome unsigned: anyone who finds the endpoint can
 * forge a "connected" call, and a forged call writes a lead, a `call_logs` row and a credit charge.
 * A stored config signs every delivery with HMAC-SHA256 over "<timestamp>.<raw body>", which the
 * webhook route verifies before it touches anything.
 *
 * The signing secret comes back exactly once — here — and never again from list/get/update.
 * ------------------------------------------------------------------------------------------- */

export interface SarvamWebhookConfig {
  webhook_id: string;
  name: string;
  url: string;
  /** Only present on the create response. Store it immediately; it cannot be recovered. */
  signing_secret?: string;
  custom_headers?: Record<string, string> | null;
  created_at?: string;
  [key: string]: unknown;
}

export async function createWebhookConfig(
  config: SarvamConfig,
  body: { name: string; url: string; custom_headers?: Record<string, string> },
): Promise<SarvamWebhookConfig> {
  return sarvamRequest<SarvamWebhookConfig>(
    config,
    'scheduling',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/webhooks`,
    { method: 'POST', body },
  );
}

export async function listWebhookConfigs(config: SarvamConfig): Promise<SarvamWebhookConfig[]> {
  const data = await sarvamRequest<any>(
    config,
    'scheduling',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/webhooks`,
    { timeoutMs: 15_000 },
  );
  return Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
}

export async function updateWebhookConfig(
  config: SarvamConfig,
  webhookId: string,
  body: { name?: string; url?: string; custom_headers?: Record<string, string> | null },
): Promise<SarvamWebhookConfig> {
  return sarvamRequest<SarvamWebhookConfig>(
    config,
    'scheduling',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/webhooks/${webhookId}`,
    { method: 'PATCH', body },
  );
}

export async function deleteWebhookConfig(config: SarvamConfig, webhookId: string): Promise<unknown> {
  return sarvamRequest(
    config,
    'scheduling',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/webhooks/${webhookId}`,
    { method: 'DELETE' },
  );
}

/* ---------------------------------------------------------------------------------------------
 * Campaigns — Sarvam's own bulk dialer. Exposed so a future bulk path can hand a whole cohort to
 * them instead of looping instant calls; not used by the lead queue today (see docs).
 * ------------------------------------------------------------------------------------------- */

export async function listCampaigns(config: SarvamConfig, opts: { limit?: number } = {}): Promise<any[]> {
  const data = await sarvamRequest<any>(
    config,
    'scheduling',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/campaigns`,
    { query: { limit: opts.limit ?? 20 }, timeoutMs: 15_000 },
  );
  return Array.isArray(data?.items) ? data.items : [];
}

export async function createCampaign(config: SarvamConfig, body: Record<string, unknown>): Promise<any> {
  return sarvamRequest(
    config,
    'scheduling',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/campaigns`,
    { method: 'POST', body },
  );
}

export async function updateCampaignStatus(
  config: SarvamConfig,
  campaignId: string,
  status: 'active' | 'paused' | 'cancelled',
): Promise<unknown> {
  return sarvamRequest(
    config,
    'scheduling',
    `/v1/orgs/${config.orgId}/workspaces/${config.workspaceId}/campaigns/${campaignId}/status`,
    { method: 'PUT', body: { status } },
  );
}

/* ---------------------------------------------------------------------------------------------
 * Analytics — transcripts and recordings for a finished call. Both are keyed by the interaction id
 * the webhook handed us. The interaction id contains a `/`; Sarvam accepts it raw or encoded.
 * ------------------------------------------------------------------------------------------- */

export async function listAttempts(
  config: SarvamConfig,
  opts: { startDatetime: string; endDatetime: string; limit?: number; offset?: number },
): Promise<{ items: any[]; total: number }> {
  const data = await sarvamRequest<any>(
    config,
    'analytics',
    `/v1/${config.orgId}/${config.workspaceId}/${config.appId}/attempts`,
    {
      query: {
        start_datetime: opts.startDatetime,
        end_datetime: opts.endDatetime,
        limit: opts.limit ?? 20,
        offset: opts.offset ?? 0,
      },
      timeoutMs: 20_000,
    },
  );
  return { items: Array.isArray(data?.items) ? data.items : [], total: Number(data?.total || 0) };
}

export async function listInteractions(
  config: SarvamConfig,
  opts: { startDatetime: string; endDatetime: string; limit?: number; includeTranscript?: boolean },
): Promise<{ items: any[]; total: number }> {
  const data = await sarvamRequest<any>(
    config,
    'analytics',
    `/v1/${config.orgId}/${config.workspaceId}/${config.appId}/interactions`,
    {
      query: {
        start_datetime: opts.startDatetime,
        end_datetime: opts.endDatetime,
        limit: opts.limit ?? 20,
        ...(opts.includeTranscript ? { include_transcript: 'true' } : {}),
      },
      timeoutMs: 20_000,
    },
  );
  return { items: Array.isArray(data?.items) ? data.items : [], total: Number(data?.total || 0) };
}

export async function getTranscript(config: SarvamConfig, interactionId: string): Promise<any> {
  return sarvamRequest(
    config,
    'analytics',
    `/v1/${config.orgId}/${config.workspaceId}/${config.appId}/transcripts/${encodeURIComponent(interactionId)}`,
    { timeoutMs: 20_000 },
  );
}

/** The call audio as WAV bytes. Callers archive it; it is never handed to a browser directly. */
export async function getRecording(config: SarvamConfig, interactionId: string): Promise<ArrayBuffer> {
  return sarvamRequest<ArrayBuffer>(
    config,
    'analytics',
    `/v1/${config.orgId}/${config.workspaceId}/${config.appId}/recordings/${encodeURIComponent(interactionId)}`,
    { expect: 'arrayBuffer', timeoutMs: 60_000 },
  );
}

/**
 * Cheap credential probe: one deployment list, which every workspace can answer.
 *
 * Returns a structured verdict rather than throwing, because the admin panel needs to render the
 * reason a configuration is not working, not a stack trace.
 */
export async function probeSarvam(config: SarvamConfig): Promise<{
  ok: boolean;
  error?: string;
  detail?: string | null;
  status?: number;
  deployments?: number;
}> {
  try {
    const { total } = await listDeployments(config, { limit: 1 });
    return { ok: true, deployments: total };
  } catch (err: any) {
    if (err instanceof SarvamApiError) {
      return { ok: false, error: err.message, detail: err.details, status: err.status };
    }
    return { ok: false, error: err?.message || 'Sarvam probe failed' };
  }
}
