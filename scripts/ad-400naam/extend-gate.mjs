/**
 * Extend the attachments/storyboard gate with the three glue modules:
 * the sandbox probe adapter, the animatic composition, and the approval wiring.
 *
 * Still pure: the sandbox is faked, the store is faked, and the animatic is asserted as text.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent/scripts/verify-attachments-storyboard.ts';
let t = fs.readFileSync(P, 'utf8');

const from = `console.log(\`\\n\${passed} passed, \${failed} failed\`);
if (failed > 0) process.exit(1);`;

const extra = `// ── the sandbox probe adapter ──────────────────────────────────────────────
console.log('\\n=== the probe adapter: fetches safely and never guesses ===');

const {
  PROBE_DIR,
  downloadCommand,
  ffprobeJsonCommand,
  isFetchableUrl,
  probeFileName,
  probeWithSandbox,
  sandboxInventoryDeps,
} = await import('../lib/agent/attachment-probe');

check('http is fetchable', isFetchableUrl('http://x/y.mp4') === true);
check('https is fetchable', isFetchableUrl('https://x/y.mp4') === true);
check('a shell metacharacter is not a url', isFetchableUrl('https://x/y.mp4; rm -rf /') === true);
check('a file path is not fetchable', isFetchableUrl('/etc/passwd') === false);
check('an empty string is not fetchable', isFetchableUrl('') === false);

check(
  'the download fails on http errors instead of saving an error page',
  /--fail/.test(downloadCommand('https://x/y.mp4', '/tmp/a.mp4')),
  downloadCommand('https://x/y.mp4', '/tmp/a.mp4'),
);
check(
  'the download quotes its url',
  downloadCommand('https://x/a b.mp4', '/tmp/a.mp4').includes("'https://x/a b.mp4'"),
  downloadCommand('https://x/a b.mp4', '/tmp/a.mp4'),
);
check(
  'ffprobe asks for json and quotes the path',
  /-print_format json/.test(ffprobeJsonCommand('/tmp/a.mp4')) && ffprobeJsonCommand('/tmp/a.mp4').includes("'/tmp/a.mp4'"),
  ffprobeJsonCommand('/tmp/a.mp4'),
);
check('the probe dir is a temp path', PROBE_DIR.startsWith('/tmp/'), PROBE_DIR);
check('the filename is sanitised', probeFileName('../../etc/passwd', 'https://x/y.mp4') === '______etc_passwd.mp4', probeFileName('../../etc/passwd', 'https://x/y.mp4'));
check('a known extension is kept', probeFileName('clip', 'https://x/y.mov?token=1') === 'clip.mov', probeFileName('clip', 'https://x/y.mov?token=1'));

// a sandbox whose download succeeds and whose probe returns real ffprobe json
const okSandbox = {
  async exec(command: string) {
    if (command.startsWith('curl')) return { stdout: '', stderr: '', exitCode: 0 };
    if (command.startsWith('ffprobe')) return { stdout: ffprobeJson, stderr: '', exitCode: 0 };
    return { stdout: '', stderr: '', exitCode: 0 };
  },
};
const probedClip = await probeWithSandbox(okSandbox as any, 'https://x/ok.mp4', { id: 'ok' });
check('a good clip probes to a length', probedClip?.seconds === 12.52, String(probedClip?.seconds));

const failCurl = { async exec(c: string) { return { stdout: '', stderr: '', exitCode: c.startsWith('curl') ? 22 : 0 }; } };
check('a failed download probes to null, not a guess', (await probeWithSandbox(failCurl as any, 'https://x/no.mp4')) === null);

const badJson = {
  async exec(c: string) {
    return { stdout: c.startsWith('ffprobe') ? 'not json' : '', stderr: '', exitCode: 0 };
  },
};
check('unparseable probe output gives null', (await probeWithSandbox(badJson as any, 'https://x/weird.mp4')) === null);

const thrower = { async exec(): Promise<never> { throw new Error('sandbox died'); } };
check('a dead sandbox gives null rather than throwing', (await probeWithSandbox(thrower as any, 'https://x/y.mp4')) === null);

check('a non-http url short-circuits before any command runs', (await probeWithSandbox(thrower as any, 'file:///etc/passwd')) === null);

const deps = sandboxInventoryDeps(okSandbox as any);
check('the deps expose probe', typeof deps.probe === 'function');
check('describe is absent when not supplied', deps.describe === undefined);
const depsWithVision = sandboxInventoryDeps(okSandbox as any, async () => ({ shows: 'a thing' }));
check('describe is present when supplied', typeof depsWithVision.describe === 'function');

// ── the animatic ───────────────────────────────────────────────────────────
console.log('\\n=== the animatic: a real, renderable, deterministic artefact ===');

const { renderAnimaticHtml, escapeHtml, cssId } = await import('../lib/agent/animatic');
const spec = toAnimaticSpec(sb);
const html = renderAnimaticHtml(spec, { width: 1920, height: 1080, title: 'TEST ANIMATIC' });

check('the composition declares its id', html.includes('data-composition-id="animatic"'));
check('the composition duration is the film length', html.includes('data-duration="14.5"'), html.match(/data-duration="([\\d.]+)"/)?.[1]);
check('every card is a timed clip', (html.match(/class="clip card"/g) || []).length === 4, String((html.match(/class="clip card"/g) || []).length));
check('the first card starts at zero', html.includes('data-start="0"'));
check('the second card starts at beat 1 end', html.includes('data-start="3"'));
check('timings carry no floating point noise', !html.includes('2.9999999') && !html.includes('0.30000000004'));
check(
  'the timeline is registered PAUSED on __timelines',
  /window\\.__timelines\\['animatic'\\]/.test(html) && /gsap\\.timeline\\(\\{ paused: true \\}\\)/.test(html),
);
check('there is one tween per card', (html.match(/tl\\.fromTo\\('#card-/g) || []).length === 4, String((html.match(/tl\\.fromTo\\('#card-/g) || []).length));
check('the palette is greyscale', !/#[0-9a-f]{6}/i.test(html.replace(/#(1a1a1c|202024|171719|232326|101012|e8e8ea|f2f2f4|7a7a80|9a9aa2|5f5f66)/gi, '')));
check('the animatic is labelled as one', html.includes('TEST ANIMATIC'));
check('a card carries its watermark', /YOUR FOOTAGE/.test(html));
check('a voice-only card is marked', /VOICE ONLY/.test(html));

const again = renderAnimaticHtml(spec, { width: 1920, height: 1080, title: 'TEST ANIMATIC' });
check('the same spec renders byte-identically', again === html);

check('a dimension choice changes the canvas', renderAnimaticHtml(spec, { width: 1080, height: 1920 }).includes('data-width="1080"'));

const hostile = renderAnimaticHtml({
  total: 3,
  cards: [{ id: 'x"><script>alert(1)</script>', start: 0, dur: 3, text: '<img src=x onerror=alert(1)>', tone: 'card', watermark: '</div>' }],
});
check('owner text is escaped, not injected', !hostile.includes('<img src=x') && hostile.includes('&lt;img src=x'));
check('the card id is neutralised for the selector', /id="card-x___script_alert_1___script_"/.test(hostile), hostile.match(/id="card-[^"]*"/)?.[0]);
check('escapeHtml handles the classic set', escapeHtml('&<>"\\'') === '&amp;&lt;&gt;&quot;&#39;', escapeHtml('&<>"\\''));
check('cssId strips selectors', cssId('a#b.c d') === 'a_b_c_d', cssId('a#b.c d'));

// ── the approval wiring ────────────────────────────────────────────────────
console.log('\\n=== the storyboard approval: one plan, one yes, spent once ===');

const gate = await import('../lib/agent/storyboard-gate');

function fakeStore(rows: { actionId?: string; actionPayload: unknown }[] = []) {
  const state = { rows, pending: [] as any[], consumed: [] as string[] };
  return {
    state,
    async approved() {
      return state.rows;
    },
    async recordPending(request: any) {
      state.pending.push(request);
      return { actionId: 'act-1' };
    },
    async consumeApproval(actionId: string) {
      state.consumed.push(actionId);
    },
  };
}

check('the action type is one the gate already knows', gate.STORYBOARD_ACTION_TYPE === 'create_asset');

const submitted = await gate.submitStoryboardApproval({ store: fakeStore() as any, storyboard: sb });
check('submitting shows the sheet', submitted.artefact === storyboardSummary(sb));
check('an approval id comes back', submitted.actionId === 'act-1');
check('it is marked as blocking', submitted.blocked === true);
check('the message says nothing is spent yet', /Nothing is spent before that|nothing will be generated/i.test(submitted.message));

const noStore = await gate.submitStoryboardApproval({ store: null, storyboard: sb });
check('with no store it fails CLOSED', noStore.blocked === true && noStore.actionId === null);
check('and it asks for a reply instead of proceeding', /approved/i.test(noStore.message));

const storeA = fakeStore();
await gate.submitStoryboardApproval({ store: storeA as any, storyboard: sb });
check('the pending request carries the fingerprint', typeof storeA.state.pending[0]?.toolInput?.storyboardFingerprint === 'string');
check('the pending request says WHY', /Nothing is generated until you approve/.test(storeA.state.pending[0]?.why ?? ''));

const notApproved = await gate.isStoryboardApproved({ store: fakeStore() as any, storyboard: sb });
check('an empty store is not approved', notApproved.approved === false);
check('and says so plainly', /has not been approved yet/.test(notApproved.because), notApproved.because);

const fp = gate.approvalPayloadFor(sb).storyboardFingerprint;
const approvedStore = fakeStore([{ actionId: 'act-9', actionPayload: { kind: 'storyboard', storyboardFingerprint: fp } }]);
const yes = await gate.isStoryboardApproved({ store: approvedStore as any, storyboard: sb });
check('a matching fingerprint is approved', yes.approved === true);
check('the action id is returned so it can be spent', yes.actionId === 'act-9');

const changedPlan = buildStoryboard(beats.map((b) => (b.id === 'b1' ? { ...b, seconds: 9 } : b)));
const stale = await gate.isStoryboardApproved({ store: approvedStore as any, storyboard: changedPlan });
check('an approval for a DIFFERENT plan does not count', stale.approved === false);
check('and the refusal explains it changed', /DIFFERENT plan/.test(stale.because), stale.because);

const noStoreCheck = await gate.isStoryboardApproved({ store: null, storyboard: sb });
check('with no store nothing is approved', noStoreCheck.approved === false);

check(
  'a nested payload is still found',
  gate.fingerprintOfPayload({ toolInput: { storyboardFingerprint: 'abc' } }) === 'abc',
);
check('a payload with no fingerprint returns null', gate.fingerprintOfPayload({ something: 1 }) === null);
check('a non-object payload returns null', gate.fingerprintOfPayload('nope') === null);

await gate.consumeStoryboardApproval({ store: approvedStore as any, actionId: 'act-9' });
check('consuming marks it spent', approvedStore.state.consumed.includes('act-9'));
const consumeNull = fakeStore();
await gate.consumeStoryboardApproval({ store: consumeNull as any, actionId: null });
check('consuming nothing is a no-op', consumeNull.state.consumed.length === 0);

${from}`;

if (!t.includes(from)) {
  console.error('anchor not found');
  process.exit(1);
}
t = t.replace(from, extra);
fs.writeFileSync(P, t, 'utf8');
console.log('extended the gate with the probe adapter, the animatic and the approval wiring');
