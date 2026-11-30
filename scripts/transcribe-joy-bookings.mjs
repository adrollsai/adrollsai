/**
 * Download + transcribe the recordings of specific Joy leads, so a booking can be
 * verified against what was actually said rather than a model's summary.
 *
 * Cloud Speech-to-Text v2 (chirp_3) bills to the GCP project, not the depleted
 * Gemini prepay credits. Sync recognize caps audio at 60s, so files are chunked
 * with the repo's ffmpeg-static first.
 *
 * Usage: node scripts/transcribe-joy-bookings.mjs
 */

import { createClient } from '@supabase/supabase-js'
import dotenv from 'dotenv'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
dotenv.config({ path: '.env.local' })

const ffmpeg = require('ffmpeg-static')
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const BUCKET = 'lead-voice-recordings'

const TARGETS = [
  { lead: '85ce53f8-e40c-4f5f-95b4-c48b31d8fde5', label: 'Suraj Bhan Singh (booked 24 Nov 13:00)' },
  { lead: '58978ed9-3728-4db8-9050-0523e6bb8f12', label: 'Naresh (booked 28 Nov 11:00)' },
  { lead: '8243ef03-ae7c-4cf5-b22a-5b7ace097ae2', label: 'Jay Beer (questionable booking 25 Nov)' },
]

const KEY = (process.env.GCP_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim()
let sa
try { sa = JSON.parse(KEY) } catch { sa = JSON.parse(Buffer.from(KEY, 'base64').toString('utf8')) }

const b64u = (i) => Buffer.from(i).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function token() {
  const now = Math.floor(Date.now() / 1000)
  const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claim = b64u(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  }))
  const signer = crypto.createSign('RSA-SHA256')
  signer.update(header + '.' + claim)
  const sig = b64u(signer.sign(sa.private_key))
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: header + '.' + claim + '.' + sig,
    }),
  })
  const j = await res.json()
  if (!j.access_token) throw new Error('token failed: ' + JSON.stringify(j).slice(0, 200))
  return j.access_token
}

function duration(file) {
  try { execFileSync(ffmpeg, ['-i', file], { stdio: 'pipe' }) } catch (e) {
    const m = String(e.stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/)
    if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  }
  return null
}

function split(file, outDir) {
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })
  execFileSync(ffmpeg, ['-i', file, '-f', 'segment', '-segment_time', '55', '-c', 'copy', path.join(outDir, 'c%03d.mp3')], { stdio: 'pipe' })
  return fs.readdirSync(outDir).filter((f) => f.endsWith('.mp3')).sort()
}

async function recognize(tok, base64) {
  const res = await fetch('https://us-speech.googleapis.com/v2/projects/' + sa.project_id + '/locations/us/recognizers/_:recognize', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      config: { autoDecodingConfig: {}, languageCodes: ['hi-IN', 'en-IN'], model: 'chirp_3', features: { enableAutomaticPunctuation: true } },
      content: base64,
    }),
    signal: AbortSignal.timeout(90000),
  })
  const t = await res.text()
  if (!res.ok) throw new Error(res.status + ' ' + t.slice(0, 200))
  const data = JSON.parse(t)
  return (data.results || []).map((r) => (r.alternatives && r.alternatives[0] ? r.alternatives[0].transcript : '') || '').join(' ').trim()
}

const tok = await token()
fs.mkdirSync('.tmp-recordings', { recursive: true })

for (const target of TARGETS) {
  const { data: l } = await db.from('leads').select('name,voice_recording_url').eq('id', target.lead).maybeSingle()
  console.log('\n' + '='.repeat(78))
  console.log(target.label)
  if (!l || !l.voice_recording_url) { console.log('  no recording URL'); continue }

  const marker = '/object/public/' + BUCKET + '/'
  const idx = l.voice_recording_url.indexOf(marker)
  const p = decodeURIComponent(l.voice_recording_url.slice(idx + marker.length))
  const { data: blob, error } = await db.storage.from(BUCKET).download(p)
  if (error || !blob) { console.log('  download failed: ' + (error && error.message)); continue }

  const file = '.tmp-recordings/' + target.lead + '.mp3'
  fs.writeFileSync(file, Buffer.from(await blob.arrayBuffer()))
  const secs = duration(file)
  console.log('  audio: ' + (secs ? Math.round(secs) + 's' : '?'))

  const chunks = split(file, '.tmp-recordings/chunks-' + target.lead)
  const parts = []
  for (const c of chunks) {
    try {
      const txt = await recognize(tok, fs.readFileSync(path.join('.tmp-recordings/chunks-' + target.lead, c)).toString('base64'))
      if (txt) parts.push(txt)
    } catch (e) { parts.push('[chunk failed: ' + e.message + ']') }
  }
  console.log('  --- spoken ---')
  console.log('  ' + parts.join(' ').replace(/\s+/g, ' ').trim())
}
