import { createClient } from '@supabase/supabase-js'
import dotenv from 'dotenv'
import fs from 'node:fs'

dotenv.config({ path: '.env.local' })

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const UID = '2f62a259-f23b-48ee-a920-c436f36eaa4b'
const text = fs.readFileSync('joy-campaign-run.log', 'utf8')
const phones = [...new Set([...text.matchAll(/^\s+ok\s+\d+.*?(\+\d{10,13})/gm)].map((m) => m[1]))]

function cfOf(v) {
  try { return typeof v === 'string' ? JSON.parse(v || '{}') : (v || {}) } catch { return {} }
}
function ist(iso) {
  if (!iso) return '-'
  return new Date(new Date(iso).getTime() + 5.5 * 3600e3).toISOString().replace('T', ' ').slice(0, 16) + ' IST'
}

const booked = []
const warm = []

for (const p of phones) {
  const { data } = await db.from('leads')
    .select('id,name,phone,pipeline_stage,booked_time,custom_fields,voice_call_summary,voice_recording_url')
    .eq('user_id', UID).ilike('phone', '%' + p.slice(-10) + '%').limit(1)
  const l = data && data[0]
  if (!l) continue
  const cf = cfOf(l.custom_fields)
  if (l.booked_time) booked.push({ l, cf })
  else if (cf.budget || cf.is_qualified === true) warm.push({ l, cf })
}

console.log('=== BOOKINGS (' + booked.length + ') ===')
for (const b of booked) {
  console.log('\n' + b.l.name + '  ' + b.l.phone)
  console.log('  slot      : ' + ist(b.l.booked_time))
  console.log('  budget    : ' + (b.cf.budget || '-') + ' | timeline: ' + (b.cf.timeline || '-'))
  console.log('  stage     : ' + b.l.pipeline_stage + ' | recording: ' + (b.l.voice_recording_url ? 'yes' : 'no'))
  console.log('  lead id   : ' + b.l.id)
  console.log('  summary   : ' + String(b.l.voice_call_summary || '').slice(0, 330))
}

console.log('\n=== WARM BUT NOT BOOKED (' + warm.length + ') ===')
for (const w of warm) {
  console.log('\n' + w.l.name + '  ' + w.l.phone)
  console.log('  budget: ' + (w.cf.budget || '-') + ' | timeline: ' + (w.cf.timeline || '-') + ' | qualified: ' + w.cf.is_qualified)
  console.log('  ' + String(w.l.voice_call_summary || '').slice(0, 260))
}
