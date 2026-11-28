import { tool } from 'ai';
import { z } from 'zod';
import { SupabaseClient } from '@supabase/supabase-js';
import * as XLSX from 'xlsx';
import { importLeadsFromSpreadsheet, planImport, type ImportColumns } from '@/lib/leads/import-spreadsheet';

/**
 * TURN AN UPLOADED SPREADSHEET INTO LEADS THE REST OF THE PRODUCT CAN USE.
 *
 * WHY THIS TOOL EXISTS
 * "Here is my Excel, make a Meta custom audience from it" was not answerable. The Meta side was already
 * built — `meta_custom_audience_create` hashes the identifiers exactly as Meta requires — but the only
 * way to give it numbers was a tool argument, and an uploaded sheet reached the model as a 2,000
 * character text preview (for an .xlsx, binary noise, because a spreadsheet is a zip). A list of any
 * real size could not be passed as an argument at all.
 *
 * So the file is read HERE, on the server, from the URL the attachment carries, and the contacts are
 * written into the CRM as leads tagged with a list name. Everything downstream is then ordinary: the
 * Meta audience is built from that list by name, and it costs no model output no matter how many rows.
 *
 * THE DEFAULT IS A REHEARSAL
 * `dryRun` defaults to true, following the same rule as the data-write primitive: the tool reports
 * exactly what it would add and writes nothing until it is called again with `dryRun: false`. Importing
 * a thousand contacts into somebody's CRM is not something to do silently on the first call.
 *
 * WHAT IT WILL NOT DO
 * Guess at columns. If no phone or email column can be identified it says which columns it found and
 * asks, rather than importing a column of cities as phone numbers.
 */
const MAX_FETCH_BYTES = 12 * 1024 * 1024;

export function createLeadImportTools(supabase: SupabaseClient, userId: string) {
  /** Read a spreadsheet from a URL or from text the client pasted, and hand back its rows. */
  async function readRows(input: {
    url?: string;
    rawContent?: string;
    isBase64?: boolean;
    sheetName?: string;
  }): Promise<{ rows: Record<string, unknown>[]; sheetNames: string[]; sheet: string; sourceLabel: string }> {
    let buffer: Buffer | null = null;
    let sourceLabel = 'pasted contents';

    if (input.url) {
      const res = await fetch(String(input.url), { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`could not download that file (HTTP ${res.status})`);
      const arrayBuffer = await res.arrayBuffer();
      if (arrayBuffer.byteLength === 0) throw new Error('that file is empty');
      if (arrayBuffer.byteLength > MAX_FETCH_BYTES) {
        throw new Error(
          `that file is ${(arrayBuffer.byteLength / 1024 / 1024).toFixed(1)} MB, over the ` +
            `${MAX_FETCH_BYTES / 1024 / 1024} MB limit. Split it or send the phone numbers only.`,
        );
      }
      buffer = Buffer.from(arrayBuffer);
      sourceLabel = decodeURIComponent(String(input.url).split('/').pop() || 'spreadsheet').slice(0, 80);
    } else if (input.rawContent) {
      buffer = input.isBase64
        ? Buffer.from(String(input.rawContent), 'base64')
        : Buffer.from(String(input.rawContent), 'utf8');
    } else {
      throw new Error('give the file URL (the attachment URL) or its contents');
    }

    const workbook = XLSX.read(buffer, { type: 'buffer' });
    if (!workbook.SheetNames.length) throw new Error('that file has no sheets in it');
    const sheet = input.sheetName && workbook.SheetNames.includes(input.sheetName) ? input.sheetName : workbook.SheetNames[0];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets[sheet], { defval: '' });
    return { rows, sheetNames: workbook.SheetNames, sheet, sourceLabel };
  }

  return {
    import_leads_from_spreadsheet: tool({
      description:
        'Meta Ads / CRM: reads an uploaded spreadsheet (CSV, TSV or Excel) and adds the contacts to the CRM as leads ' +
        'tagged with a list name — handling the phone-number formatting, duplicate people and column detection. ' +
        'Use this whenever someone attaches a file of contacts and wants an audience, a Meta custom audience, a ' +
        'WhatsApp broadcast or a calling list out of it: import first, then build the audience from the list name. ' +
        'It writes nothing unless dryRun is false. It messages nobody and spends nothing.',
      inputSchema: z.object({
        url: z.string().optional().describe('The attachment URL (the URL line that came with the uploaded file)'),
        rawContent: z.string().optional().describe('Alternatively, the file contents as text or base64'),
        isBase64: z.boolean().default(false).describe('True when rawContent is base64 (an .xlsx pasted in)'),
        sheetName: z.string().optional().describe('Which sheet to read, when the workbook has several'),
        listName: z
          .string()
          .describe(
            'The list these contacts belong to, e.g. "Diwali buyers Oct-25". This becomes the audience name everywhere: ' +
              'the CRM tag, the Meta custom audience and the WhatsApp broadcast audience.',
          ),
        columns: z
          .object({
            name: z.string().optional(),
            phone: z.string().optional(),
            email: z.string().optional(),
          })
          .optional()
          .describe('Only when auto-detection picks the wrong columns — use the header names exactly as they appear'),
        countryCode: z.string().default('91').describe('Prefixed to numbers that arrive without one'),
        dryRun: z.boolean().default(true).describe('Report what would be added without writing. Set false only after the owner agrees.'),
      }),
      execute: async (input: any) => {
        try {
          const file = await readRows({
            url: input?.url,
            rawContent: input?.rawContent,
            isBase64: input?.isBase64 === true,
            sheetName: input?.sheetName,
          });

          const columns: ImportColumns = {
            ...(input?.columns?.name ? { name: String(input.columns.name) } : {}),
            ...(input?.columns?.phone ? { phone: String(input.columns.phone) } : {}),
            ...(input?.columns?.email ? { email: String(input.columns.email) } : {}),
          };

          const result = await importLeadsFromSpreadsheet(supabase, userId, file.rows, {
            listName: String(input?.listName ?? '').trim(),
            columns,
            countryCode: String(input?.countryCode ?? '91'),
            dryRun: input?.dryRun !== false,
            sourceLabel: file.sourceLabel,
          });

          // What the agent needs to say next, spelled out so it does not have to infer it.
          const next = result.dryRun
            ? `Rehearsal only. Say what will be added, and call again with dryRun: false to write it.`
            : `The list "${result.listName}" now exists in the CRM. Build the Meta audience from it with ` +
              `meta_custom_audience_create({ name: "<audience name>", source: "crm_leads", ` +
              `filters: { csvAudiences: ["${result.listName}"] } }) ` +
              '— note the filter goes INSIDE `filters`, or Meta receives the whole CRM instead of this list. ' +
              'That tool asks the owner to approve sending contact data to Meta.';

          return {
            success: result.ok,
            dryRun: result.dryRun,
            listName: result.listName,
            totalRows: result.totalRows,
            created: result.created,
            updated: result.updated,
            duplicatesInFile: result.duplicatesInFile,
            skippedNoContact: result.skippedNoContact,
            skippedNoPhone: result.skippedNoPhone,
            columnsUsed: result.columns,
            headers: result.headers,
            sheet: file.sheet,
            sheets: file.sheetNames,
            notes: result.notes,
            sample: result.sample,
            next,
            ...(result.error ? { error: result.error } : {}),
          };
        } catch (error: any) {
          return { success: false, error: String(error?.message ?? error) };
        }
      },
    }),

    preview_spreadsheet_columns: tool({
      description:
        'Meta Ads / CRM: reads an uploaded spreadsheet and reports ONLY its columns and a few sample rows, without ' +
        'importing anything. Use it when the file has unusual headers and you need to see them before deciding which ' +
        'column is the phone number.',
      inputSchema: z.object({
        url: z.string().optional().describe('The attachment URL'),
        rawContent: z.string().optional().describe('Alternatively, the file contents as text or base64'),
        isBase64: z.boolean().default(false),
      }),
      execute: async (input: any) => {
        try {
          const file = await readRows({
            url: input?.url,
            rawContent: input?.rawContent,
            isBase64: input?.isBase64 === true,
          });
          const plan = planImport(file.rows, {});
          return {
            success: true,
            sheet: file.sheet,
            sheets: file.sheetNames,
            totalRows: plan.totalRows,
            headers: plan.headers,
            detectedColumns: plan.columns,
            sampleRows: file.rows.slice(0, 5),
            usableContacts: plan.people.length,
            message:
              plan.columns.phone || plan.columns.email
                ? `${plan.totalRows} row(s); I read the phone from "${plan.columns.phone ?? '(none)'}" and the email from ` +
                  `"${plan.columns.email ?? '(none)'}". ${plan.people.length} look usable.`
                : `${plan.totalRows} row(s) but I cannot tell which column holds a phone number or email. ` +
                  `Columns: ${plan.headers.join(', ')}.`,
          };
        } catch (error: any) {
          return { success: false, error: String(error?.message ?? error) };
        }
      },
    }),
  };
}
