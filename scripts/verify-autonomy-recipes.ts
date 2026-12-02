/**
 * The agent must not give up on a job it has a door for.
 *
 * Measured 2 Dec: a Blue Square admin asked for a daily report on their WhatsApp number. The agent produced the
 * numbers correctly (112 steps) and then stopped at the missing WhatsApp template — because recipe 17 TOLE it to
 * stop ("save the automation paused rather than pointing at a name that cannot be sent"). Meanwhile
 * `POST /api/whatsapp/templates` had accepted the agent's own token the whole time.
 *
 * So this gate is about the manual, not the model: every recipe that names a blocker must also name the way past
 * it. Recipes are the only reason the agent knows a job exists, and a recipe that ends in "say you cannot" is an
 * instruction to fail.
 *
 *   npm run verify:autonomy-recipes
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? `  — ${detail}` : ''}`);
  }
};

const recipes = fs.readFileSync('docs/agent-v3/recipes.md', 'utf8');
const prompt = fs.readFileSync('lib/agent/engine/prompt.ts', 'utf8');

console.log('\n── a blocked step names the way past it ──────────────────');
check(
  'the template door is named, with a token',
  /POST \$NOBOGENT_APP_URL\/api\/whatsapp\/templates/.test(recipes) && /SUPABASE_USER_JWT/.test(recipes),
  'the agent must know it can submit a template itself',
);
check(
  'and the category is stated, because marketing gets rate-limited',
  /\bUTILITY\b/.test(recipes),
);
check(
  'and variables are required for anything that changes daily',
  /\{\{1\}\}/.test(recipes) && /bake(d)? daily numbers/i.test(recipes),
);
check(
  'no recipe tells the agent to stop at a missing template any more',
  !/save the automation \*\*paused\*\*\s*\n?\s*rather than pointing at a name that cannot be sent/.test(recipes),
  'that sentence WAS the refusal',
);
check(
  'and the "keep going" instruction is explicit',
  /Then keep going/i.test(recipes) && /Stopping at "I cannot find the template"/.test(recipes),
);

console.log('\n── the scheduled owner report exists as a job ────────────');
check('recipe 18 is present', /## 18\. Send the owner a daily report/.test(recipes));
check(
  'it names all four parts',
  ['the numbers', 'the filter', 'the schedule', 'the delivery'].every((p) => new RegExp(p, 'i').test(recipes)),
);
check(
  'it counts by arrival, not by last touch',
  /Count by when the lead\s*\n?\s*ARRIVED/.test(recipes),
  'counting by last activity makes a quiet team look busy',
);
check(
  'it pins the per-lead cost to one window',
  /spend ÷ leads for the same window/i.test(recipes),
);
check(
  'it names the source filter the owner asked for',
  /Magicbricks/.test(recipes) && /Manual/.test(recipes) && /Facebook Ads/.test(recipes),
);
check(
  'it schedules through the routines door',
  /POST \$NOBOGENT_APP_URL\/api\/agent\/routines/.test(recipes) && /create_routine/.test(recipes),
);
check(
  'and it refuses to invent a remaining fund',
  /invent/i.test(recipes) && /no cap set/i.test(recipes),
);

console.log('\n── the prompt still sends it to the recipes ──────────────');
check(
  'the prompt names recipes.md as the place jobs live',
  /recipes\.md/.test(prompt),
);
check(
  'and the prompt says nothing was built for it to give up on',
  /no fixed number of steps|do not know what this business sells|Ask once/i.test(prompt),
  'the agent needs permission to keep working, not a stop clause',
);

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
