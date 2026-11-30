/**
 * Carry the REASON an attachment is unusable.
 *
 * The gate caught a genuine gap: `buildInventoryItem` flagged a defective clip but threw away the
 * probe's error message, so the owner saw "not usable as-is" with no explanation. If their own clip
 * cannot be used, they are entitled to know it was a corrupt file rather than a silent decision.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const done = [];

// 1. the type gains an optional reason
{
  const p = `${ROOT}/lib/agent/video-plan.ts`;
  let t = fs.readFileSync(p, 'utf8');
  const from = `  /** A watermark or letterbox that would have to be cropped. */
  hasDefect?: boolean;
}`;
  const to = `  /** A watermark or letterbox that would have to be cropped. */
  hasDefect?: boolean;
  /**
   * Why it is unusable, in the operator's words. A clip silently skipped is worse than one that
   * says "unreadable file" — the owner can fix a corrupt upload, but not a decision they cannot see.
   */
  problem?: string;
}`;
  if (t.includes(from)) {
    fs.writeFileSync(p, t.replace(from, to), 'utf8');
    done.push('video-plan: AttachmentInventoryItem gains problem?');
  } else {
    done.push('MISS video-plan: hasDefect block not found');
  }
}

// 2. buildInventoryItem records it
{
  const p = `${ROOT}/lib/agent/attachment-inventory.ts`;
  let t = fs.readFileSync(p, 'utf8');

  const fromBlock = `  const hasDefect =
    !probe ||
    Boolean(probe.error) ||
    Boolean(vision?.hasWatermark) ||
    Boolean(vision?.hasBurnedInText);

  return {
    id: source.id,
    kind: source.kind,
    seconds: probe?.seconds,
    aspect: aspectLabelFor(probe?.width, probe?.height),
    shows: vision?.shows,
    usableRange: source.usableRange,
    hasOwnAudio: probe?.hasAudio,
    hasDefect,
  };`;
  const toBlock = `  // The reason, in the order that matters to the owner: an unreadable file beats a cosmetic
  // defect, because it is the one they can fix.
  const problem = !probe
    ? 'could not be measured — the file may be corrupt or the format is unsupported'
    : probe.error
      ? \`could not be read: \${probe.error}\`
      : vision?.hasWatermark
        ? 'has a visible watermark that would have to be cropped out'
        : vision?.hasBurnedInText
          ? 'has burned-in text that would fight our own overlays'
          : undefined;

  return {
    id: source.id,
    kind: source.kind,
    seconds: probe?.seconds,
    aspect: aspectLabelFor(probe?.width, probe?.height),
    shows: vision?.shows,
    usableRange: source.usableRange,
    hasOwnAudio: probe?.hasAudio,
    hasDefect: Boolean(problem),
    ...(problem ? { problem } : {}),
  };`;

  if (t.includes(fromBlock)) {
    t = t.replace(fromBlock, toBlock);
    done.push('attachment-inventory: buildInventoryItem records the reason');
  } else {
    done.push('MISS attachment-inventory: defect block not found');
  }

  // 3. the summary shows it
  const fromSummary = `    const problem = item.hasDefect ? '  ⚠ not usable as-is' : '';`;
  const toSummary = `    const problem = item.hasDefect
      ? \`  ⚠ not used: \${item.problem ?? 'not usable as-is'}\`
      : '';`;
  if (t.includes(fromSummary)) {
    t = t.replace(fromSummary, toSummary);
    done.push('attachment-inventory: the summary explains why');
  } else {
    done.push('MISS attachment-inventory: summary line not found');
  }

  fs.writeFileSync(p, t, 'utf8');
}

// 4. the gate asserts on the reason
{
  const p = `${ROOT}/scripts/verify-attachments-storyboard.ts`;
  let t = fs.readFileSync(p, 'utf8');
  const from = `check('the throwing row says why', /ffprobe exploded/.test(JSON.stringify(rows[1] ?? {})), undefined);`;
  const to = `check(
  'the throwing row says why',
  /ffprobe exploded/.test(rows[1]?.problem ?? ''),
  rows[1]?.problem,
);`;
  if (t.includes(from)) {
    fs.writeFileSync(p, t.replace(from, to), 'utf8');
    done.push('gate: asserts on the carried reason');
  } else {
    done.push('MISS gate: throwing-row assertion not found');
  }
}

console.log(done.map((d) => (d.startsWith('MISS') ? d : `ok   ${d}`)).join('\n'));
