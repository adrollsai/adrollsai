'use client'
/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */

/**
 * The voice-engine switch, and the Sarvam configuration that backs it.
 *
 * SCOPE — SUPER ADMIN ONLY, FOR NOW.
 *
 * The control is hidden for everyone else, and the routes behind it refuse them independently
 * (`lib/voice/sarvam/admin.ts`). Hiding is courtesy; the 403 is the permission.
 *
 * WHAT IT SHOWS, AND WHY IT IS BUILT THIS WAY
 *
 * A switch that can silently fail is worse than no switch, so this panel is explicit about state at
 * three levels:
 *
 *   1. **Engine** — which brain answers the phone for THIS account (Gemini Live or Sarvam).
 *   2. **Credentials** — the one Sarvam workspace, agent and line the whole product dials through.
 *      The API key is never rendered back; only a masked fingerprint, so a screenshot of this panel
 *      is not a leak.
 *   3. **Reality** — "Test connection" makes a real API call and "Place a test call" rings a real
 *      phone, because a saved form is not proof that a phone rings.
 *
 * It writes through its own routes rather than the parent form: the switch saves the moment it is
 * flipped (it is a mode change, not a draft), while the credentials save as a batch.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  PhoneCall,
  Phone,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react'
import { createClient } from '@/utils/supabase/client'
import { LANGUAGE_VOICE_GUIDE, VOICE_BINDING_RULE } from '@/lib/voice/sarvam/languages'

const SARVAM_LANGUAGES = [
  'Hindi',
  'English',
  'Bengali',
  'Gujarati',
  'Kannada',
  'Malayalam',
  'Tamil',
  'Telugu',
  'Punjabi',
  'Marathi',
  'Odia',
  'Assamese',
  'Sanskrit',
] as const

type Engine = 'gemini_live' | 'sarvam'

interface SarvamEngineCardProps {
  /** The account being configured — the impersonation target when a super admin is impersonating. */
  userId: string
  impersonateId?: string | null
}

interface Credentials {
  apiKey: string
  apiKeySet: boolean
  orgId: string
  workspaceId: string
  appId: string
  appVersion: number | null
  connectionId: string
  agentNumber: string
  language: string
  webhookSecretSet: boolean
}

interface ConfigResponse {
  success: boolean
  targetUserId: string
  targetName?: string | null
  engine: Engine
  resolution: { ok: boolean; missing: string[]; agent?: string; agentNumber?: string; language?: string }
  platform: Credentials
  account: Credentials & { inheritsPlatform?: boolean }
  console: { workspace: string; phoneNumbers: string; agents: string }
}

interface NumberRow {
  number: string
  connectionId: string
  deploymentId: string | null
  deploymentName: string | null
  status: string | null
  direction: string | null
  allottedTo: string | null
}

interface NumbersResponse {
  success: boolean
  configured: boolean
  missing: string[]
  numbers: NumberRow[]
  allottedNumber: string | null
  allottedDeploymentId: string | null
  connectionId: string
  agentNumber: string
  rentAt: string
  note: string
  targetName?: string | null
  error?: string | null
}

const EMPTY_CREDS: Credentials = {
  apiKey: '',
  apiKeySet: false,
  orgId: '',
  workspaceId: '',
  appId: '',
  appVersion: null,
  connectionId: '',
  agentNumber: '',
  language: 'Hindi',
  webhookSecretSet: false,
}

export default function SarvamEngineCard({ userId, impersonateId }: SarvamEngineCardProps) {
  const supabase = useMemo(() => createClient(), [])
  const targetId = impersonateId || userId

  const [checking, setChecking] = useState(true)
  const [isSuperAdmin, setIsSuperAdmin] = useState(false)

  const [engine, setEngine] = useState<Engine>('gemini_live')
  const [engineSaving, setEngineSaving] = useState(false)
  const [config, setConfig] = useState<ConfigResponse | null>(null)
  const [draft, setDraft] = useState<Credentials>(EMPTY_CREDS)
  const [savingCreds, setSavingCreds] = useState(false)
  const [saveMsg, setSaveMsg] = useState<string | null>(null)

  const [status, setStatus] = useState<any>(null)
  const [statusBusy, setStatusBusy] = useState(false)

  const [numbers, setNumbers] = useState<NumbersResponse | null>(null)
  const [numbersBusy, setNumbersBusy] = useState(false)
  const [allotNumber, setAllotNumber] = useState('')
  const [allotMsg, setAllotMsg] = useState<string | null>(null)

  const [webhook, setWebhook] = useState<any>(null)
  const [webhookBusy, setWebhookBusy] = useState(false)
  const [webhookMsg, setWebhookMsg] = useState<string | null>(null)

  const [testBusy, setTestBusy] = useState(false)
  const [testMsg, setTestMsg] = useState<string | null>(null)

  /**
   * The gate asks about the CALLER, never the target: a super admin impersonating a client must keep
   * the control, and a client must not gain it by being impersonated.
   */
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) {
          if (!cancelled) setIsSuperAdmin(false)
          return
        }
        const { data: profile } = await supabase
          .from('profiles')
          .select('role, email')
          .eq('id', user.id)
          .maybeSingle()
        const ok =
          profile?.role === 'super_admin' ||
          String(profile?.email || user.email || '').toLowerCase() === 'rchopra489@gmail.com'
        if (!cancelled) setIsSuperAdmin(Boolean(ok))
      } catch {
        if (!cancelled) setIsSuperAdmin(false)
      } finally {
        if (!cancelled) setChecking(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [supabase])

  const query = targetId ? `?impersonate=${encodeURIComponent(targetId)}` : ''

  const loadConfig = useCallback(async () => {
    try {
      const res = await fetch(`/api/voice/sarvam/config${query}`, { cache: 'no-store' })
      if (!res.ok) {
        setConfig(null)
        return
      }
      const data: ConfigResponse = await res.json()
      setConfig(data)
      setEngine(data.engine === 'sarvam' ? 'sarvam' : 'gemini_live')
      setDraft({
        ...EMPTY_CREDS,
        apiKey: '',
        apiKeySet: Boolean(data.platform?.apiKeySet),
        orgId: data.platform?.orgId || '',
        workspaceId: data.platform?.workspaceId || '',
        appId: data.platform?.appId || '',
        appVersion: data.platform?.appVersion ?? null,
        connectionId: data.platform?.connectionId || '',
        agentNumber: data.platform?.agentNumber || '',
        language: data.platform?.language || 'Hindi',
        webhookSecretSet: Boolean(data.platform?.webhookSecretSet),
      })
    } catch {
      setConfig(null)
    }
  }, [query])

  useEffect(() => {
    if (!isSuperAdmin) return
    void loadConfig()
  }, [isSuperAdmin, loadConfig])

  const loadNumbers = useCallback(async () => {
    setNumbersBusy(true)
    try {
      const res = await fetch(`/api/voice/sarvam/numbers${query}`, { cache: 'no-store' })
      const data: NumbersResponse = await res.json()
      setNumbers(data)
    } catch (err: any) {
      setNumbers(null)
      setAllotMsg(err?.message || 'Could not read the number inventory.')
    } finally {
      setNumbersBusy(false)
    }
  }, [query])

  const loadWebhook = useCallback(async () => {
    try {
      const res = await fetch('/api/voice/sarvam/webhook-config', { cache: 'no-store' })
      if (!res.ok) return
      setWebhook(await res.json())
    } catch {
      setWebhook(null)
    }
  }, [])

  const registerWebhook = async () => {
    setWebhookBusy(true)
    setWebhookMsg(null)
    try {
      const res = await fetch('/api/voice/sarvam/webhook-config', { method: 'POST' })
      const data = await res.json()
      if (!res.ok) {
        setWebhookMsg(data?.error || 'Could not register the webhook.')
        return
      }
      setWebhookMsg(data?.note || 'Registered.')
      void loadWebhook()
    } catch (err: any) {
      setWebhookMsg(err?.message || 'Could not register the webhook.')
    } finally {
      setWebhookBusy(false)
    }
  }

  useEffect(() => {
    if (!isSuperAdmin || engine !== 'sarvam') return
    void loadNumbers()
  }, [isSuperAdmin, engine, loadNumbers])

  useEffect(() => {
    if (!isSuperAdmin || engine !== 'sarvam') return
    void loadWebhook()
  }, [isSuperAdmin, engine, loadWebhook])

  if (checking || !isSuperAdmin) return null

  const flipEngine = async (next: Engine) => {
    if (next === engine || engineSaving) return
    const previous = engine
    setEngine(next)
    setEngineSaving(true)
    setSaveMsg(null)
    try {
      const res = await fetch('/api/voice/sarvam/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'account', impersonate: targetId, engine: next }),
      })
      const data = await res.json()
      if (!res.ok) {
        setEngine(previous)
        setSaveMsg(data?.error || 'Could not switch the engine.')
        return
      }
      if (data?.resolution && !data.resolution.ok) {
        setSaveMsg(`Switched, but Sarvam is not ready yet — missing ${data.resolution.missing.join(', ')}.`)
      } else {
        setSaveMsg(next === 'sarvam' ? 'Sarvam is now answering this account’s calls.' : 'Gemini Live is now answering this account’s calls.')
      }
      void loadConfig()
    } catch (err: any) {
      setEngine(previous)
      setSaveMsg(err?.message || 'Could not switch the engine.')
    } finally {
      setEngineSaving(false)
    }
  }

  const saveCredentials = async () => {
    setSavingCreds(true)
    setSaveMsg(null)
    try {
      const res = await fetch('/api/voice/sarvam/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'platform',
          // An empty key field means "leave the stored key alone", never "delete it".
          ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
          orgId: draft.orgId,
          workspaceId: draft.workspaceId,
          appId: draft.appId,
          appVersion: draft.appVersion ?? '',
          connectionId: draft.connectionId,
          agentNumber: draft.agentNumber,
          language: draft.language,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        setSaveMsg(data?.error || 'Could not save the Sarvam settings.')
        return
      }
      const missing: string[] = data?.resolution?.missing || []
      setSaveMsg(missing.length ? `Saved. Still missing ${missing.join(', ')}.` : 'Saved. Sarvam is fully configured.')
      setDraft((prev) => ({ ...prev, apiKey: '' }))
      void loadConfig()
      void loadNumbers()
    } catch (err: any) {
      setSaveMsg(err?.message || 'Could not save the Sarvam settings.')
    } finally {
      setSavingCreds(false)
    }
  }

  const testConnection = async () => {
    setStatusBusy(true)
    setStatus(null)
    try {
      const res = await fetch(`/api/voice/sarvam/status${query}`, { cache: 'no-store' })
      const data = await res.json()
      setStatus(data)
    } catch (err: any) {
      setStatus({ success: false, message: err?.message || 'Status check failed.' })
    } finally {
      setStatusBusy(false)
    }
  }

  const placeTestCall = async () => {
    setTestBusy(true)
    setTestMsg(null)
    try {
      const res = await fetch('/api/voice/sarvam/test-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: draft.language }),
      })
      const data = await res.json()
      if (!res.ok) {
        setTestMsg(data?.error || 'The test call was refused.')
        return
      }
      setTestMsg(`Dialling ${data.called} from ${data.from} (attempt ${data.attemptId}).`)
    } catch (err: any) {
      setTestMsg(err?.message || 'The test call failed.')
    } finally {
      setTestBusy(false)
    }
  }

  const allot = async () => {
    const value = allotNumber.trim()
    if (!value) return
    setNumbersBusy(true)
    setAllotMsg(null)
    try {
      const res = await fetch(`/api/voice/sarvam/numbers${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ number: value, tenantId: targetId }),
      })
      const data = await res.json()
      if (!res.ok) {
        setAllotMsg(data?.error || 'Allotment failed.')
        return
      }
      setAllotMsg(`${data.number} is now routed to this account’s Sarvam agent.`)
      setAllotNumber('')
      void loadNumbers()
    } catch (err: any) {
      setAllotMsg(err?.message || 'Allotment failed.')
    } finally {
      setNumbersBusy(false)
    }
  }

  const release = async (deploymentId: string) => {
    setNumbersBusy(true)
    setAllotMsg(null)
    try {
      const res = await fetch(
        `/api/voice/sarvam/numbers${query ? `${query}&` : '?'}deploymentId=${encodeURIComponent(deploymentId)}`,
        { method: 'DELETE' },
      )
      const data = await res.json()
      if (!res.ok) {
        setAllotMsg(data?.error || 'Release failed.')
        return
      }
      setAllotMsg('Routing removed. The number stays rented in the Sarvam console.')
      void loadNumbers()
    } catch (err: any) {
      setAllotMsg(err?.message || 'Release failed.')
    } finally {
      setNumbersBusy(false)
    }
  }

  const missing = config?.resolution?.missing || []
  const ready = Boolean(config?.resolution?.ok)

  return (
    <div className="space-y-4 border border-slate-200 bg-white p-4 rounded-2xl shadow-xs">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-xs font-extrabold text-slate-900 flex items-center gap-1.5">
            <Zap size={14} className="text-amber-500" /> Voice Engine
          </h4>
          <p className="text-[10px] text-slate-500 font-medium leading-relaxed mt-1">
            Which brain answers the phone. Gemini Live runs through our own carrier and bridge; Sarvam
            runs the whole call — telephony, listening, thinking and speaking — on their side.
          </p>
        </div>
        <span className="text-[8.5px] font-black uppercase tracking-wider bg-amber-50 text-amber-700 border border-amber-200/70 px-2 py-1 rounded-full shrink-0 flex items-center gap-1">
          <ShieldCheck size={10} /> Super Admin
        </span>
      </div>

      {/* Engine switch */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 justify-between bg-slate-50 border border-slate-200/70 rounded-xl p-3">
        <div className="bg-white p-1 rounded-full flex items-center border border-slate-200/60">
          <button
            type="button"
            onClick={() => flipEngine('gemini_live')}
            disabled={engineSaving}
            className={`px-3.5 py-1.5 rounded-full text-[11px] font-black transition-all cursor-pointer ${
              engine === 'gemini_live' ? 'bg-slate-950 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Gemini 3.1 Flash Live
          </button>
          <button
            type="button"
            onClick={() => flipEngine('sarvam')}
            disabled={engineSaving}
            className={`px-3.5 py-1.5 rounded-full text-[11px] font-black transition-all cursor-pointer ${
              engine === 'sarvam' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Sarvam Samvaad
          </button>
        </div>
        <div className="flex items-center gap-2">
          {engineSaving && <Loader2 size={13} className="animate-spin text-slate-400" />}
          <span
            className={`text-[10px] font-bold flex items-center gap-1 ${
              ready || engine === 'gemini_live' ? 'text-emerald-700' : 'text-amber-700'
            }`}
          >
            {engine === 'sarvam' ? (
              ready ? (
                <>
                  <CheckCircle2 size={11} /> Sarvam ready
                </>
              ) : (
                <>
                  <AlertTriangle size={11} /> Not configured
                </>
              )
            ) : (
              <>
                <CheckCircle2 size={11} /> Current engine
              </>
            )}
          </span>
        </div>
      </div>

      {saveMsg && (
        <p className="text-[10px] font-semibold text-slate-600 bg-slate-50 border border-slate-200/70 rounded-lg px-3 py-2">
          {saveMsg}
        </p>
      )}

      {engine === 'sarvam' && (
        <>
          {missing.length > 0 && (
            <div className="flex items-start gap-2 bg-amber-50 border border-amber-200/70 rounded-xl px-3 py-2">
              <AlertTriangle size={13} className="text-amber-600 shrink-0 mt-0.5" />
              <p className="text-[10px] font-semibold text-amber-800 leading-relaxed">
                Calls will fail until these are set: <strong>{missing.join(', ')}</strong>. They all come
                from the Sarvam workspace — organisation and workspace id from the dashboard URL, agent id
                and version from the agent’s menu, connection id and number under Deploy → Phone Numbers.
              </p>
            </div>
          )}

          {/* Credentials */}
          <div className="space-y-3 border border-slate-100 bg-slate-50/40 p-3 rounded-xl">
            <div className="flex items-center justify-between">
              <h5 className="text-[10px] font-black text-slate-500 uppercase tracking-wide">
                Sarvam workspace
              </h5>
              <a
                href={config?.console?.workspace || 'https://indus.sarvam.ai/samvaad'}
                target="_blank"
                rel="noreferrer"
                className="text-[10px] font-bold text-indigo-600 hover:text-indigo-700 flex items-center gap-1"
              >
                Open Sarvam console <ExternalLink size={10} />
              </a>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="space-y-1.5 md:col-span-2">
                <label className="text-[9.5px] font-black text-slate-400 uppercase block ml-1">
                  API key {draft.apiKeySet && <span className="text-emerald-600">(installed — leave blank to keep)</span>}
                </label>
                <input
                  type="password"
                  value={draft.apiKey}
                  onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                  placeholder={draft.apiKeySet ? '•••••••• (stored)' : 'sk_samvaad_…'}
                  className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-semibold outline-none focus:border-indigo-400 transition-all"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[9.5px] font-black text-slate-400 uppercase block ml-1">Organisation ID</label>
                <input
                  value={draft.orgId}
                  onChange={(e) => setDraft({ ...draft, orgId: e.target.value })}
                  placeholder="01a22610-…"
                  className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-semibold outline-none focus:border-indigo-400 transition-all"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[9.5px] font-black text-slate-400 uppercase block ml-1">Workspace ID</label>
                <input
                  value={draft.workspaceId}
                  onChange={(e) => setDraft({ ...draft, workspaceId: e.target.value })}
                  placeholder="01a22610-…"
                  className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-semibold outline-none focus:border-indigo-400 transition-all"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[9.5px] font-black text-slate-400 uppercase block ml-1">Agent ID</label>
                <input
                  value={draft.appId}
                  onChange={(e) => setDraft({ ...draft, appId: e.target.value })}
                  placeholder="Copy agent ID from Sarvam"
                  className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-semibold outline-none focus:border-indigo-400 transition-all"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[9.5px] font-black text-slate-400 uppercase block ml-1">Agent version</label>
                <input
                  type="number"
                  min={1}
                  value={draft.appVersion ?? ''}
                  onChange={(e) => setDraft({ ...draft, appVersion: e.target.value ? Number(e.target.value) : null })}
                  placeholder="1"
                  className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-semibold outline-none focus:border-indigo-400 transition-all"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[9.5px] font-black text-slate-400 uppercase block ml-1">Connection ID</label>
                <input
                  value={draft.connectionId}
                  onChange={(e) => setDraft({ ...draft, connectionId: e.target.value })}
                  placeholder="Telephony connection"
                  className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-semibold outline-none focus:border-indigo-400 transition-all"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[9.5px] font-black text-slate-400 uppercase block ml-1">
                  Agent phone number (E.164)
                </label>
                <input
                  value={draft.agentNumber}
                  onChange={(e) => setDraft({ ...draft, agentNumber: e.target.value })}
                  placeholder="+91…"
                  className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-semibold outline-none focus:border-indigo-400 transition-all"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[9.5px] font-black text-slate-400 uppercase block ml-1">Starting language</label>
                <select
                  value={draft.language}
                  onChange={(e) => setDraft({ ...draft, language: e.target.value })}
                  className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-bold outline-none focus:border-indigo-400 transition-all cursor-pointer"
                >
                  {SARVAM_LANGUAGES.map((language) => {
                    const ready = LANGUAGE_VOICE_GUIDE[language as keyof typeof LANGUAGE_VOICE_GUIDE]?.coverage === 'documented'
                    return (
                      <option key={language} value={language}>
                        {language}
                        {ready ? '' : ' — no native voice configured yet'}
                      </option>
                    )
                  })}
                </select>
              </div>
            </div>

            {LANGUAGE_VOICE_GUIDE[draft.language as keyof typeof LANGUAGE_VOICE_GUIDE]?.coverage !== 'documented' && (
              <div className="flex items-start gap-2 bg-rose-50 border border-rose-200/70 rounded-xl px-3 py-2">
                <AlertTriangle size={13} className="text-rose-600 shrink-0 mt-0.5" />
                <p className="text-[9.5px] font-semibold text-rose-800 leading-relaxed">
                  {draft.language} has no voice of its own in Sarvam&rsquo;s catalogue, so calls starting in
                  it will be spoken by the default (Hindi) speaker — the &ldquo;robotic&rdquo; sound. Either
                  open the agent in Sarvam → Speakers &amp; voice → <strong>Per-language voices</strong> and
                  map a {draft.language} speaker, or start these calls in Hindi.
                </p>
              </div>
            )}
            <p className="text-[9px] text-slate-500 font-medium leading-relaxed bg-white border border-slate-200/70 rounded-lg px-3 py-2">
              {VOICE_BINDING_RULE}
            </p>

            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                onClick={saveCredentials}
                disabled={savingCreds}
                className="py-2 px-3.5 bg-slate-950 hover:bg-slate-900 text-white rounded-full text-[10.5px] font-black flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
              >
                {savingCreds ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save credentials
              </button>
              <button
                type="button"
                onClick={testConnection}
                disabled={statusBusy}
                className="py-2 px-3.5 bg-white border border-slate-200 hover:border-slate-300 text-slate-700 rounded-full text-[10.5px] font-black flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
              >
                {statusBusy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Test connection
              </button>
              <button
                type="button"
                onClick={placeTestCall}
                disabled={testBusy || !ready}
                title={ready ? 'Rings your own phone through Sarvam' : 'Configure Sarvam first'}
                className="py-2 px-3.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-full text-[10.5px] font-black flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {testBusy ? <Loader2 size={12} className="animate-spin" /> : <PhoneCall size={12} />} Place a test call
              </button>
            </div>

            {testMsg && (
              <p className="text-[10px] font-semibold text-indigo-700 bg-indigo-50/60 border border-indigo-100 rounded-lg px-3 py-2">
                {testMsg}
              </p>
            )}

            {status && (
              <div
                className={`text-[10px] font-semibold leading-relaxed rounded-lg px-3 py-2 border ${
                  status.authenticated
                    ? 'bg-emerald-50 border-emerald-200/70 text-emerald-800'
                    : 'bg-rose-50 border-rose-200/70 text-rose-800'
                }`}
              >
                {status.authenticated ? (
                  <>
                    <CheckCircle2 size={11} className="inline mr-1" />
                    Authenticated. Agent {status.agent}, line {status.agentNumber}.{' '}
                    {status.deployments ? `${status.deployments.total} deployment(s)` : 'No deployments yet'}
                    {status.campaigns != null ? `, ${status.campaigns} campaign(s)` : ''}.
                  </>
                ) : (
                  <>
                    <AlertTriangle size={11} className="inline mr-1" />
                    {status.message || status.error || 'Not authenticated.'}
                    {status.hint ? <span className="block mt-1 opacity-80">{status.hint}</span> : null}
                  </>
                )}
              </div>
            )}
          </div>

          {/* Signed webhook — the difference between "trusts anything" and "verifies the sender" */}
          <div className="space-y-2 border border-slate-100 bg-slate-50/40 p-3 rounded-xl">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h5 className="text-[10px] font-black text-slate-500 uppercase tracking-wide flex items-center gap-1">
                  <ShieldCheck size={11} /> Call results webhook
                </h5>
                <p className="text-[9.5px] text-slate-500 font-medium leading-relaxed mt-1">
                  {webhook?.signed
                    ? 'Registered. Every delivery is HMAC-signed and verified before we write a call, a transcript or a credit charge.'
                    : 'Not registered yet — deliveries are unsigned, so anything that reaches the endpoint is trusted. Register it once to make Sarvam sign every result.'}
                </p>
              </div>
              <span
                className={`text-[8.5px] font-black uppercase tracking-wider px-2 py-1 rounded-full border shrink-0 ${
                  webhook?.signed
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200/70'
                    : 'bg-amber-50 text-amber-700 border-amber-200/70'
                }`}
              >
                {webhook?.signed ? 'signed' : 'unsigned'}
              </span>
            </div>
            <p className="text-[9px] font-mono text-slate-400 break-all">{webhook?.url || '—'}</p>
            <button
              type="button"
              onClick={registerWebhook}
              disabled={webhookBusy || !ready}
              className="py-2 px-3.5 bg-white border border-slate-200 hover:border-slate-300 text-slate-700 rounded-full text-[10.5px] font-black flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {webhookBusy ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
              {webhook?.signed ? 'Re-check webhook' : 'Register signed webhook'}
            </button>
            {webhookMsg && (
              <p className="text-[10px] font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg px-3 py-2">
                {webhookMsg}
              </p>
            )}
          </div>

          {/* Numbers */}
          <div className="space-y-3 border border-slate-100 bg-slate-50/40 p-3 rounded-xl">
            <div className="flex items-center justify-between">
              <h5 className="text-[10px] font-black text-slate-500 uppercase tracking-wide flex items-center gap-1">
                <Phone size={11} /> Phone numbers
              </h5>
              <a
                href={numbers?.rentAt || 'https://indus.sarvam.ai/samvaad/deploy/phone-numbers'}
                target="_blank"
                rel="noreferrer"
                className="text-[10px] font-bold text-indigo-600 hover:text-indigo-700 flex items-center gap-1"
              >
                Rent a number <ExternalLink size={10} />
              </a>
            </div>

            <p className="text-[9.5px] text-slate-500 font-medium leading-relaxed">
              {numbers?.note ||
                'Renting needs KYC and happens in the Sarvam console. Allotment — binding a number to this account’s agent — happens here.'}
            </p>

            {numbersBusy && <Loader2 size={13} className="animate-spin text-slate-400" />}

            {numbers?.numbers?.length ? (
              <div className="space-y-1.5">
                {numbers.numbers.map((row) => (
                  <div
                    key={`${row.number}-${row.deploymentId}`}
                    className="flex items-center justify-between gap-2 bg-white border border-slate-200 rounded-xl px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="text-[11px] font-extrabold text-slate-800">{row.number}</p>
                      <p className="text-[9px] text-slate-500 font-semibold truncate">
                        {row.deploymentName || 'deployment'} · {row.status || 'unknown'}
                        {row.allottedTo ? ` · ${row.allottedTo}` : ''}
                      </p>
                    </div>
                    {row.deploymentId && (
                      <button
                        type="button"
                        onClick={() => release(row.deploymentId as string)}
                        title="Remove routing for this number"
                        className="text-slate-400 hover:text-rose-600 transition-colors cursor-pointer"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              !numbersBusy && (
                <p className="text-[10px] text-slate-500 font-semibold">
                  {numbers?.error
                    ? numbers.error
                    : numbers?.configured
                      ? 'No numbers are routed yet — rent one in the Sarvam console, then allot it below.'
                      : 'Save the workspace credentials first.'}
                </p>
              )
            )}

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                value={allotNumber}
                onChange={(e) => setAllotNumber(e.target.value)}
                placeholder="+91… number to allot to this account"
                className="flex-1 bg-white border border-slate-200 py-2 px-3 rounded-xl text-[11px] font-semibold outline-none focus:border-indigo-400 transition-all"
              />
              <button
                type="button"
                onClick={allot}
                disabled={numbersBusy || !allotNumber.trim() || !ready}
                className="py-2 px-3.5 bg-slate-950 hover:bg-slate-900 text-white rounded-full text-[10.5px] font-black flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                <Sparkles size={12} /> Allot
              </button>
            </div>

            {allotMsg && (
              <p className="text-[10px] font-semibold text-slate-700 bg-white border border-slate-200 rounded-lg px-3 py-2">
                {allotMsg}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  )
}
