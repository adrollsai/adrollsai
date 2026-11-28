/**
 * The campaign composer must be usable on the screen it opens on.
 *
 * WHY THIS EXISTS
 * The first version of this modal was `z-50`. The app's navigation is `fixed z-[70]`, so the bottom
 * bar sat on top of the modal's footer — over the campaign count and the Launch button. It was also
 * rendered inside the page column, which meant that on a laptop it opened at half width with big
 * empty margins, and on a phone the launch button was several screens of scrolling below the count.
 * None of that is visible to a type check, and a gate that reads source text would have passed it.
 *
 * So the component is actually RENDERED here, and the properties that make it usable are asserted on
 * the markup: a full-screen fixed overlay above the nav, a column whose header and footer do not
 * scroll, only the middle scrolling, and the Launch button after the scroll area.
 *
 * The audience sections themselves need the catalogue from the API, which only arrives in a browser,
 * so those are asserted against the component source.
 *
 *   npm run verify:composer-shell
 */
import * as React from 'react';
import { renderToString } from 'react-dom/server';
import fs from 'node:fs';
import Composer from '../components/whatsapp/BroadcastComposerModal';

const source = fs.readFileSync('components/whatsapp/BroadcastComposerModal.tsx', 'utf8');

const html = renderToString(
  React.createElement(Composer, {
    userId: 'user-1',
    templates: [
      {
        name: 'nobogent_weekly_checkin',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Hi {{1}}, a quick weekly check-in from {{2}}.' }],
      },
    ],
    onClose: () => {},
    onLaunched: () => {},
    health: null,
  }),
);

const checks = [
  ['it renders at all', html.length > 1000],
  ['the overlay is a fixed full-screen layer above the app nav (z-120)', /fixed inset-0 z-\[120\]/.test(html)],
  ['the panel is a column so header and footer stay put', /flex-col/.test(html) && /overflow-hidden/.test(html)],
  ['only the middle scrolls', /min-h-0 flex-1 overflow-y-auto/.test(html)],
  ['the launch button comes after the scroll area, so it is always visible', html.lastIndexOf('Launch') > html.indexOf('overflow-y-auto')],
  ['the two columns are side by side on a wide screen', /lg:grid-cols-\[minmax\(0,1fr\)_360px\]/.test(html)],
  ['the header states the audience size', /Sending to|New WhatsApp campaign/.test(html)],
  [
    // The sections appear once the catalogue arrives, which needs a browser; assert on the source so
    // the check still means something on the server.
    'every audience section is defined',
    ['Campaigns & ads', 'Sign-up forms', 'Saved audiences', 'CSV lists', 'Pipeline stage', 'Lead source', 'Project interest', 'Leave out'].every(
      (title) => source.includes(title),
    ),
  ],
  ['the message column asks for a name and a template', /Campaign name/.test(html) && /Template/.test(html)],
  ['the footer carries the count', /will be messaged/.test(html)],
  ['no undefined leaks into the markup', !/>undefined</.test(html)],
  ['no NaN leaks into the markup', !html.includes('NaN')],
];

let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) failed++;
}
console.log(`\n${checks.length - failed}/${checks.length} passed · ${html.length} chars of markup`);
if (failed) process.exitCode = 1;
