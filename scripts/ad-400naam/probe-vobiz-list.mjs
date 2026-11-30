/**
 * Can we list recordings for a TIME WINDOW, not just by call uuid?
 *
 * The sweep as written depends on `vobiz_call_uuid` having been stored, which it never was — so it
 * finds nothing and the bug is still there for every historical call. If the carrier lets us list
 * recordings for a window, we can match them to leads by phone number and recover them.
 *
 * This calls the real API with the real credentials and prints the SHAPE of the response, with URLs
 * truncated. Read-only: it lists, it does not download.
 */
import fs from 'node:fs';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const env = (() => {
  const txt = fs.readFileSync(`${APP}/.env.local`, 'utf8');
  const out = {};
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^['"]/.test(v) && v.endsWith(v[0]) && v.length > 1) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
})();

const authId = (env.VOBIZ_AUTH_ID || '').trim();
const authToken = (env.VOBIZ_AUTH_TOKEN || '').trim();
console.log('auth id:', authId, '| token length:', authToken.length);

const H = { 'X-Auth-ID': authId, 'X-Auth-Token': authToken };

function trim(v) {
  if (typeof v === 'string') {
    if (/^https?:\/\//.test(v)) return v.slice(0, 55) + '…';
    return v.length > 60 ? v.slice(0, 60) + '…' : v;
  }
  return v;
}

async function probe(label, url) {
  console.log(`\n=== ${label} ===`);
  console.log(url.replace(authId, '<auth>'));
  try {
    const r = await fetch(url, { headers: H });
    const text = await r.text();
    console.log('HTTP', r.status);
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      console.log('non-json:', text.slice(0, 300));
      return null;
    }
    const keys = Object.keys(j);
    console.log('top-level keys:', keys.join(', '));
    const list = j.objects || j.recordings || j.data || (Array.isArray(j) ? j : null);
    if (Array.isArray(list)) {
      console.log('items:', list.length);
      if (list[0]) {
        const sample = {};
        for (const [k, v] of Object.entries(list[0])) sample[k] = trim(v);
        console.log('first item shape:', JSON.stringify(sample, null, 2));
      }
    } else {
      console.log('no array found; body:', JSON.stringify(j).slice(0, 400));
    }
    return j;
  } catch (e) {
    console.log('ERR', e.message);
    return null;
  }
}

// 1. unfiltered list — does the endpoint exist and does it carry to_number / call_uuid?
await probe('list (no filter)', `https://api.vobiz.ai/api/v1/Account/${authId}/Recording/?limit=5`);

// 2. list with a time window
const now = new Date();
const from = new Date(now.getTime() - 72 * 3600 * 1000);
const fmt = (d) => `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:00`;
await probe(
  'list (72h window, dd-mm-yyyy hh:mm)',
  `https://api.vobiz.ai/api/v1/Account/${authId}/Recording/?limit=20&from=${encodeURIComponent(fmt(from))}&to=${encodeURIComponent(fmt(now))}`,
);

// 3. a different time format, in case that one is rejected
await probe(
  'list (72h window, ISO)',
  `https://api.vobiz.ai/api/v1/Account/${authId}/Recording/?limit=20&from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(now.toISOString())}`,
);
