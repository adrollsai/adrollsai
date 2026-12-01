/**
 * Fill the whole demo portal with believable dummy data.
 *
 * The demo account is only useful if every tab has something in it: a catalogue of Indian projects, a CRM
 * with enough leads to rank, an Assets tab with creatives and videos, a WhatsApp inbox with conversations,
 * broadcasts with real delivery counts, and the call history that makes "who is sitting on leads" true.
 *
 * Everything is scoped to ONE user id (the demo account) and is rebuilt from scratch each run, so this is
 * safe to re-run and cannot touch a customer's data.
 *
 *   npx esbuild scripts/seed-demo-portal.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-seed-portal.mjs && node --env-file=.env.local .tmp-seed-portal.mjs
 */
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';

function env(name: string): string {
  const raw = fs.readFileSync('.env.local', 'utf8');
  const m = raw.match(new RegExp('^' + name + '=(.*)$', 'm'));
  if (!m) throw new Error(`missing ${name}`);
  return m[1].trim().replace(/^["']|["']$/g, '');
}
const arg = (name: string, fallback = '') => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const USER = arg('account', 'c8881a74-5a40-473f-b7e5-c0b286e587e2');
const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

const now = Date.now();
const daysAgo = (d: number, h = 10) => new Date(now - d * 24 * 3600_000 + h * 3600_000).toISOString();
const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString();
const pick = <T,>(list: T[], i: number) => list[i % list.length];

// ── clear the demo account's own rows, in dependency order
for (const table of [
  'whatsapp_messages',
  'whatsapp_broadcast_recipients',
  'whatsapp_broadcasts',
  'call_logs',
  'lead_history',
  'leads',
  'assets',
  'properties',
]) {
  if (table === 'whatsapp_messages') {
    const { data: chats } = await admin.from('whatsapp_chats').select('id').eq('user_id', USER);
    const ids = (chats ?? []).map((c: any) => c.id);
    if (ids.length) await admin.from('whatsapp_messages').delete().in('chat_id', ids);
    await admin.from('whatsapp_chats').delete().eq('user_id', USER);
    continue;
  }
  const { error } = await admin.from(table).delete().eq('user_id', USER);
  if (error) console.error(`clear ${table}: ${error.message}`);
}
console.log('cleared the demo account');

// ── 1. catalogue: high-rise, plots, villas
const PHOTOS = [
  'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/image/photoreal-exterior-of-a-modern-eight-sto/16x9-45cd7b27.png',
  'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/image/photoreal-gated-residential-plotted-colo/16x9-3ffdd5b1.png',
];

const PROPERTIES = [
  {
    title: 'Skyline Heights — High-Rise, Zirakpur',
    price: '₹82 L',
    address: 'Peer Muchalla, Zirakpur, Punjab',
    property_type: 'Apartment',
    description:
      'Two towers of 3 BHK apartments (1,650 sq ft) with a clubhouse, rooftop lounge, covered parking and a ' +
      'kids play area. Possession December 2027. RERA registered. 24 of 168 units left.',
    configurations: { type: 'High-Rise', tags: ['3 BHK', 'RERA approved', 'tower'], bhk: '3 BHK', area: '1,650 sq ft', possession: 'Dec 2027' },
  },
  {
    title: 'Skyline Grand — High-Rise, Sector 88 Mohali',
    price: '₹1.65 Cr',
    address: 'Sector 88, Mohali, Punjab',
    description:
      'Four towers, 3 and 4 BHK sky apartments with double-height decks, a 20,000 sq ft clubhouse and an ' +
      'Olympic-length pool. Possession March 2028.',
    configurations: { type: 'High-Rise', tags: ['4 BHK', 'sky deck', 'clubhouse'], bhk: '4 BHK', area: '2,450 sq ft', possession: 'Mar 2028' },
  },
  {
    title: 'Skyline Enclave — High-Rise, Panchkula',
    price: '₹1.05 Cr',
    address: 'Pinjore Road, Panchkula, Haryana',
    description:
      '3 BHK apartments of 1,780 sq ft on a gated campus with a gym, banquet hall and covered parking. ' +
      'Only six units remain.',
    configurations: { type: 'High-Rise', tags: ['3 BHK', 'last 6 units'], bhk: '3 BHK', area: '1,780 sq ft', possession: 'Mar 2028' },
  },
  {
    title: 'Skyline Greens — Plots, Derabassi',
    price: '₹48 L',
    address: 'Bhankharpur Road, Derabassi, Punjab',
    property_type: 'Plot',
    description:
      'Freehold residential plots from 150 to 300 sq yards in a gated colony with paved roads, street lights, ' +
      'drainage and a park. Registry ready.',
    configurations: { type: 'Plot', tags: ['freehold', 'registry ready'], area: '150–300 sq yards', possession: 'Immediate' },
  },
  {
    title: 'Skyline City — Plots, Zirakpur',
    price: '₹62 L',
    address: 'Ramgarh Bhudda, Zirakpur, Punjab',
    property_type: 'Plot',
    description:
      '200 and 250 sq yard plots on a 40 feet road, walkable to the airport road, with electricity and water ' +
      'lines already laid. Twelve plots released in this phase.',
    configurations: { type: 'Plot', tags: ['200 sq yd', 'corner available'], area: '200–250 sq yards', possession: 'Immediate' },
  },
  {
    title: 'Skyline Farms — Farm Plots, Kharar',
    price: '₹2.4 Cr',
    address: 'Kharar–Morinda Road, Punjab',
    property_type: 'Farmhouse',
    description:
      'One-acre farmhouse plots with water and electricity connections, 40 feet roads, boundary walls and ' +
      'shared landscaping. Ten units remaining.',
    configurations: { type: 'Farm Plot', tags: ['1 acre', 'gated'], area: '1 acre', possession: 'Immediate' },
  },
  {
    title: 'Skyline Villas — Villas, Mohali',
    price: '₹3.1 Cr',
    address: 'Sector 82, Mohali, Punjab',
    property_type: 'Villa',
    description:
      'Forty G+2 villas of 3,200 sq ft on 250 sq yard plots, each with a private lawn, two car parks and a ' +
      'terrace garden. Possession June 2028.',
    configurations: { type: 'Villa', tags: ['4 BHK', 'private lawn', 'gated'], bhk: '4 BHK', area: '3,200 sq ft', possession: 'Jun 2028' },
  },
  {
    title: 'Skyline Farm Villas — Villas, Kharar',
    price: '₹2.75 Cr',
    address: 'Kharar–Morinda Road, Punjab',
    property_type: 'Villa',
    description:
      'Farmhouse villas of 2,800 sq ft on half-acre plots with a sit-out deck, a plunge pool and a boundary ' +
      'wall. Eight villas, four sold.',
    configurations: { type: 'Villa', tags: ['farmhouse villa', 'pool'], bhk: '3 BHK', area: '2,800 sq ft', possession: 'Ready to move' },
  },
  {
    title: 'Skyline Boulevard — Villas, Panchkula',
    price: '₹3.6 Cr',
    address: 'Morni Road, Panchkula, Haryana',
    property_type: 'Villa',
    description:
      'Twenty-four signature villas of 3,600 sq ft facing the Shivaliks, with a clubhouse, jogging loop and ' +
      'concierge. Twelve remain.',
    configurations: { type: 'Villa', tags: ['4 BHK', 'hill view'], bhk: '4 BHK', area: '3,600 sq ft', possession: 'Dec 2028' },
  },
];

const propertyIds: string[] = [];
for (const [i, p] of PROPERTIES.entries()) {
  const photo = pick(PHOTOS, i);
  const { data, error } = await admin
    .from('properties')
    .insert({
      user_id: USER,
      title: p.title,
      price: p.price,
      address: p.address,
      description: p.description,
      property_type: p.property_type ?? 'Apartment',
      status: 'Active',
      configurations: JSON.stringify(p.configurations),
      image_url: photo,
      images: [photo],
      show_on_landing_page: true,
      created_at: daysAgo(70 - i * 6),
    })
    .select('id')
    .single();
  if (error) {
    console.error(`property ${p.title}: ${error.message}`);
    continue;
  }
  propertyIds.push(String((data as any).id));
}
console.log(`catalogue: ${propertyIds.length} projects (high-rise, plots, villas)`);

// ── 2. a CRM with enough leads to rank
const FIRST = ['Amit', 'Priya', 'Rohit', 'Kavita', 'Sunil', 'Neha', 'Vikram', 'Farah', 'Deepak', 'Anita', 'Manoj', 'Ritu', 'Harpreet', 'Gurpreet', 'Sandeep', 'Meena', 'Arjun', 'Pooja', 'Naveen', 'Shalini', 'Tarun', 'Isha', 'Rajeev', 'Simran', 'Yash', 'Divya', 'Karan', 'Anjali', 'Vishal', 'Sneha'];
const LAST = ['Sharma', 'Nair', 'Verma', 'Rao', 'Kumar', 'Gupta', 'Singh', 'Khan', 'Joshi', 'Desai', 'Pillai', 'Bansal', 'Gill', 'Sidhu', 'Yadav', 'Mehta', 'Chopra', 'Malhotra', 'Sethi', 'Arora'];
const STAGES = ['New', 'Contacted', 'Contacted', 'Site Visit', 'Negotiation', 'Booked', 'Lost'];
const SOURCES = ['Facebook Ads', 'Landing Page - skyline-heights', 'Landing Page - skyline-villas', 'Housing.com', '99acres', 'WhatsApp', 'Referral', 'Walk-in'];
const BUDGETS = ['₹48 L', '₹62 L', '₹82 L', '₹1.05 Cr', '₹1.65 Cr', '₹2.4 Cr', '₹2.75 Cr', '₹3.1 Cr', '₹3.6 Cr'];

const { data: team } = await admin.from('profiles').select('id').or(`id.eq.${USER},parent_id.eq.${USER}`);
const teamIds = (team ?? []).map((t: any) => String(t.id));
const assignees = [...teamIds, ...teamIds, ...teamIds, null];

const leadRows: any[] = [];
const LEAD_COUNT = 68;
for (let i = 0; i < LEAD_COUNT; i++) {
  const name = `${pick(FIRST, i)} ${pick(LAST, i * 7)}`;
  const age = Math.floor((i * 97) % 90);
  const stage = pick(STAGES, i * 3);
  leadRows.push({
    user_id: USER,
    name,
    phone: `9198123${String(40000 + i).slice(-5)}`,
    email: `${name.toLowerCase().replace(/\s+/g, '.')}${i}@example.com`,
    source: pick(SOURCES, i * 5),
    pipeline_stage: stage,
    status: stage === 'Lost' ? 'Lost' : 'active',
    budget: pick(BUDGETS, i * 3),
    property_id: pick(propertyIds, i * 2),
    assigned_to: assignees[i % assignees.length],
    notes: 'Demo lead — fictional.',
    created_at: daysAgo(age),
    next_followup: stage === 'Lost' ? null : daysAgo(-2 - (i % 5)),
    last_activity_at: daysAgo(Math.floor(age / 2)),
  });
}
const { data: insertedLeads, error: leadErr } = await admin.from('leads').insert(leadRows).select('id, name, phone, created_at');
if (leadErr) console.error(`leads: ${leadErr.message}`);
const leads = (insertedLeads ?? []) as any[];
console.log(`leads: ${leads.length}`);

const history: any[] = [];
const remarks = [
  ['CREATED', 'Lead captured from the website form.'],
  ['REMARK', 'Called twice, no answer. Sent the brochure on WhatsApp.'],
  ['REMARK', 'Interested in a site visit this weekend.'],
  ['REMARK', 'Site visit done. Wants a corner unit and the payment plan.'],
  ['REMARK', 'Asked for a 5% discount; escalated to the sales head.'],
  ['REMARK', 'Booking amount received, documents pending.'],
];
for (const [i, lead] of leads.entries()) {
  const entries = 1 + (i % 3);
  for (let k = 0; k < entries; k++) {
    const [type, text] = pick(remarks, i + k);
    history.push({
      lead_id: lead.id,
      user_id: USER,
      action_type: type,
      description: text,
      created_at: daysAgo(Math.max(0, 40 - i - k * 3)),
    });
  }
}
for (let i = 0; i < history.length; i += 200) {
  const { error } = await admin.from('lead_history').insert(history.slice(i, i + 200));
  if (error) console.error(`lead_history: ${error.message}`);
}
console.log(`lead history: ${history.length} entries`);

// ── 3. Assets: creatives from across the platform, re-homed on the demo account
const { data: sourceAssets } = await admin
  .from('assets')
  .select('url, type, caption, created_at')
  .in('type', ['image', 'video'])
  .in('status', ['Ready', 'ready', 'Draft'])
  .not('url', 'is', null)
  .order('created_at', { ascending: false })
  .limit(400);

const seen = new Set<string>();
const imagePool = ((sourceAssets ?? []) as any[]).filter((a) => a.type === 'image' && !a.url.includes('processing') && !seen.has(a.url) && seen.add(a.url));
const videoPool = ((sourceAssets ?? []) as any[]).filter((a) => a.type === 'video' && a.url && /\.(mp4|webm|mov)/i.test(a.url)).filter((a) => !seen.has(a.url) && seen.add(a.url));

const CAPTIONS = [
  '🎯 Ready to Grow Your Wealth in Tricity',
  'Look at Zirakpur from a drone. Now imagine living here.',
  'Why do smart investors choose Zirakpur?',
  'Skyline Heights — 3 BHK at ₹82 L, RERA approved',
  'Skyline Villas — private lawn, two car parks, ₹3.1 Cr',
  'Plots in Derabassi — registry ready, ₹48 L',
  'Book a site visit this weekend',
  'Limited units left in Skyline Grand, Sector 88',
  'Farm plots at Kharar — one acre, gated, ₹2.4 Cr',
  'Your dream home in Mohali is closer than you think',
];

const assetRows: any[] = [];
const IMAGE_COUNT = Math.min(18, imagePool.length);
for (let i = 0; i < IMAGE_COUNT; i++) {
  const src = imagePool[i];
  assetRows.push({
    user_id: USER,
    url: src.url,
    type: 'image',
    status: i % 5 === 0 ? 'Draft' : i % 7 === 0 ? 'pending_approval' : 'Ready',
    caption: pick(CAPTIONS, i),
    property_id: pick(propertyIds, i),
    created_at: daysAgo(45 - i * 2),
    metadata: { source: 'demo seed', origin: 'mixed across accounts' },
  });
}
const VIDEO_COUNT = Math.min(6, videoPool.length);
for (let i = 0; i < VIDEO_COUNT; i++) {
  const src = videoPool[i];
  assetRows.push({
    user_id: USER,
    url: src.url,
    type: 'video',
    status: i < 4 ? 'Ready' : 'Draft',
    caption: pick(['15-second reel — Skyline Heights', 'Diwali greeting reel', 'Site visit walkthrough', 'Skyline Villas teaser', 'Plot launch reel', 'Brand film'], i),
    property_id: pick(propertyIds, i + 3),
    created_at: daysAgo(30 - i * 3),
    metadata: { source: 'demo seed', origin: 'mixed across accounts' },
  });
}
for (let i = 0; i < assetRows.length; i += 50) {
  const { error } = await admin.from('assets').insert(assetRows.slice(i, i + 50));
  if (error) console.error(`assets: ${error.message}`);
}
console.log(`assets: ${assetRows.length} (${IMAGE_COUNT} images, ${VIDEO_COUNT} videos)`);

// ── 4. WhatsApp inbox
const CHATS = [
  ['Amit Sharma', 'Is the ₹82 L price negotiable for the Zirakpur flat?'],
  ['Priya Nair', 'Please share the floor plan for the 3 BHK.'],
  ['Rohit Verma', 'We are coming on Saturday at 11 for the site visit.'],
  ['Kavita Rao', 'What is the booking amount?'],
  ['Harpreet Gill', 'Do you have a corner plot in Derabassi?'],
  ['Meena Yadav', 'Loan approval will take a week, is that okay?'],
  ['Tarun Sethi', 'Can you send the payment plan PDF?'],
  ['Divya Arora', 'Thanks, we will discuss and revert.'],
];
const chatIds: string[] = [];
for (const [i, [name, opening]] of CHATS.entries()) {
  const lead = leads[i * 3] ?? leads[0];
  const { data: chat } = await admin
    .from('whatsapp_chats')
    .insert({
      user_id: USER,
      recipient_phone: lead?.phone ?? `9198123400${10 + i}`,
      recipient_name: name,
      lead_id: lead?.id ?? null,
      last_message_text: opening,
      unread_count: i % 3 === 0 ? 1 + (i % 2) : 0,
      flow_answers: {},
      flow_completed: false,
      created_at: daysAgo(12 - i),
      updated_at: hoursAgo(i * 5 + 1),
    })
    .select('id')
    .single();
  if (!chat) continue;
  chatIds.push(String((chat as any).id));
  const thread: Array<[string, string, number]> = [
    ['outbound', `Namaste ${String(name).split(' ')[0]} ji! Skyline Realty se. Skyline Heights mein 3 BHK ab ₹82 L se shuru, RERA approved. Site visit book karein?`, 12 - i],
    ['inbound', opening, 11 - i],
    ['outbound', 'Bilkul. Main aapko brochure aur floor plan bhej raha hoon. Kis din visit karna chahoge?', 11 - i],
  ];
  if (i % 2 === 0) thread.push(['inbound', 'Saturday morning works. Please confirm the address.', 10 - i]);
  for (const [direction, text, age] of thread) {
    await admin.from('whatsapp_messages').insert({
      chat_id: (chat as any).id,
      direction,
      message_text: text,
      created_at: daysAgo(age),
      delivery_status: direction === 'outbound' ? 'delivered' : null,
    });
  }
}
console.log(`whatsapp: ${chatIds.length} conversations`);

// ── 5. Broadcasts with believable delivery counts
const BROADCASTS: Array<[string, string, string, number, number, number, number, number]> = [
  // title, template, status, daysAgo, total, sent, failed, blocked
  ['Diwali offer — Skyline Heights', 'invite_1st_dec', 'partial', 3, 62, 41, 28, 0],
  ['Weekend site visit invite', 'low_site_visits', 'sent', 10, 48, 46, 2, 0],
  ['New launch — Skyline Villas', 'invite_1st_dec', 'draft', 0, 55, 0, 0, 0],
];
for (const [title, template, status, age, total, sent, failed, blocked] of BROADCASTS) {
  const { data: bc } = await admin
    .from('whatsapp_broadcasts')
    .insert({
      user_id: USER,
      title,
      template_name: template,
      status,
      total_recipients: total,
      sent_count: sent,
      failed_count: failed,
      blocked_count: blocked,
      pending_count: status === 'draft' ? total : Math.max(0, total - sent - failed - blocked),
      created_at: daysAgo(age || 0.2),
      sent_at: status === 'draft' ? null : daysAgo(age),
      last_progress_at: daysAgo(age || 0.2),
      ...(status === 'partial'
        ? {
            pause_reason:
              `${sent} of ${total} delivered; ${failed} were refused by Meta — 19 × marketing frequency cap, ` +
              `9 × unreachable. The biggest cause is the marketing frequency cap: Meta declines marketing ` +
              `templates to people who have had a lot of them recently. Nothing is wrong with these numbers ` +
              `and nobody needs contacting — send to them again in a few days.`,
          }
        : {}),
    })
    .select('id')
    .single();
  if (!bc || status === 'draft') continue;
  const recipients: any[] = [];
  for (let i = 0; i < total; i++) {
    const lead = leads[(i * 3) % leads.length];
    const outcome = i < sent ? 'sent' : i < sent + failed ? 'failed' : 'blocked';
    recipients.push({
      broadcast_id: (bc as any).id,
      user_id: USER,
      lead_id: lead?.id ?? null,
      phone_number: lead?.phone ?? `9198123400${i}`,
      status: outcome,
      sent_at: outcome === 'sent' ? daysAgo(age) : null,
      error_message:
        outcome === 'failed'
          ? i % 3 === 0
            ? 'Error 131049: Meta Marketing Frequency Cap Reached'
            : 'Error 131026: Message undeliverable'
          : null,
      error_code: outcome === 'failed' ? (i % 3 === 0 ? '131049' : '131026') : null,
      attempts: outcome === 'sent' ? 1 : 2,
      created_at: daysAgo(age),
      updated_at: daysAgo(age),
    });
  }
  for (let i = 0; i < recipients.length; i += 200) {
    const { error } = await admin.from('whatsapp_broadcast_recipients').insert(recipients.slice(i, i + 200));
    if (error) console.error(`broadcast recipients: ${error.message}`);
  }
}
console.log(`broadcasts: ${BROADCASTS.length} with recipients`);

// ── 6. call history, so "who is sitting on leads" is a fact rather than an opinion
const callRows: any[] = [];
const statuses = ['completed', 'no_answer', 'no_answer', 'busy', 'failed', 'completed'];
for (let i = 0; i < 40; i++) {
  const lead = leads[(i * 5) % leads.length];
  const status = pick(statuses, i);
  const duration = status === 'completed' ? 35 + (i * 17) % 240 : 0;
  callRows.push({
    user_id: USER,
    lead_id: lead?.id ?? null,
    phone_number: lead?.phone ?? null,
    call_type: i % 6 === 0 ? 'manual' : 'ai',
    duration,
    status,
    notes: status === 'completed' ? 'Discussed pricing and site visit.' : null,
    started_at: daysAgo((i * 3) % 30, 9 + (i % 9)),
    created_at: daysAgo((i * 3) % 30, 9 + (i % 9)),
  });
}
/**
 * `call_logs.phone_number` is NOT NULL, and one row without a number rejected the whole batch of a hundred —
 * which is why the first run reported forty calls and wrote none. Rows are filtered, and a failed chunk falls
 * back to one-by-one so one bad row cannot cost the other ninety-nine.
 */
const callable = callRows.filter((c) => String(c.phone_number || '').trim().length > 0);
let callsWritten = 0;
for (let i = 0; i < callable.length; i += 50) {
  const chunk = callable.slice(i, i + 50);
  const { error } = await admin.from('call_logs').insert(chunk);
  if (!error) {
    callsWritten += chunk.length;
    continue;
  }
  for (const row of chunk) {
    const { error: oneErr } = await admin.from('call_logs').insert(row);
    if (!oneErr) callsWritten++;
    else console.error(`call_log for ${row.phone_number}: ${oneErr.message}`);
  }
}
callRows.length = 0;
callRows.push(...callable);
for (const [i, call] of callRows.entries()) {
  if (i % 2) continue;
  await admin
    .from('leads')
    .update({ last_call_at: call.started_at, last_call_status: call.status })
    .eq('id', call.lead_id)
    .eq('user_id', USER);
}
console.log(`calls: ${callsWritten} written`);for (const [i, call] of callRows.entries()) {
  if (i % 2) continue;
  await admin
    .from('leads')
    .update({ last_call_at: call.started_at, last_call_status: call.status })
    .eq('id', call.lead_id)
    .eq('user_id', USER);
}
console.log(`calls: ${callRows.length}`);

const counts = {
  properties: propertyIds.length,
  leads: leads.length,
  assets: assetRows.length,
  chats: chatIds.length,
  calls: callRows.length,
};
console.log('\ndemo portal filled:', JSON.stringify(counts));
