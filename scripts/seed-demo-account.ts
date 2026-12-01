/**
 * Create the demo account: a business that does not exist, with a catalogue, leads and history.
 *
 * The point of a demo account is that nothing in it is real — no client's leads, no client's money, no
 * client's phone number — while everything the agent reads still behaves like a real account: properties
 * with photographs and facts, leads at different stages, activity history, and enough credits to make a
 * creative if the room asks.
 *
 * Everything here is idempotent: run it twice and it updates rather than duplicating. It prints the
 * credentials at the end.
 *
 *   npx esbuild scripts/seed-demo-account.ts --bundle --platform=node --format=esm \
 *     --packages=external --alias:@=./ --outfile=.tmp-seed-demo.mjs && node --env-file=.env.local .tmp-seed-demo.mjs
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

const EMAIL = arg('email', 'demo@nobogent.com');
const PASSWORD = arg('password', 'DemoNobogent#2026');
const BUSINESS = arg('business', 'Skyline Realty Demo');

const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

// ── 1. the login
const { data: list } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
let user = list.users.find((u) => String(u.email).toLowerCase() === EMAIL.toLowerCase());
if (!user) {
  const { data, error } = await admin.auth.admin.createUser({
    email: EMAIL,
    password: PASSWORD,
    email_confirm: true,
    user_metadata: { business_name: BUSINESS, demo: true },
  });
  if (error) throw new Error(`could not create the demo user: ${error.message}`);
  user = data.user;
  console.log(`created the login ${EMAIL}`);
} else {
  // Keep the password known: a demo account whose password nobody remembers is not a demo account.
  await admin.auth.admin.updateUserById(user.id, { password: PASSWORD, email_confirm: true });
  console.log(`login ${EMAIL} already existed — password reset to the documented one`);
}
const userId = user!.id;
console.log(`user id: ${userId}`);

// ── 2. the business
const profile = {
  id: userId,
  email: EMAIL,
  business_name: BUSINESS,
  role: 'admin',
  industry: 'Real Estate',
  brand_color: '#0f766e',
  mission_statement:
    'Skyline Realty is a demo business. It sells mid-market apartments, floors and plots around Mohali and ' +
    'Zirakpur in Punjab. Everything in this account is fictional and exists to demonstrate the agent.',
  address: 'SCO 45, Phase 5, Mohali, Punjab 160059',
  business_info: {
    demo: true,
    bot_name: 'Nobo',
    about:
      'Fictional real-estate developer selling 3 BHK apartments, independent floors and residential plots in ' +
      'Mohali, Zirakpur and Derabassi. RERA registered. Price range ₹45 lakh to ₹2.4 crore.',
    target_audience: 'First-time home buyers and NRI investors in Punjab, Haryana and Delhi NCR',
    usp: ['RERA approved', 'Possession in 18 months', 'Bank loan assistance', 'Clear title'],
    offerings: 'Apartments, independent floors, plots, farmhouse plots',
    tone: 'Warm, plain-spoken, no hype',
  },
  onboarding_completed: true,
  credits: 20000,
  calling_credits: 2000,
  ad_credits: 0,
};

const { error: profileErr } = await admin.from('profiles').upsert(profile, { onConflict: 'id' });
if (profileErr) throw new Error(`could not save the profile: ${profileErr.message}`);
console.log('profile saved with 20,000 credits and 2,000 calling credits');

// ── 3. the catalogue: real facts, generated photographs
const PHOTOS = [
  'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/image/a-modern-mid-rise-residential-towe/4x5-demo-tower.png',
  'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/image/a-bright-airy-living-room-in-a-new-a/4x5-demo-living.png',
  'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/image/an-indian-family-mid-rise-apartment-/4x5-demo-family.png',
];

const properties = [
  {
    title: 'Skyline Heights, Zirakpur',
    price: '₹82 L',
    address: 'Peer Muchalla, Zirakpur, Punjab',
    description:
      '3 BHK apartments of 1,650 sq ft with two balconies, a club house and a covered car park. Possession ' +
      'December 2027. RERA registered.',
    property_type: 'Apartment',
    status: 'Active',
    configurations: JSON.stringify({
      type: 'Apartment',
      tags: ['3 BHK', 'RERA approved', 'club house'],
      bhk: '3 BHK',
      area: '1,650 sq ft',
      possession: 'December 2027',
    }),
  },
  {
    title: 'Skyline Greens, Mohali',
    price: '₹1.24 Cr',
    address: 'Sector 88, Mohali, Punjab',
    description:
      'Independent floors of 2,100 sq ft on a 200 sq yard plot, three sides open, with a private terrace. ' +
      'Possession June 2027.',
    property_type: 'Floor',
    status: 'Active',
    configurations: JSON.stringify({
      type: 'Floor',
      tags: ['independent floor', 'corner unit'],
      bhk: '4 BHK',
      area: '2,100 sq ft',
      possession: 'June 2027',
    }),
  },
  {
    title: 'Skyline Plots, Derabassi',
    price: '₹48 L',
    address: 'Bhankharpur Road, Derabassi, Punjab',
    description:
      'Residential plots from 150 to 300 sq yards in a gated colony with paved roads, street lights and ' +
      'drainage. Registry ready.',
    property_type: 'Plot',
    status: 'Active',
    configurations: JSON.stringify({
      type: 'Plot',
      tags: ['freehold', 'registry ready'],
      area: '150–300 sq yards',
      possession: 'Immediate',
    }),
  },
  {
    title: 'Skyline Farms, Kharar',
    price: '₹2.4 Cr',
    address: 'Kharar–Morinda Road, Punjab',
    description:
      'One-acre farmhouse plots with water and electricity connections, 40 feet roads and boundary walls. ' +
      'Ten units remaining.',
    property_type: 'Farmhouse',
    status: 'Active',
    configurations: JSON.stringify({
      type: 'Farmhouse',
      tags: ['1 acre', 'gated'],
      area: '1 acre',
      possession: 'Immediate',
    }),
  },
  {
    title: 'Skyline Enclave, Panchkula',
    price: '₹1.05 Cr',
    address: 'Pinjore Road, Panchkula, Haryana',
    description:
      '3 BHK apartments of 1,780 sq ft with a rooftop lounge, gym and covered parking. Only six units left.',
    property_type: 'Apartment',
    status: 'Active',
    configurations: JSON.stringify({
      type: 'Apartment',
      tags: ['3 BHK', 'last 6 units'],
      bhk: '3 BHK',
      area: '1,780 sq ft',
      possession: 'March 2028',
    }),
  },
  {
    title: 'Skyline Business Suites, Mohali',
    price: '₹65 L',
    address: 'Sector 82, Mohali, Punjab',
    description: 'Compact office suites of 850 sq ft for rent and sale, fully fitted, on the airport road.',
    property_type: 'Commercial',
    status: 'Active',
    configurations: JSON.stringify({
      type: 'Commercial',
      tags: ['office', 'fitted'],
      area: '850 sq ft',
      possession: 'Immediate',
    }),
  },
];

const { data: existingProps } = await admin.from('properties').select('id, title').eq('user_id', userId);
const propIds: Record<string, string> = {};
for (const [index, p] of properties.entries()) {
  const photo = PHOTOS[index % PHOTOS.length];
  const row = {
    user_id: userId,
    title: p.title,
    price: p.price,
    address: p.address,
    description: p.description,
    property_type: p.property_type,
    status: p.status,
    configurations: p.configurations,
    image_url: photo,
    images: [photo],
    show_on_landing_page: true,
  };
  const found = (existingProps ?? []).find((e: any) => e.title === p.title);
  if (found) {
    /**
     * The facts are re-asserted; the PHOTOGRAPHS are not.
     *
     * `fill-demo-images` generates real pictures afterwards, and re-running this seed must not put the
     * placeholder URLs back over them — which it did on the first pass, leaving three broken image links.
     */
    const { image_url: _ignoredUrl, images: _ignoredImages, ...factsOnly } = row as any;
    await admin.from('properties').update(factsOnly).eq('id', (found as any).id);
    propIds[p.title] = String((found as any).id);
  } else {
    const { data } = await admin.from('properties').insert(row).select('id').single();
    propIds[p.title] = String((data as any)?.id);
  }
}
console.log(`catalogue: ${Object.keys(propIds).length} properties, 5 with real facts and photographs`);

// ── 4. leads, at different stages, with plausible activity
const PEOPLE = [
  ['Amit Sharma', '919812340011', 'New', 'Facebook Ads', 0, '₹82 L'],
  ['Priya Nair', '919812340012', 'Contacted', 'Landing Page - skyline-heights', 3, '₹82 L'],
  ['Rohit Verma', '919812340013', 'Site Visit', 'Housing.com', 12, '₹1.24 Cr'],
  ['Kavita Rao', '919812340014', 'Negotiation', 'Facebook Ads', 26, '₹1.05 Cr'],
  ['Sunil Kumar', '919812340015', 'Booked', 'Referral', 34, '₹48 L'],
  ['Neha Gupta', '919812340016', 'New', 'WhatsApp', 1, '₹2.4 Cr'],
  ['Vikram Singh', '919812340017', 'Contacted', 'Housing.com', 8, '₹65 L'],
  ['Farah Khan', '919812340018', 'Lost', 'Facebook Ads', 47, '₹82 L'],
  ['Deepak Joshi', '919812340019', 'Site Visit', 'Landing Page - skyline-greens', 19, '₹1.24 Cr'],
  ['Anita Desai', '919812340020', 'Negotiation', 'Referral', 29, '₹1.05 Cr'],
  ['Manoj Pillai', '919812340021', 'New', 'Facebook Ads', 0, '₹48 L'],
  ['Ritu Bansal', '919812340022', 'Contacted', 'WhatsApp', 5, '₹65 L'],
];

const { data: existingLeads } = await admin.from('leads').select('id, phone').eq('user_id', userId);
const leadIds: string[] = [];
for (const [name, phone, stage, source, daysAgo, budget] of PEOPLE) {
  const row = {
    user_id: userId,
    name: String(name),
    phone: String(phone),
    email: `${String(name).toLowerCase().replace(/\s+/g, '.')}@example.com`,
    source: String(source),
    pipeline_stage: String(stage),
    status: stage === 'Lost' ? 'Lost' : 'active',
    budget: String(budget),
    property_id: propIds['Skyline Heights, Zirakpur'] ?? null,
    notes: 'Demo lead — fictional.',
    created_at: new Date(Date.now() - Number(daysAgo) * 24 * 3600_000).toISOString(),
  };
  const found = (existingLeads ?? []).find((l: any) => l.phone === String(phone));
  if (found) {
    await admin.from('leads').update(row).eq('id', (found as any).id);
    leadIds.push(String((found as any).id));
  } else {
    const { data, error } = await admin.from('leads').insert(row).select('id').single();
    if (error) {
      console.error(`lead ${name}: ${error.message}`);
      continue;
    }
    leadIds.push(String((data as any)?.id));
  }
}
console.log(`leads: ${leadIds.length}`);

const stages: Array<[string, string]> = [
  ['CREATED', 'Lead added to the CRM.'],
  ['REMARK', 'Called — asked for the brochure on WhatsApp.'],
  ['REMARK', 'Site visit booked for Saturday 11am.'],
];
for (const [i, leadId] of leadIds.entries()) {
  const { data: history } = await admin.from('lead_history').select('id').eq('lead_id', leadId).limit(1);
  if ((history ?? []).length) continue;
  for (const [offset, [type, text]] of stages.entries()) {
    await admin.from('lead_history').insert({
      lead_id: leadId,
      user_id: userId,
      action_type: type,
      description: text,
      created_at: new Date(Date.now() - (i + offset) * 3600_000).toISOString(),
    });
  }
}
console.log('lead history written');

// ── 5. a small team, so "how is my team doing" has more than one answer
const TEAM: Array<[string, string, string]> = [
  ['Ravi Menon', 'demo.ravi@nobogent.com', 'agent'],
  ['Simran Kaur', 'demo.simran@nobogent.com', 'agent'],
];
const teamIds: string[] = [];
for (const [name, email] of TEAM) {
  const { data: found } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  let member = found.users.find((u) => String(u.email).toLowerCase() === email.toLowerCase());
  if (!member) {
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password: `${PASSWORD}-agent`,
      email_confirm: true,
      user_metadata: { business_name: name, demo: true },
    });
    if (error) {
      console.error(`could not create ${email}: ${error.message}`);
      continue;
    }
    member = data.user!;
  }
  await admin.from('profiles').upsert(
    {
      id: member.id,
      email,
      business_name: name,
      role: 'agent',
      parent_id: userId,
      onboarding_completed: true,
      credits: 0,
    },
    { onConflict: 'id' },
  );
  teamIds.push(member.id);
}
console.log(`team: ${teamIds.length} members under the demo owner`);

// Spread the leads across owner + team, so somebody is busy, somebody is quiet, and one pile is unowned.
const assignees = [userId, ...teamIds, ...teamIds, null];
for (const [i, leadId] of leadIds.entries()) {
  await admin.from('leads').update({ assigned_to: assignees[i % assignees.length] }).eq('id', leadId);
}
console.log('leads assigned across the team (and a couple left unassigned, deliberately)');

console.log('\n──────────────────────────────────────────────');
console.log(' DEMO ACCOUNT');
console.log(`   email    ${EMAIL}`);
console.log(`   password ${PASSWORD}`);
console.log(`   business ${BUSINESS}`);
console.log(`   user id  ${userId}`);
console.log(`   credits  20,000 AI + 2,000 calling`);
console.log('──────────────────────────────────────────────\n');
