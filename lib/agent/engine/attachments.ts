/**
 * Reading the attachment markers out of a user message.
 *
 * WHY A MARKER AND NOT A STRUCTURED FIELD
 * ---------------------------------------
 * The composer already writes attachments into the message as
 *
 *     [Attached File: property-group.txt (file)]
 *     URL: https://…/agent_uploads/<user>/1726_property-group.txt
 *
 *     Instruction: categorise these properties
 *
 * and the transcript renderer parses exactly that shape to show the file chip. So the marker is the
 * contract the UI already depends on. Keeping it means the engine needs no new column, no new message
 * part, and no migration — and an older message in the log still stages correctly.
 *
 * The parser is deliberately forgiving about order and spacing but strict about one thing: a marker with
 * no `URL:` line yields nothing, because there is nothing to fetch. Inline "content preview" blocks are
 * likewise skipped — that text is already in the message.
 */

/**
 * Make a URL safe to fetch when its path contains characters a shell or `curl` will not take.
 *
 * Spaces are the common case (every WhatsApp attachment), but `"` `<` `>` `\` `^` `` ` `` `{` `|` `}`
 * and a few others are illegal in a URL too. Only characters that are actually illegal are encoded,
 * so a URL that is already percent-encoded is left exactly as it is — re-encoding would turn `%20`
 * into `%2520` and break a file that currently works.
 */
export function encodeAttachmentUrl(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/ /g, '%20')
    .replace(/"/g, '%22')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/\\/g, '%5C')
    .replace(/\^/g, '%5E')
    .replace(/`/g, '%60')
    .replace(/\{/g, '%7B')
    .replace(/\|/g, '%7C')
    .replace(/\}/g, '%7D')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D');
}

export interface AttachmentRef {
  name: string;
  url: string;
}

/**
 * `[Attached File: name.ext (type)]` — the renderer's own pattern, widened to any filename.
 *
 * The name group deliberately allows PARENTHESES. It used to exclude them, so a perfectly ordinary
 * file called `Price List (v2).pdf` or `Invoice (1).pdf` did not match at all and the agent was told
 * no attachment had been sent — the same silent-failure shape as the space-in-filename bug. The type
 * is the LAST parenthesised group before `]`, which the lazy group plus the required trailing `)]`
 * pins down exactly.
 */
const MARKER = /\[Attached File:\s*([^\]]+?)\s*\(([^()]*)\)\]/gi;

/**
 * Pull `{ name, url }` pairs out of a message.
 *
 * Only `http(s)` URLs are returned: a marker whose next line is `Content preview:` is an inline file that
 * never left the browser, so there is nothing to stage and the model already has the text.
 */
export function parseAttachmentMarkers(text: string): AttachmentRef[] {
  const source = String(text || '');
  const out: AttachmentRef[] = [];
  const seen = new Set<string>();

  MARKER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKER.exec(source)) !== null) {
    const name = match[1].trim();
    // The URL belongs to THIS marker, so the search window ends at the next marker.
    const rest = source.slice(match.index + match[0].length);
    const next = rest.search(/\[Attached File:/i);
    const window = next === -1 ? rest : rest.slice(0, next);
    /**
     * THE URL RUNS TO THE END OF THE LINE, NOT TO THE FIRST SPACE.
     *
     * This was `(\S+)`, which stops at whitespace — and a WhatsApp photo is always called something
     * like `1795949429287_WhatsApp Image 2026-11-29 at 15.53.52.jpeg`. So the captured URL was
     * truncated at `…_WhatsApp`, the staged download 404'd, and the agent reported that the
     * attachment "never arrived" while the file was sitting in our own bucket. Every image sent from
     * WhatsApp was affected.
     */
    const urlMatch = window.match(/^[ \t]*URL:[ \t]*(\S.*?)[ \t]*$/im);
    if (!urlMatch) continue;
    const url = encodeAttachmentUrl(urlMatch[1].trim());
    if (!/^https?:\/\//i.test(url)) continue;
    const key = `${name}::${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, url });
  }

  return out;
}
