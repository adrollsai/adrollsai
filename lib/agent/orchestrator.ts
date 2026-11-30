import { SupabaseClient } from '@supabase/supabase-js';
import { createSandboxTools } from './tools/sandbox_tools';
import { createNobogentAppMcpTools } from './mcp/nobogent_app_mcp';
import { create24fpsMotionTools } from './tools/mcp_24fps';
import { createMetaAdsMcpTools } from './mcp/meta-ads-mcp';
import { createMetaGraphTools } from './mcp/meta-graph';
import { createMetaOfficialMcpTools } from './mcp/meta-official-mcp';
import { createDeepSeekSearchTools } from './tools/deepseek_search';
import { createWebFetchMcpTools } from './mcp/web-fetch-mcp';
import { createFileManagerTools } from './tools/file_manager';
import { createHumanApprovalTool } from './tools/human_approval';
import { createSchedulerTools } from './tools/scheduler';
import { createVercelMcpTools } from './mcp/vercel-mcp';
import { createSupabaseMcpTools } from './mcp/supabase-mcp';
import { createVideoVisionTools } from './tools/video_vision';
import { createMediaStudioTools } from './tools/media_studio';
import { createCompositionTools } from './tools/composition';
import { createAdVideoTool } from './tools/ad_video';
import { createRoutineTools } from './tools/routine';
import { createRegisteredVoiceTools } from './tools/voice';
import { createComposedAdTools } from './tools/ads';
import { createAdLaunchpadTools } from './tools/ad-launchpad';
import { createPipelineTools } from './tools/pipeline';
import { createCallingCampaignTools } from './tools/calling';
import { createCatalogueTools } from './tools/catalogue';
import { createDataQueryTools } from './tools/data-query';
import { createDataWriteTools } from './tools/data-write';
import { createAccountTools } from './tools/accounts';
import { createHttpTools } from './tools/http';
import { createReferenceCreativeTools } from './tools/reference_creatives';
import { createReferenceBankTools } from './tools/reference_bank';
import { createReferenceSearchTools } from './tools/reference_search';
import { createAdCreativeTools } from './tools/ad_creative';
import { createBusinessPlanTools } from './tools/business_plan';
import { getAgentModel } from './deepseek';
import { renderSkillMandate, requiredSkillsFor } from './creative/skill-routing';
import { createSkillTools, formatSkillCatalogue } from './tools/skills';
import { createScrapeTools } from './tools/skills/scrape';
import { createPublishingTools } from './tools/publishing';
import { createSiteTools } from './tools/sites';
import { createPlaybookTools } from './tools/playbook';
import { createRegistrationFormTools } from './tools/registration-forms';
import { createLeadImportTools } from './tools/leads-import';
import { createRecipeTools } from './tools/recipes';
import { createNotificationTools } from './tools/notifications';
import { createReportingTools } from './tools/reporting';
import { createAutomationTools } from './tools/automation';
import { createFlowAuthoringTools } from './tools/flows';
import { createAudienceTools } from './tools/audiences';
import { createMessagingTools } from './tools/messaging';
import { createCrmWriteTools } from './tools/crm-writes';
import { createPageEditTools } from './tools/page-edit';
import { createPageAuthoringTools } from './tools/pages';
import { createProductMediaTools } from './tools/product-media';
import { createVideoSkillTools } from './tools/video-skill';
import { createReverseSkillTools } from './tools/reverse-skill';
import { ALL_GROUPS, type ToolGroup } from './tool-groups';
import { buildSystemPrompt } from './engine/prompt';
import { preflightPromptSection } from './preflight';
import { applyReviewGate, supabaseApprovalStore } from './review-gate';

export interface AgentContextOptions {
  /** Harness runs: offer only the groups common work needs, so the prompt is not 27k tokens. */
  lean?: boolean;
  operatorUserId?: string;
  /**
   * The harness session this turn belongs to, when there is one.
   *
   * Recorded on any approval the turn raises (`request_human_approval`), because an
   * approval is pending FOR A CONVERSATION: without this the sidebar cannot put the
   * "waiting for you" dot on the right session tile, and `agent_events` has no
   * session column to recover it from later.
   */
  sessionId?: string;
  /** Recent conversation text, used to pick which tool groups a turn needs. */
  intentText?: string;
  /** Force an exact group list (tests, audit scripts, the generic MCP endpoint). */
  forceGroups?: ToolGroup[];
  /**
   * Tenant data this caller already read (see loadTenantContext).
   *
   * A PREFETCH, not a cache: the caller starts the read before it knows what it
   * will ask, and hands the result over here so the two round trips are not on
   * the path to the first token. Nothing is kept between requests — the tool
   * closures capture a request-scoped Supabase client, so a shared context would
   * run under somebody else's (or an expired) JWT.
   */
  prefetched?: TenantContext;
}

/** The tenant-shaped half of the agent context: who they are, and what they taught it. */
export interface TenantContext {
  profile: any | null;
  skillCatalogue: string;
}

/**
 * Read the two things about a tenant that do not depend on the conversation.
 *
 * Split out so a caller can start it early: `createAgentContext` needs the
 * conversation text to pick tool groups, but it does not need it to read the
 * profile. In the streaming route this is started straight after auth and is
 * already resolved by the time the prompt is assembled.
 *
 * Deliberately NOT memoised. Caching it would survive the request, and the tool
 * closures built afterwards hold this request's client and JWT.
 */
export async function loadTenantContext(
  supabase: SupabaseClient,
  userId: string
): Promise<TenantContext> {
  const [profileResult, skillCatalogue] = await Promise.all([
    supabase
      .from('profiles')
      .select(`
        business_name, mission_statement, custom_prompt, currency, business_info, industry, timezone,
        role, email, ad_account_id, logo_url, brand_color, contact_number, address,
        business_landing_hero_title, business_landing_hero_subtitle
      `)
      .eq('id', userId)
      .maybeSingle(),
    (async () => {
      try {
        const { data: skillRows } = await supabase
          .from('agent_skills')
          .select('name, description')
          .eq('user_id', userId)
          .eq('enabled', true)
          .order('updated_at', { ascending: false })
          .limit(40);
        return skillRows?.length ? formatSkillCatalogue(skillRows as any) : '';
      } catch {
        return ''; /* skills are optional */
      }
    })(),
  ]);

  return { profile: profileResult.data ?? null, skillCatalogue };
}

/**
 * Tell the model what time it is, in the business's own timezone.
 *
 * The prompt named the timezone three times but never gave a date, so "how many leads did I get
 * TODAY?" could not be answered directly: measured, the agent spent eight steps and thirteen tool
 * calls fetching rows to infer the current date from the newest lead, then still answered "today"
 * loosely. A date filter needs two facts the model cannot know on its own — now, and in which zone —
 * and both are one string. Pure, so a gate can pin it.
 */
export function renderNowBlock(timezone?: string | null): string {
  const tz = String(timezone || '').trim();
  const zone = tz || 'UTC';
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: zone,
  };
  let stamp: string;
  let label = `${zone}${tz ? '' : ' — this account has no timezone set, so UTC is used; say so if a time matters'}`;
  try {
    stamp = new Intl.DateTimeFormat('en-GB', options).format(new Date());
  } catch {
    label = 'UTC — this account has no valid timezone set, so UTC is used';
    stamp = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(new Date());
  }
  return (
    `RIGHT NOW: ${stamp} (${label}).\n` +
    `"Today" means since 00:00 in that timezone, "this week" since Monday 00:00, "this month" since the 1st. ` +
    `You already know the date: never ask the owner for it, and never read rows to infer it. ` +
    `A time-bounded question is one filter — created_at gte <the local start of that period, as an ISO timestamp> ` +
    `— not a list of rows to inspect.`
  );
}

export async function createAgentContext(
  supabase: SupabaseClient,
  userId: string,
  operatorUserIdOrOpts?: string | AgentContextOptions
) {
  const opts: AgentContextOptions =
    typeof operatorUserIdOrOpts === 'string'
      ? { operatorUserId: operatorUserIdOrOpts }
      : operatorUserIdOrOpts || {};
  const operatorUserId = opts.operatorUserId;

  // Who the tenant is, and what it has taught the agent. Either the caller
  // already read this (and started it early), or we read both in one go here —
  // the reads are independent of each other, so they never queue.
  const tenant = opts.prefetched ?? (await loadTenantContext(supabase, userId));
  const profile = tenant.profile;

  // If operator is specified, check if operator is super_admin
  let isSuperAdmin = profile?.role === 'super_admin' || profile?.email === 'rchopra489@gmail.com';
  let isImpersonating = false;

  if (operatorUserId && operatorUserId !== userId) {
    const { data: opProfile } = await supabase
      .from('profiles')
      .select('role, email')
      .eq('id', operatorUserId)
      .maybeSingle();
    if (opProfile?.role === 'super_admin' || opProfile?.email === 'rchopra489@gmail.com') {
      isSuperAdmin = true;
      isImpersonating = true;
    }
  }

  // The hand-rolled Meta suite is only used for its end-to-end lead-gen
  // launcher; its list/insights/create tools are superseded by the fuller
  // meta_graph_* suite, and registering both would make the agent choose
  // between duplicate tools with different behaviour.
  //
  // Built only when this turn actually got the meta group (below): it used to be
  // constructed on every single turn and then have one tool taken out of it,
  // which is a whole MCP suite's worth of schemas built and thrown away before
  // the first token.

  /**
   * EVERY GROUP, ALWAYS — the regex router is gone.
   *
   * What replaced `selectToolGroups(opts.intentText)`: nothing. The router matched phrases against
   * capability groups, and it was wrong in both directions — "hello" pulled 78 tools / 32k tokens of
   * schemas, while "make a 30 second video" matched the sandbox and loaded NOT ONE video tool, and
   * "greeting" pulled the whole automation suite. A model that has to be told which of its own tools
   * it owns has already lost; the v3 engine sidesteps the question by having eight.
   *
   * This function now serves SCRIPTS ONLY (60 of them build tools through it to test business logic).
   * A script wants the tool it is testing to be present, so all of them are. The MODEL never receives
   * this map: the chat route, the worker and the WhatsApp bot all run lib/agent/engine/.
   *
   * `opts.forceGroups` is still honoured so a caller can narrow deliberately, but nothing narrows by
   * accident any more.
   */
  const selection = { groups: opts.forceGroups ?? ALL_GROUPS, reasons: ['v3: all groups, no router'] };
  const active = new Set<ToolGroup>(selection.groups);
  const has = (g: ToolGroup) => active.has(g);

  const metaLegacy: Record<string, any> | null = has('meta')
    ? (createMetaAdsMcpTools(supabase, userId) as Record<string, any>)
    : null;

  // Registered Modular MCP Tool Suites — only the selected groups are built, so
  // a turn never pays for schemas it cannot use.
  const tools: Record<string, any> = {
    // Core, always on: the business's own API, local files, approval,
    // delegation, and the super-admin infrastructure suites.
    ...createNobogentAppMcpTools(supabase, userId),
    ...createFileManagerTools(supabase, userId),
    ...createHumanApprovalTool(supabase, userId, opts.sessionId),
    // `spawn_dynamic_subagent` is deliberately NOT registered. It let the model invent a persona and
    // a system prompt at runtime, gave it no tools, no step cap and no cost cap, and never added its
    // tokens to the usage meter — so it was an unbounded, unbilled model call available on every
    // turn. No measured session ever used it. Removing a capability nobody calls costs nothing;
    // leaving it is an open tap.
    ...(isSuperAdmin ? createVercelMcpTools(true) : {}),
    ...(isSuperAdmin ? createSupabaseMcpTools(supabase, true) : {}),
    ...(has('sandbox') ? createSandboxTools(supabase, userId) : {}),
    ...(has('media') ? createMediaStudioTools(supabase, userId) : {}),
    ...(has('media') ? createAdVideoTool(supabase, userId) : {}),
    // plan_video: the video skill's whole contract (readability, the 0.5 s lead-in, the
    // credit model) as something the agent must pass BEFORE promising a film. Purely a
    // validation and quote — it spends nothing and renders nothing.
    ...(has('media') ? createVideoSkillTools() : {}),
    // reverse_plan: a MEASURED reference video -> an editable rebuild, the spec, and the
    // questions a human must answer. Pure; the measurement half is a sandbox adapter and
    // deliberately not reachable from a tool until it can be proven against a real sandbox.
    ...(has('media') ? createReverseSkillTools() : {}),
    // Composition sits on top of the media primitives: it applies the business's
    // recipe (what a good artefact looks like, and the degraded path when the
    // ideal is not achievable) so the agent composes rather than being sequenced.
    ...(has('media') ? createCompositionTools(supabase, userId) : {}),
    ...(has('media') ? createReferenceCreativeTools(supabase, userId) : {}),
    // The curated bank: measured videos and creatives we trust, with the media rules attached.
    // It is the standard the artefact is judged against, not a menu of styles.
    ...(has('media') ? createReferenceBankTools(supabase, userId) : {}),
    // Real, licensed reference creatives from the open web — re-hosted on our own storage so a
    // generator receives a URL that cannot 404.
    ...(has('media') ? createReferenceSearchTools(supabase, userId) : {}),
    // The planner: reads the business's real state and decides what work is worth doing. Present on every turn,
    // because a request that needs it must never fail because a group was not selected.
    ...createBusinessPlanTools(supabase, userId, await getAgentModel({})),
    // The default ad system: a brief becomes an angle, copy, a complete image prompt, a pixel layout and a
    // checklist. It is what makes an ad convert when no reference was passed AND when a search came back empty.
    ...(has('media') ? createAdCreativeTools(supabase, userId) : {}),
    // Business-uploaded skills: always on, because any task might fall inside one.
    ...createSkillTools(supabase, userId),
    ...(has('media') ? create24fpsMotionTools() : {}),
    ...(has('publishing') ? createPublishingTools(supabase, userId) : {}),
    ...(has('sites') ? createSiteTools(supabase, userId) : {}),
    // Generating a landing page, which `sites` alone only knew how to PUBLISH. The page
    // is composed from facts the owner supplied and emitted with editable sections, so
    // the page editor can then change one section without regenerating the rest.
    ...(has('sites') ? createPageAuthoringTools(supabase, userId) : {}),
    // Section-level editing of a LIVE page: read the sections, replace one, prove nothing else
    // moved. Publishing was a tool and changing one phone number was not, so "fix the footer"
    // meant regenerating the page — and re-picking the hero image along with it.
    ...(has('sites') ? createPageEditTools(supabase, userId) : {}),
    // Playbook is always available: it is how the CEO reads its own decisions and
    // how the user changes behaviour in plain language. Not feature-gated.
    ...createPlaybookTools(supabase, userId),
    // Registration forms: read-only, always on, because a page or a CTA that is meant to collect
    // sign-ups must be pointed at the form the owner actually built instead of an invented one.
    ...createRegistrationFormTools(supabase, userId),
    // A SPREADSHEET OF CONTACTS BECOMES A LIST THE REST OF THE PRODUCT CAN USE.
    //
    // "Here is my Excel — make a Meta custom audience out of it" was not answerable: the Meta tool
    // existed, but the only way to give it numbers was a tool argument, while an uploaded .xlsx reached
    // the model as a 2,000-character text preview of a zip file. This reads the file on the server and
    // writes real leads tagged with a list name, so the audience, the broadcast and the calling list are
    // all built from data rather than from a model's output.
    ...createLeadImportTools(supabase, userId),
    // A product's own photos, footage and documents. Always available: "make a creative for
    // this product" should reach the real thing rather than inventing imagery.
    ...createProductMediaTools(supabase, userId),
    // WRITING the catalogue. Search was covered and writing was not - `add_catalog_offering` existed in a module
    // that was never registered, and was wrong about the schema on top of that (`location`/`category` instead of
    // `address`/`property_type`). "Add my new project to the catalogue" had no path at all.
    ...createCatalogueTools(supabase, userId),
    // THE READ PRIMITIVE, always available.
    //
    // The reporting tools answer the questions someone thought of in advance. Measured cost of that: asked
    // "how many of MY leads have never been contacted", the agent called the ORG-wide report, found the CRM
    // search truncated at 100 rows, ran ELEVEN find_tools searches for an account-scoped count, and answered
    // from the calling queue with a scope disclaimer. One exact count over the caller's own rows replaces all
    // of that — and the scope is decided here, by role, never by a user_id the model supplies.
    ...createDataQueryTools(supabase, userId),
    // THE ACCOUNT DIRECTORY. Asked for "GNR Homes' leads from its latest campaign", the agent answered
    // that it could not find the account: GNR HOMES is an independent client (no parent, no agency), so
    // it is not in the caller's subtree, and there was no way to look an account up by NAME or to point
    // a read at it. For a super admin that is simply wrong — this is how "any account" works.
    ...createAccountTools(supabase, userId),
    // THE WRITE PRIMITIVE: the same tables, the same scope rules, and a dry run unless it is told
    // otherwise. Narrow tools (crm_update_lead_stage, add_catalog_offering) stay the default for the
    // single-row case; this is for the operation the owner actually described.
    ...createDataWriteTools(supabase, userId),
    // THE HTTP PRIMITIVE: any https API, so "send this to our own system" is answerable. Reads are
    // free, writes are gated, private addresses are refused.
    ...createHttpTools(supabase, userId),
    ...(has('ops') ? createNotificationTools(supabase, userId) : {}),
    ...(has('ops') ? createSchedulerTools(supabase, userId) : {}),
    ...(has('reporting') ? createReportingTools(supabase, userId) : {}),
    ...(has('automation') ? createAutomationTools(supabase, userId) : {}),
    // Audience groups and the campaign that uses them: the Audience Maker was a screen the agent
    // could not reach, so "make an audience of Diwali buyers and message them" was impossible
    // without the UI. Preview is free; the broadcast is gated.
    ...(has('automation') || has('meta') ? createAudienceTools(supabase, userId) : {}),
    // WhatsApp templates: the old tool rendered an HTML mock-up and reported success without
    // submitting anything. This submits to Meta and reports its verdict.
    ...(has('automation') ? createMessagingTools(supabase, userId) : {}),
    // The other half of the CRM: stage changes, edits, archiving, and gated deletion — each one
    // leaving a lead_history trail the UI's own writes never did.
    ...(has('automation') || has('reporting') ? createCrmWriteTools(supabase, userId) : {}),
    // Creating a flow, which `automation` alone only knew how to LIST. The agent could
    // describe a flow it was incapable of building, and answered "I cannot do that" to
    // a request it should have served.
    ...(has('automation') ? createFlowAuthoringTools(supabase, userId) : {}),
    // run_routine / run_one_off: starting the day, or one piece of it, on demand.
    ...(has('automation') || has('media') ? createRoutineTools(supabase, userId) : {}),
    // The default calling agent: which voice answers, in which language, whether new leads are
    // called automatically, and the script it speaks. `createVoiceTools` was written a long time ago
    // and NEVER registered here, so "change my calling voice" and "rewrite the calling script" were
    // answered as impossible. Only the registered subset is spread in - see REGISTERED_VOICE_TOOLS.
    ...(has('automation') || has('reporting') ? createRegisteredVoiceTools(supabase, userId) : {}),
    ...(has('recipes') ? createRecipeTools() : {}),
    ...(has('meta') ? createMetaOfficialMcpTools(supabase, userId) : {}),
    ...(has('meta') ? createMetaGraphTools(supabase, userId) : {}),
    // COMPOSED ADS, on top of the primitives above rather than instead of them: a launch goes through the same
    // campaign plan and processor the ads screen uses, and the raw Graph tools stay reachable for everything the
    // composed paths do not cover. The agent could only improvise a launch before, on a live ad account.
    ...(has('meta') ? createComposedAdTools(supabase, userId) : {}),
    // The ads launchpad as a conversation: the same questions the Ads tab asks, rendered as tappable
    // options in the chat, ending in the same launch input the composed tool takes.
    ...(has('meta') ? createAdLaunchpadTools(supabase, userId) : {}),
    // The boilerplates for every workflow this app does: one tool, driven by a data registry, so a
    // fresh session does not have to reinvent the question order each time.
    ...createPipelineTools(supabase, userId),
    // Calling campaigns: the UI's bulk dialer had no agent path at all, so "call my 400 Diwali leads" was answered
    // with one call or a pointer to the dashboard. Capped, gated, and stoppable without approval.
    ...(has('automation') || has('meta') ? createCallingCampaignTools(supabase, userId) : {}),
    ...(has('meta') && metaLegacy ? { meta_mcp_launch_leadgen_campaign: metaLegacy.meta_mcp_launch_leadgen_campaign } : {}),
    ...(has('research') ? createDeepSeekSearchTools() : {}),
    ...(has('research') ? createWebFetchMcpTools() : {}),
    // The scrape skill: a stored, versioned definition -> rows, with robots.txt,
    // per-host rate limits, an SSRF guard and an R2 cache behind it. It refuses
    // login walls and CAPTCHAs rather than working around them.
    ...(has('research') ? createScrapeTools(supabase, userId) : {}),
    ...(has('vision') ? createVideoVisionTools() : {}),
  };

  // The read started above, alongside the profile — this only collects it.
  // The read happened above, alongside the profile — this only collects it.
  const skillCatalogue = tenant.skillCatalogue;

  const impersonationNotice = isImpersonating ? `
CLIENT ACCOUNT IMPERSONATION ACTIVE:
- Operating inside and on behalf of client: "${profile?.business_name || 'Client'}" (User ID: ${userId}, Ad Account: ${profile?.ad_account_id || 'Connected'}).
- Only manage data, campaigns, leads, and assets belonging to "${profile?.business_name || 'Client'}".
` : '';

  // The prompt is assembled from the same group selection as the tools, so the
  // agent is never told about a tool it does not have (or vice versa).
  /**
   * THE V3 PROMPT, IN PLACE OF THE 741-LINE ONE.
   *
   * What was here assembled ~78,305 characters — about 19,500 tokens — on EVERY step, and a measured
   * creative turn carried 32,744-57,828 tokens of it per model call. It had grown a section at a time,
   * because adding a paragraph felt like fixing a bug; it ended up with 14 competing "START HERE"
   * mandates, four contradictory question rules and a 19,904-character media manual that loaded even
   * for "how many leads do I have".
   *
   * It is replaced by the same ~1,500-token prompt the v3 engine uses, so the model sees ONE set of
   * instructions no matter which entry point reached it. Everything domain-specific that used to live
   * here now lives in skills/ and map/ files, read on demand — which is the point: a rule needed one
   * turn in twenty should not be paid for on all twenty.
   *
   * This function survives for scripts (60 of them build tools through it). The MODEL no longer reaches
   * it: the chat route, the durable worker and the WhatsApp bot all run lib/agent/engine/.
   */
  const systemPrompt = buildSystemPrompt({
    businessName: profile?.business_name ?? null,
    timezone: profile?.timezone ?? null,
    disclaimer: impersonationNotice || null,
  });

  return {
    systemPrompt,
    // Nothing that spends money, reaches a customer or deletes data leaves this function
    // ungated. The wrapper is applied LAST so no suite can register a dangerous tool after
    // it — see lib/agent/review-gate.ts for why a prompt instruction was not enough.
    tools: applyReviewGate(tools, supabaseApprovalStore(supabase, userId, opts.sessionId)),
    targetProfile: profile,
    toolGroups: [...active],
    groupReasons: selection.reasons,
  };
}
