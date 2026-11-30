/**
 * Attachment staging gate.
 *
 * The bug this exists for: a photo uploaded from WhatsApp is named
 * `1795949429287_WhatsApp Image 2026-11-29 at 15.53.52.jpeg`. The composer wrote that name into the
 * message verbatim and the parser captured the URL with `(\S+)` — which stops at the first space. So
 * the staged URL was truncated to `…/1795949429287_WhatsApp`, the download 404'd, and the agent told
 * the owner the attachment "never arrived" while the file was sitting in our own bucket.
 *
 * Nothing about that was the user's fault: they pressed "+", and WhatsApp named the file.
 *
 *   npm run verify:attachments
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the gate pokes at plain objects. */
import { encodeAttachmentUrl, parseAttachmentMarkers } from '../lib/agent/engine/attachments';

let pass = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function eq(name: string, actual: unknown, expected: unknown) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const HOST = 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev';

/** Exactly the message shape the composer writes, with a WhatsApp-style filename. */
const WHATSAPP_MESSAGE = `[Attached File: WhatsApp Image 2026-11-29 at 15.53.52.jpeg (image)]
URL: ${HOST}/agent_uploads/bc63c065-9bcc-4793-bedc-f0960406425b/1795949429287_WhatsApp Image 2026-11-29 at 15.53.52.jpeg

Instruction: please look at the photo i attached`;

console.log('\n1. The WhatsApp filename that used to break staging');
const refs = parseAttachmentMarkers(WHATSAPP_MESSAGE);
eq('one attachment parsed', refs.length, 1);
check(
  'the URL keeps the whole filename (not truncated at the first space)',
  refs[0]?.url.endsWith('1795949429287_WhatsApp%20Image%202026-11-29%20at%2015.53.52.jpeg'),
  refs[0]?.url,
);
check('no raw space is left in the URL', !/\s/.test(refs[0]?.url || ''), refs[0]?.url);
check('the name is kept verbatim for display', refs[0]?.name === 'WhatsApp Image 2026-11-29 at 15.53.52.jpeg', refs[0]?.name);
check('the host survives encoding', refs[0]?.url.startsWith(`${HOST}/agent_uploads/`), refs[0]?.url);

console.log('\n2. Encoding rules');
eq(
  'a plain filename is untouched',
  encodeAttachmentUrl(`${HOST}/a/b.jpeg`),
  `${HOST}/a/b.jpeg`,
);
eq(
  'spaces become %20',
  encodeAttachmentUrl(`${HOST}/a/WhatsApp Image 1.jpeg`),
  `${HOST}/a/WhatsApp%20Image%201.jpeg`,
);
eq(
  'an already-encoded URL is NOT double-encoded',
  encodeAttachmentUrl(`${HOST}/a/WhatsApp%20Image%201.jpeg`),
  `${HOST}/a/WhatsApp%20Image%201.jpeg`,
);
check('illegal characters are encoded', !/[ "<>\\^`{|}[\]()]/.test(encodeAttachmentUrl(`${HOST}/a/b"c<d>e.jpg`)));

console.log('\n3. Ordinary attachments still work');
const plain = parseAttachmentMarkers(`[Attached File: property-group.txt (file)]
URL: ${HOST}/agent_uploads/u1/1726_property-group.txt

Instruction: categorise these properties`);
eq('one file parsed', plain.length, 1);
eq('a space-free URL is unchanged', plain[0].url, `${HOST}/agent_uploads/u1/1726_property-group.txt`);

console.log('\n4. Markers without a URL are skipped, and multiple files stay separate');
eq(
  'a preview-only marker yields nothing',
  parseAttachmentMarkers('[Attached File: notes.txt (file)]\nContent preview: hello').length,
  0,
);
const two = parseAttachmentMarkers(`[Attached File: a b.pdf (file)]
URL: ${HOST}/x/a b.pdf

[Attached File: c d.pdf (file)]
URL: ${HOST}/y/c d.pdf`);
eq('two attachments parsed', two.length, 2);
check('each keeps its own URL', two[0].url.includes('/x/') && two[1].url.includes('/y/'), two.map((r) => r.url).join(' | '));

console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('Failures:');
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
console.log('Attachment gate: OK');
