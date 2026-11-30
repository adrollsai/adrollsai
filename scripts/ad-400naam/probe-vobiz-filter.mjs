/**
 * Does the Recording list honour `from`/`to`, or ignore them?
 *
 * If it filters, the sweep can ask for a narrow window and match on the lead's phone. If it ignores
 * them, the sweep must page with limit/offset instead — and either way we need to know before
 * writing the sweep.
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
const authId = env.VOBIZ_AUTH_ID.trim();
const H = { 'X-Auth-ID': authId, 'X-Auth-Token': env.VOBIZ_AUTH_TOKEN.trim() };
const BASE = `https://api.vobiz.ai/api/v1/Account/${authId}/Recording/`;

async function get(qs, label) {
  const r = await fetch(`${BASE}?${qs}`, { headers: H });
  const j = await r.json().catch(() => ({}));
  const objs = j.objects || [];
  const times = objs.map((o) => String(o.add_time).slice(0, 10));
  console.log(
    `${label.padEnd(38)} HTTP ${r.status}  items=${String(objs.length).padEnd(3)}  dates=${[...new Set(times)].slice(0, 4).join(', ') || '-'}`,
  );
  return objs.length;
}

await get('limit=5', 'limit=5 (no filter)');
// a window that ended long ago — if it filters, this should return nothing recent
await get('limit=20&from=01-01-2026%2000:00:00&to=02-01-2026%2000:00:00', 'ancient window (01-02 Jan 2026)');
// a window covering today
const today = new Date();
const dd = String(today.getDate()).padStart(2, '0');
const mm = String(today.getMonth() + 1).padStart(2, '0');
const yyyy = today.getFullYear();
const yesterday = new Date(today.getTime() - 86400000);
await get(
  `limit=20&from=${String(yesterday.getDate()).padStart(2, '0')}-${mm}-${yyyy}%2000:00:00&to=${dd}-${mm}-${yyyy}%2023:59:59`,
  'today window',
);
await get('limit=100&offset=0', 'limit=100 offset=0 (paging)');
await get('limit=100&offset=100', 'limit=100 offset=100 (paging)');
