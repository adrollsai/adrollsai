/**
 * Upscale recordings with kie.ai's Kie Video Upscaler (`video/upscale`) — the model behind
 * https://kie.ai/video-upscaler. Explicitly NOT Topaz.
 *
 * Why this script is not three API calls and a loop:
 *
 *   `video/upscale` validates the source AFTER downloading it, and rejects anything over
 *   **50 MB** or **60 seconds**. Four of the five recordings here are 1080p screen captures at
 *   ~5.9 Mbps, which puts three of them at 66–88 s and two of them at 57–65 MB. Submitting those
 *   straight off fails the task rather than the request, so the fix is to split them first:
 *
 *     - split must be LOSSLESS (`-c copy`), because the whole point of an upscaler is to add
 *       detail, and re-encoding before upscaling throws detail away first
 *     - each part is uploaded, upscaled, and the upscaled parts are concatenated back with
 *       `-c copy`, so the deliverable is still ONE video of the original length
 *     - these captures carry a keyframe every ~0.6 s, so a lossless cut lands within one frame
 *       of the requested boundary
 *
 *   Uploads go to kie's own file host (`kieai.redpandaai.co`, free, files expire in 24 h), which
 *   avoids exposing our R2 bucket for a one-off job.
 *
 * Usage:
 *   node scripts/kie-video-upscale.mjs --video "C:/path/a.mp4" [--resolution 2K]
 *   node scripts/kie-video-upscale.mjs --all <dir> [--resolution 2K] [--skip-latest]
 *
 * Resumable: state lives in <dir>/upscaled/.state-<name>.json, so a re-run never re-pays for a
 * task that already succeeded.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const UPLOAD_URL = 'https://kieai.redpandaai.co/api/file-stream-upload';
const CREATE_URL = 'https://api.kie.ai/api/v1/jobs/createTask';
const RECORD_URL = 'https://api.kie.ai/api/v1/jobs/recordInfo';

const MAX_BYTES = 48 * 1024 * 1024; // 50 MB is the API cap; keep ~2 MB of headroom
const MAX_SECONDS = 57;             // 60 s is the API cap; headroom for container rounding
const POLL_MS = 8000;
const POLL_TIMEOUT_MS = 30 * 60 * 1000;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function readKey() {
  const txt = fs.readFileSync(path.join(APP, '.env.local'), 'utf8');
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*KIE_API_KEY\s*=\s*(.*)$/);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
  }
  throw new Error('KIE_API_KEY not found in .env.local');
}
const KEY = readKey();
const AUTH = { Authorization: `Bearer ${KEY}` };

async function probe(file) {
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate',
    '-of', 'json', file,
  ]);
  const j = JSON.parse(stdout);
  const v = (j.streams || []).find((s) => s.codec_type === 'video') || {};
  return {
    duration: Number(j.format?.duration || 0),
    size: fs.statSync(file).size,
    width: Number(v.width || 0),
    height: Number(v.height || 0),
    fps: v.r_frame_rate || '',
    hasAudio: (j.streams || []).some((s) => s.codec_type === 'audio'),
  };
}

/**
 * Split into keyframe-aligned parts, each under the size and duration caps.
 *
 * Uses ffmpeg's segment muxer, NOT a per-part `-ss/-t` copy. The `-ss` approach seeks each part to the
 * nearest keyframe at or before its start time, which silently duplicates the overlap at every join:
 * 12-04-13 came out 66.77 s against a 66.40 s source. The segment muxer cuts one continuous stream so
 * the parts tile exactly — measured 0.021 s of drift on an 88 s file, which is frame rounding.
 */
async function splitLossless(file, totalDuration, workDir) {
  const target = Math.max(5, Math.floor(MAX_SECONDS - 2)); // 55 s, comfortably under the 60 s cap
  const pattern = path.join(workDir, 'seg%03d.mp4');
  for (const f of fs.readdirSync(workDir)) {
    if (/^seg\d+\.mp4$/.test(f)) fs.rmSync(path.join(workDir, f));
  }
  await exec(
    'ffmpeg',
    ['-y', '-v', 'error', '-i', file, '-c', 'copy', '-map', '0',
     '-f', 'segment', '-segment_time', String(target), '-reset_timestamps', '1', pattern],
    { maxBuffer: 1 << 26 },
  );

  const names = fs.readdirSync(workDir).filter((f) => /^seg\d+\.mp4$/.test(f)).sort();
  const out = [];
  for (const n of names) {
    const p = path.join(workDir, n);
    const info = await probe(p);
    if (info.duration > MAX_SECONDS + 1) {
      throw new Error(`${n} is ${info.duration.toFixed(1)}s, over the ${MAX_SECONDS}s cap — keyframe interval too long`);
    }
    if (info.size > MAX_BYTES) {
      throw new Error(`${n} is ${(info.size / 1048576).toFixed(1)} MB, over the cap`);
    }
    log(`    part ${n}: ${info.duration.toFixed(1)}s, ${(info.size / 1048576).toFixed(1)} MB`);
    out.push({ file: p, ...info });
  }
  const sum = out.reduce((s, x) => s + x.duration, 0);
  log(`    parts total ${sum.toFixed(2)}s vs source ${totalDuration.toFixed(2)}s (drift ${(sum - totalDuration).toFixed(2)}s)`);
  return out;
}

/** Upload a part. The name prefix keeps two videos from sharing one upload path. */
async function upload(file, namePrefix) {
  const { openAsBlob } = await import('node:fs');
  // The upload host keys objects by uploadPath + fileName. Reusing a bare "part01.mp4" for every
  // video makes two different videos share one URL, so a later upload can clobber a task that is
  // still reading the first. Prefix with the source video name.
  const fileName = `${namePrefix}__${path.basename(file)}`;
  const body = new FormData();
  body.append('file', await openAsBlob(file), fileName);
  body.append('uploadPath', 'videos/upscale');
  body.append('fileName', fileName);
  const r = await fetch(UPLOAD_URL, { method: 'POST', headers: AUTH, body });
  const j = await r.json().catch(() => ({}));
  if (!j.success || !j.data?.downloadUrl) {
    throw new Error(`upload failed: HTTP ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  }
  log(`    uploaded -> ${j.data.downloadUrl.slice(-70)}`);
  return j.data.downloadUrl;
}

async function createTask(videoUrl, resolution) {
  const r = await fetch(CREATE_URL, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'video/upscale', input: { video_url: videoUrl, resolution } }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.code !== 200 || !j.data?.taskId) {
    throw new Error(`createTask failed: HTTP ${r.status} ${JSON.stringify(j).slice(0, 400)}`);
  }
  log(`    task ${j.data.taskId}`);
  return j.data.taskId;
}

async function poll(taskId, uploadUrl) {
  const started = Date.now();
  let last = '';
  for (;;) {
    if (Date.now() - started > POLL_TIMEOUT_MS) throw new Error(`task ${taskId} timed out`);
    await new Promise((r) => setTimeout(r, POLL_MS));
    const r = await fetch(`${RECORD_URL}?taskId=${encodeURIComponent(taskId)}`, { headers: AUTH });
    const j = await r.json().catch(() => ({}));
    const d = j.data || {};
    const state = String(d.state || d.status || '').toLowerCase();
    if (state && state !== last) { log(`      state: ${state}`); last = state; }
    if (state === 'success') {
      const urls = extractUrls(d, uploadUrl);
      if (!urls.length) throw new Error(`task ${taskId} succeeded with no result url: ${JSON.stringify(d).slice(0, 400)}`);
      return urls;
    }
    if (state === 'fail' || state === 'failed' || state === 'error') {
      throw new Error(`task ${taskId} failed: ${d.failMsg || d.failCode || JSON.stringify(d).slice(0, 300)}`);
    }
  }
}

/**
 * Find the OUTPUT url, and only the output.
 *
 * The first version of this function walked the whole recordInfo payload, which also contains
 * `param` / `paramJson` echoing the INPUT `video_url` back at us. Both match a .mp4 pattern, so the
 * "result" we downloaded was the file we had just uploaded — 12-04-13 came back byte-identical to
 * its own input while still reporting success. Results live in `resultJson`/`response`; those are
 * the only two places worth reading.
 */
function extractUrls(d, uploadUrl) {
  const found = new Set();
  const walk = (v) => {
    if (typeof v === 'string') {
      const s = v.trim();
      if (/^https?:\/\/[^\s"']+\.(mp4|mov|mkv|webm)(\?[^\s"']*)?$/i.test(s)) found.add(s);
      if (/^[[{]/.test(s)) { try { walk(JSON.parse(s)); } catch {} }
      return;
    }
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === 'object') return Object.values(v).forEach(walk);
  };
  for (const key of ['resultJson', 'response']) {
    let v = d?.[key];
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { /* keep raw string */ } }
    walk(v);
  }
  // Never accept the file we uploaded ourselves.
  if (uploadUrl) found.delete(uploadUrl);
  return [...found];
}

async function download(url, dest) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download failed HTTP ${r.status} for ${url.slice(0, 90)}`);
  const buf = Buffer.from(await r.arrayBuffer());
  await fsp.writeFile(dest, buf);
  log(`    saved ${path.basename(dest)} (${(buf.length / 1048576).toFixed(1)} MB)`);
  return buf.length;
}

async function concat(parts, dest, workDir) {
  const listFile = path.join(workDir, 'concat.txt');
  await fsp.writeFile(listFile, parts.map((p) => `file '${p.replace(/\\/g, '/')}'`).join('\n'), 'utf8');
  await exec('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', dest], { maxBuffer: 1 << 26 });
  log(`    concatenated ${parts.length} parts -> ${path.basename(dest)}`);
}

async function processVideo(file, outDir, resolution, stateDir) {
  const name = path.basename(file, path.extname(file));
  const statePath = path.join(stateDir, `.state-${name}.json`);
  // Strip a BOM: editing these files with PowerShell's Set-Content adds one, and JSON.parse dies on it.
  const state = fs.existsSync(statePath)
    ? JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''))
    : { tasks: {} };
  const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');

  const finalPath = path.join(outDir, `${name} - ${resolution}.mp4`);
  if (fs.existsSync(finalPath)) {
    const p = await probe(finalPath);
    log(`  SKIP ${name}: already done (${p.width}x${p.height}, ${(p.size / 1048576).toFixed(1)} MB)`);
    return { name, finalPath, skipped: true, ...p };
  }

  log(`\n=== ${name} ===`);
  const info = await probe(file);
  log(`  source: ${info.width}x${info.height} ${info.fps}, ${info.duration.toFixed(1)}s, ${(info.size / 1048576).toFixed(1)} MB, audio=${info.hasAudio}`);

  const needsSplit = info.duration > MAX_SECONDS || info.size > MAX_BYTES;
  log(`  ${needsSplit ? 'over kie limits — will split' : 'within kie limits — single part'}`);

  const workDir = path.join(stateDir, `work-${name}`);
  await fsp.mkdir(workDir, { recursive: true });

  let partFiles;
  if (!needsSplit) {
    partFiles = [{ file, ...info }];
  } else {
    partFiles = await splitLossless(file, info.duration, workDir);
  }
  log(`  plan: ${partFiles.length} part(s)`);

  const downloaded = [];
  for (let i = 0; i < partFiles.length; i++) {
    const key = `p${i + 1}`;
    const dest = path.join(workDir, `up${String(i + 1).padStart(2, '0')}.mp4`);
    log(`  part ${i + 1}/${partFiles.length}`);

    if (!state.tasks[key]) {
      const url = await upload(partFiles[i].file, name);
      const taskId = await createTask(url, resolution);
      state.tasks[key] = { taskId, url, createdAt: new Date().toISOString() };
      save();
    } else {
      log(`    resuming task ${state.tasks[key].taskId}`);
    }

    if (fs.existsSync(dest) && state.tasks[key].downloaded && state.tasks[key].verified) {
      log(`    already downloaded`);
      downloaded.push(dest);
      continue;
    }
    const urls = await poll(state.tasks[key].taskId, state.tasks[key].url);
    await download(urls[0], dest);

    // Guard: the output must not be the input. A silent "success" that hands back the uploaded
    // file is the exact failure this report already hit once.
    const inHash = sha256(partFiles[i].file);
    const outHash = sha256(dest);
    if (inHash === outHash) {
      throw new Error(
        `task ${state.tasks[key].taskId} returned the uploaded file unchanged (sha256 ${inHash.slice(0, 12)}…) — refusing to treat it as an upscale`,
      );
    }
    state.tasks[key].downloaded = true;
    state.tasks[key].verified = true;
    state.tasks[key].resultUrl = urls[0];
    state.tasks[key].outSha = outHash.slice(0, 16);
    save();
    downloaded.push(dest);
  }

  if (downloaded.length === 1) {
    await fsp.copyFile(downloaded[0], finalPath);
  } else {
    await concat(downloaded, finalPath, workDir);
  }

  const out = await probe(finalPath);
  log(`  DONE ${path.basename(finalPath)}: ${out.width}x${out.height}, ${out.duration.toFixed(1)}s, ${(out.size / 1048576).toFixed(1)} MB`);
  save();
  return { name, finalPath, ...out };
}

/* ── CLI ──────────────────────────────────────────────────────────────────── */
const argv = process.argv.slice(2);
const arg = (flag, def = null) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const resolution = String(arg('--resolution', '2K')).toUpperCase();
if (!['1080P', '2K', '4K'].includes(resolution)) throw new Error(`resolution must be 1080P, 2K or 4K (got ${resolution})`);

const videos = [];
if (arg('--video')) videos.push(path.resolve(arg('--video')));
if (arg('--all')) {
  const dir = path.resolve(arg('--all'));
  const files = (await fsp.readdir(dir))
    .filter((f) => /\.(mp4|mov|mkv)$/i.test(f))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs); // oldest first
  const skipLatest = argv.includes('--skip-latest');
  videos.push(...(skipLatest ? files.slice(0, -1) : files));
}
if (!videos.length) throw new Error('nothing to do — pass --video <file> or --all <dir>');

// Everything lands beside the recordings, in an "upscaled" folder.
const sourceDir = arg('--all') ? path.resolve(arg('--all')) : path.dirname(videos[0]);
const outDir = path.join(sourceDir, 'upscaled');
await fsp.mkdir(outDir, { recursive: true });
log(`output dir: ${outDir}`);
log(`model: video/upscale @ ${resolution}   videos: ${videos.length}`);

const results = [];
for (const v of videos) {
  try {
    results.push(await processVideo(v, outDir, resolution, outDir));
  } catch (e) {
    log(`  FAILED ${path.basename(v)}: ${e.message}`);
    results.push({ name: path.basename(v), error: e.message });
  }
}

log('\n=== summary ===');
for (const r of results) {
  if (r.error) log(`  FAIL ${r.name}: ${r.error}`);
  else log(`  OK   ${r.name}${r.skipped ? ' (already done)' : ''}: ${r.width}x${r.height}, ${r.duration.toFixed(1)}s, ${(r.size / 1048576).toFixed(1)} MB -> ${r.finalPath}`);
}
