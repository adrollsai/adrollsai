/**
 * Registration forms must be safe to publish and must produce leads the audience tools can see.
 *
 * The whole point of the feature is that a webinar registration becomes a LEAD tagged with the form,
 * because `source` and `csv_audience` are what the broadcast composer and the automations already
 * filter on. So the properties proven here are the ones that make that true:
 *
 *   1. a published form always collects a name and a contact, because WhatsApp reminders and calling
 *      need one and every registration has to end up as a lead;
 *   2. every field type validates its own answer, including the ones a real form needs (choice lists,
 *      consent, dates) — a phone field that accepted "abc" would poison the phone-based dedupe;
 *   3. the slug is unique per account, so two webinars cannot share one public link;
 *   4. a registration writes source "Form: <title>" and csv_audience <slug> — the two values the
 *      audience pickers read — and merges into an existing lead rather than creating a twin.
 *
 *   npm run verify:lead-forms
 */
import fs from 'node:fs';
import {
  LEAD_FORM_FIELD_TYPES,
  fieldKeyFor,
  normaliseFormInput,
  readForms,
  findFormBySlug,
  slugifyFormTitle,
  validateAnswer,
  type LeadFormField,
} from '../lib/forms/lead-forms';
import { collectAnswers } from '../lib/forms/record-registration';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

const field = (p: Partial<LeadFormField>): LeadFormField =>
  ({ key: 'x', label: 'X', type: 'text', required: false, ...p }) as LeadFormField;

head('1. A published form always collects a name and a contact');

{
  const noTitle = normaliseFormInput({ fields: [] });
  check('a form with no title is refused', !noTitle.ok && /title/i.test(noTitle.problems.join(' ')));

  const noName = normaliseFormInput({
    title: 'Webinar',
    fields: [{ label: 'WhatsApp number', type: 'phone', required: true }],
  });
  check('a form with no name field is refused', !noName.ok && /name field/i.test(noName.problems.join(' ')));

  const noContact = normaliseFormInput({
    title: 'Webinar',
    fields: [{ label: 'Full name', type: 'text', required: true }],
  });
  check('a form with no phone or email is refused', !noContact.ok && /phone or email/i.test(noContact.problems.join(' ')));

  const good = normaliseFormInput({
    title: 'AI CEO for Real Estate — Live Webinar',
    fields: [
      { label: 'Full name', type: 'text', required: true },
      { label: 'WhatsApp number', type: 'phone', required: true },
      { label: 'What is your biggest challenge?', type: 'textarea' },
    ],
  });
  check('a normal webinar form is accepted', good.ok, good.problems.join(' '));
  check('and gets a public slug from its title', (good.form?.slug || '').startsWith('ai-ceo-for-real-estate'), good.form?.slug);
  check('field keys are stable and readable', good.form?.fields[1].key === 'whatsapp_number', good.form?.fields[1].key);
}

head('2. Slugs stay unique so two webinars never share a link');

{
  check('a plain title slugifies', slugifyFormTitle('Webinar 4 Dec') === 'webinar-4-dec');
  check('a taken slug gets a suffix', slugifyFormTitle('Webinar', ['webinar']) === 'webinar-2', slugifyFormTitle('Webinar', ['webinar']));
  check('a symbol-only title still produces a usable slug', /^[a-z0-9-]+$/.test(slugifyFormTitle('₹₹₹')));
  check('duplicate field labels get distinct keys', fieldKeyFor('City', ['city']) === 'city_2');
}

head('3. Every field type validates its own answer');

{
  check('all the documented types exist', LEAD_FORM_FIELD_TYPES.length >= 10, LEAD_FORM_FIELD_TYPES.join(','));

  check('an email that is not an email is refused',
    validateAnswer(field({ type: 'email' }), 'not-an-email').ok === false);
  check('a real email passes', validateAnswer(field({ type: 'email' }), 'a@b.co').ok === true);
  check('a phone with 9 digits is refused', validateAnswer(field({ type: 'phone' }), '987654321').ok === false);
  check('a phone with 10 digits passes', validateAnswer(field({ type: 'phone' }), '+91 98765 43210').ok === true);
  check('a phone with 20 digits is refused', validateAnswer(field({ type: 'phone' }), '12345678901234567890').ok === false);
  check('a number field refuses text', validateAnswer(field({ type: 'number' }), 'ten').ok === false);
  check('a date field refuses nonsense', validateAnswer(field({ type: 'date' }), 'not-a-date').ok === false);
  check('a date field accepts a date', validateAnswer(field({ type: 'date' }), '2026-12-04').ok === true);

  const choice = field({ type: 'select', label: 'City', options: ['Delhi', 'Mohali'] });
  check('a select refuses a value that is not on the form', validateAnswer(choice, 'Mumbai').ok === false);
  check('a select accepts one of its options', validateAnswer(choice, 'Delhi').cleaned === 'Delhi');

  const multi = field({ type: 'checkbox', label: 'Sessions', options: ['Morning', 'Evening'] });
  check('a multi-select joins its choices', validateAnswer(multi, ['Morning', 'Evening']).cleaned === 'Morning, Evening');
  check('a multi-select refuses an unlisted choice', validateAnswer(multi, ['Midnight']).ok === false);

  check('a required field with no answer is refused', validateAnswer(field({ required: true }), '').ok === false);
  check('an optional field with no answer is fine', validateAnswer(field({ required: false }), '').ok === true);
  check('consent records Yes', validateAnswer(field({ type: 'consent' }), true).cleaned === 'Yes');
}

head('4. A submission maps onto the lead fields the CRM and audience tools use');

{
  const form: any = {
    id: 'f1', slug: 'webinar-4-dec', title: 'Webinar 4 Dec',
    fields: [
      { key: 'name', label: 'Full name', type: 'text', required: true },
      { key: 'whatsapp_number', label: 'WhatsApp number', type: 'phone', required: true },
      { key: 'email', label: 'Email', type: 'email', required: false },
      { key: 'city', label: 'City', type: 'text', required: false },
    ],
    isActive: true, createdAt: '', updatedAt: '',
  };
  const got = collectAnswers(form, { name: 'Asha', whatsapp_number: '9876543210', email: 'a@b.co', city: 'Mohali' });
  check('a complete submission is accepted', got.ok, got.problems.join(' '));
  check('the name is mapped', got.name === 'Asha');
  check('the phone is mapped', got.phone === '9876543210');
  check('the email is mapped', got.email === 'a@b.co');
  check('every answer is kept in the form order', Object.keys(got.answers).join(',') === 'name,whatsapp_number,email,city', Object.keys(got.answers).join(','));

  const missing = collectAnswers(form, { name: 'Asha' });
  check('a submission missing a required answer is refused', !missing.ok && missing.problems.length >= 1, missing.problems.join(' '));
}

head('5. The registration becomes a lead the audience tools can see');

{
  const record = fs.readFileSync('lib/forms/record-registration.ts', 'utf8');
  check('source is set from the form title', /source: `Form: \$\{form\.title\}`/.test(record));
  check('csv_audience is set to the form slug', /csv_audience: form\.slug/.test(record), 'this is the audience the broadcast composer filters on');
  check('the answers and the field order are stored', /registration_answers/.test(record) && /form_field_order/.test(record));
  check('a repeat registration merges instead of creating a twin', /ilike\('phone'/.test(record) && /merged: true/.test(record));
  check('a blank value never overwrites what the lead already had', /if \(name && !existing\.name\)/.test(record));
  check('a Meta-ad lead is not re-labelled by a form', /if \(!existing\.source\) payload\.source/.test(record));
}

head('6. The public endpoint leaks nothing and refuses closed forms');

{
  const pub = fs.readFileSync('app/api/forms/public/[slug]/route.ts', 'utf8');
  check('a closed form answers 410', /status: 410/.test(pub));
  check('an ambiguous slug is refused rather than guessed', /ambiguous' as const/.test(pub) && /409/.test(pub));
  check('the public payload carries no account id', !/userId|user_id/.test(pub.slice(pub.indexOf('return NextResponse.json({') , pub.indexOf('form: {') + 10) || ''));
  check('the response never lists other registrants', !/registrations:/.test(pub));
  check('registration writes are service-role, not visitor-session', /SUPABASE_SERVICE_ROLE_KEY/.test(pub));
  check('a failure is reported without echoing internals', /We could not save your registration/.test(pub));
}

head('7. Forms survive a business_info that is a string, an object, or junk');
{
  const form = { id: 'a', slug: 's', title: 't', fields: [], isActive: true, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
  check('an object works', readForms({ lead_forms: [form as any] }).length === 1);
  check('a JSON string works', readForms(JSON.stringify({ lead_forms: [form] })).length === 1);
  check('junk returns empty', readForms('{not json').length === 0);
  check('a missing key returns empty', readForms({}).length === 0);
  check('find by slug is case-insensitive', !!findFormBySlug({ lead_forms: [form as any] }, 'S'));
  check('an unknown slug is null', findFormBySlug({ lead_forms: [form as any] }, 'nope') === null);
}

head('8. A form can be used inside a landing page or a website');

{
  const page = fs.readFileSync('app/register/[slug]/page.tsx', 'utf8');
  check('the public page renders an embeddable mode', /embed.*=== '1'/.test(page) || /get\('embed'\) === '1'/.test(page));
  check(
    'embedded, it drops the page chrome',
    /embedded \? 'bg-transparent/.test(page),
    'a form inside a page must not draw its own full-screen shell',
  );
  check(
    'and reports its height to the parent so the iframe can fit it',
    /nobogent-form-height/.test(page),
    'an iframe shorter than the form hides its own submit button',
  );

  const ui = fs.readFileSync('components/forms/FormsManager.tsx', 'utf8');
  check('the owner can copy an embed snippet', /embed=1/.test(ui) && /copyEmbed/.test(ui));

  const tool = fs.readFileSync('lib/agent/tools/registration-forms.ts', 'utf8');
  check('the agent can list the forms', /list_registration_forms/.test(tool));
  check('it returns the link AND the embed url', /link: `\/register\/\$\{f\.slug\}`/.test(tool) && /embedUrl:/.test(tool));
  check(
    'it says there is no form rather than letting one be invented',
    /no registration forms yet/.test(tool) && /Do not invent a contact form/.test(tool),
  );

  const orchestrator = fs.readFileSync('lib/agent/orchestrator.ts', 'utf8');
  check('the tool is registered on the agent', /\.\.\.createRegistrationFormTools\(supabase, userId\)/.test(orchestrator));
  check(
    'and the sites prompt points a sign-up page at the owner\'s own form',
    /A PAGE THAT COLLECTS SIGN-UPS USES THE OWNER'S OWN FORM/.test(orchestrator),
  );
}

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
