'use client';

/**
 * THE BROADCAST COMPOSER — one modal, and every way of choosing who gets it.
 *
 * WHY IT IS A MODAL
 * Creating a campaign used to expand a form twelve hundred lines tall inside the Broadcasts tab: the
 * page jumped, the list of campaigns disappeared behind the thing you were configuring, and on a
 * phone the launch button was several screens below the count. A campaign is one task, so it happens
 * in one place, over the page, with the number of recipients always visible at the bottom.
 *
 * WHY THERE ARE SO MANY WAYS TO PICK
 * "Upload a CSV" was the only path that worked reliably, and even that was a filter on a field the
 * owner cannot see. Real campaigns start from every kind of place: the leads from last week's Meta
 * campaign, the people who filled the instant form, a saved audience the team built, an imported
 * list, everyone in a pipeline stage, plus three numbers pasted from WhatsApp. So the builder offers
 * all of them, in one place, with counts, and lets them be combined ("any of these" or "all of
 * these"), narrowed by a search, and topped up with hand-added people and typed numbers.
 *
 * THE NUMBER IS THE TRUTH
 * Every count on this screen comes from `POST /api/whatsapp/broadcasts/preview`, which runs the same
 * resolver as the launch. The number under the Launch button is the number of people the campaign
 * will queue — not an estimate, not a second implementation.
 */
import * as React from 'react';
import {
  AlertTriangle,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Send,
  Users,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import WhatsAppLivePreview from '@/components/WhatsAppLivePreview';
import WhatsAppTemplateMediaPicker from '@/components/WhatsAppTemplateMediaPicker';
import { LEGACY_VARIABLE_DEFAULTS, TEMPLATE_VARIABLE_FIELDS } from '@/lib/whatsapp/template-variables';

/* ── shapes shared with the server ─────────────────────────────────────────────────────────────── */

type RuleKind = 'campaign' | 'form' | 'source' | 'stage' | 'csv' | 'property' | 'group';

interface Option {
  name: string;
  leads: number;
  reachable: number;
  kind: RuleKind;
  /** Lead-form ads carry the campaign and the form separately. */
  form?: string;
  campaign?: string;
  propertyId?: string;
  /** Pre-filter for the option list (lead-form ads are keyed "campaign → form"). */
  matchValue?: string;
}

interface Catalogue {
  totals?: { leads: number; reachable: number; capped: boolean };
  campaigns?: Option[];
  leadFormAds?: Option[];
  leadForms?: Option[];
  sources?: Option[];
  stages?: Option[];
  lists?: Option[];
  savedAudiences?: Option[];
  projects?: Option[];
  registrationForms?: { id: string; slug: string; title: string }[];
}

interface PreviewPerson {
  leadId: string | null;
  name: string;
  phone: string;
  rawPhone: string;
  source: string;
  campaign: string;
  form: string;
  stage: string;
  via: string;
}

interface PreviewResult {
  ok?: boolean;
  matched?: number;
  description?: string;
  summary?: string;
  notes?: string[];
  sample?: PreviewPerson[];
  skipped?: { duplicates: number; noPhone: number; optedOut: number; whatsappOff: number; excludedStage: number };
  manual?: number;
  picked?: number;
  capped?: boolean;
  error?: string;
}

interface SearchPerson {
  id: string;
  name: string;
  phone: string;
  rawPhone: string;
  email: string;
  source: string;
  campaign: string;
  stage: string;
  reachable: boolean;
  why: string;
}

interface ComposeProps {
  userId: string;
  templates: any[];
  onClose: () => void;
  onLaunched: () => void;
  /** Health banner data the page already fetched, so the composer does not re-ask Meta. */
  health?: any;
}

const SECTION_ORDER: { kind: RuleKind; title: string; hint: string }[] = [
  { kind: 'campaign', title: 'Meta campaigns & ads', hint: 'The campaign each lead came from' },
  { kind: 'form', title: 'Lead forms', hint: 'People who filled an instant form' },
  { kind: 'group', title: 'Saved audiences', hint: 'Audiences your team already built' },
  { kind: 'csv', title: 'Imported lists', hint: 'CSV uploads and registration forms' },
  { kind: 'stage', title: 'Pipeline stage', hint: 'Where each lead sits in your CRM' },
  { kind: 'source', title: 'Lead source', hint: 'Facebook Ads, portal, inbound call…' },
  { kind: 'property', title: 'Project interest', hint: 'The listing the lead asked about' },
];

/* ── small pieces ──────────────────────────────────────────────────────────────────────────────── */

const Chip = ({ children, onRemove }: { children: React.ReactNode; onRemove?: () => void }) => (
  <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[10px] font-bold text-indigo-800">
    {children}
    {onRemove && (
      <button type="button" onClick={onRemove} className="text-indigo-400 hover:text-indigo-800" aria-label="Remove">
        <X size={10} />
      </button>
    )}
  </span>
);

function Section({
  title,
  hint,
  count,
  open,
  onToggle,
  children,
}: {
  title: string;
  hint: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="border border-slate-200 rounded-xl overflow-hidden">
      <button
        type="button"
        onClick={onToggle}
        className="w-full flex items-center gap-2 px-3 py-2.5 bg-slate-50 hover:bg-slate-100 text-left"
      >
        {open ? <ChevronDown size={14} className="text-slate-400" /> : <ChevronRight size={14} className="text-slate-400" />}
        <span className="text-xs font-black text-slate-800 flex-1">{title}</span>
        {count > 0 && (
          <span className="rounded-full bg-indigo-600 text-white text-[10px] font-black px-2 py-0.5">{count}</span>
        )}
        <span className="text-[10px] text-slate-400 font-semibold hidden sm:block">{hint}</span>
      </button>
      {open && <div className="p-2.5 space-y-2 bg-white">{children}</div>}
    </div>
  );
}

/* ── the composer ──────────────────────────────────────────────────────────────────────────────── */

export default function BroadcastComposerModal({ userId, templates, onClose, onLaunched, health }: ComposeProps) {
  const [catalogue, setCatalogue] = React.useState<Catalogue | null>(null);
  const [loadingCatalogue, setLoadingCatalogue] = React.useState(true);
  const [catalogueError, setCatalogueError] = React.useState('');

  const [title, setTitle] = React.useState('');
  const [templateName, setTemplateName] = React.useState('');
  const [headerMediaUrl, setHeaderMediaUrl] = React.useState('');
  const [scheduledAt, setScheduledAt] = React.useState('');
  /**
   * What each template placeholder is filled with. This choice is now stored on the campaign
   * (migration 22) and read by the worker; before that it was collected here and thrown away, so a
   * template whose {{2}} was an offer went out with the project title in that slot on every message.
   */
  const [variableMappings, setVariableMappings] = React.useState<Record<string, string>>({});

  /** Picked values per rule kind. */
  const [picked, setPicked] = React.useState<Record<RuleKind, string[]>>({
    campaign: [],
    form: [],
    source: [],
    stage: [],
    csv: [],
    property: [],
    group: [],
  });
  const [match, setMatch] = React.useState<'all' | 'any'>('all');
  const [audienceSearch, setAudienceSearch] = React.useState('');
  const [manualText, setManualText] = React.useState('');
  const [pickedPeople, setPickedPeople] = React.useState<SearchPerson[]>([]);
  const [excludeStages, setExcludeStages] = React.useState<string[]>([]);
  const [skipOptedOut, setSkipOptedOut] = React.useState(true);
  const [skipWhatsappOff, setSkipWhatsappOff] = React.useState(true);

  const [openSection, setOpenSection] = React.useState<string>('campaign');
  const [optionFilter, setOptionFilter] = React.useState<Record<string, string>>({});

  const [peopleQuery, setPeopleQuery] = React.useState('');
  const [peopleResults, setPeopleResults] = React.useState<SearchPerson[]>([]);
  const [searchingPeople, setSearchingPeople] = React.useState(false);

  const [preview, setPreview] = React.useState<PreviewResult | null>(null);
  const [previewing, setPreviewing] = React.useState(false);
  const [launching, setLaunching] = React.useState(false);
  const [launchError, setLaunchError] = React.useState('');

  const manualNumbers = React.useMemo(
    () =>
      manualText
        .split(/[\s,;]+/)
        .map((value) => value.trim())
        .filter(Boolean),
    [manualText],
  );

  const audienceBody = React.useMemo(() => {
    const rules = (Object.keys(picked) as RuleKind[])
      .map((kind) => ({ kind, values: picked[kind] }))
      .filter((rule) => rule.values.length > 0);
    return {
      match,
      rules,
      search: audienceSearch.trim(),
      leadIds: pickedPeople.map((person) => person.id),
      manualNumbers,
      excludeStages,
      excludeOptedOut: skipOptedOut,
      excludeWhatsappOff: skipWhatsappOff,
    };
  }, [picked, match, audienceSearch, pickedPeople, manualNumbers, excludeStages, skipOptedOut, skipWhatsappOff]);

  /* the catalogue */
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoadingCatalogue(true);
      setCatalogueError('');
      try {
        const res = await fetch(`/api/whatsapp/broadcast-audiences${userId ? `?impersonate=${encodeURIComponent(userId)}` : ''}`, {
          cache: 'no-store',
        });
        const json = await res.json();
        if (cancelled) return;
        if (!res.ok || json?.ok === false) setCatalogueError(json?.error || `Could not load your audiences (${res.status}).`);
        else setCatalogue(json);
      } catch (error: any) {
        if (!cancelled) setCatalogueError(String(error?.message ?? error));
      } finally {
        if (!cancelled) setLoadingCatalogue(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  /* the count — recalculated whenever the audience changes, debounced */
  React.useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        setPreviewing(true);
        try {
          const res = await fetch('/api/whatsapp/broadcasts/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audience: audienceBody, impersonate: userId }),
          });
          const json = (await res.json()) as PreviewResult;
          if (cancelled) return;
          if (!res.ok || json?.ok === false) {
            setPreview({ ok: false, matched: 0, error: json?.error || `Could not count this audience (${res.status}).` });
          } else {
            setPreview(json);
          }
        } catch (error: any) {
          if (!cancelled) setPreview({ ok: false, matched: 0, error: String(error?.message ?? error) });
        } finally {
          if (!cancelled) setPreviewing(false);
        }
      })();
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [audienceBody, userId]);

  /* the person search */
  React.useEffect(() => {
    const query = peopleQuery.trim();
    if (query.length < 2) {
      setPeopleResults([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        setSearchingPeople(true);
        try {
          const res = await fetch(
            `/api/whatsapp/broadcast-audiences?q=${encodeURIComponent(query)}${userId ? `&impersonate=${encodeURIComponent(userId)}` : ''}`,
            { cache: 'no-store' },
          );
          const json = await res.json();
          if (!cancelled) setPeopleResults(Array.isArray(json?.results) ? json.results : []);
        } catch {
          if (!cancelled) setPeopleResults([]);
        } finally {
          if (!cancelled) setSearchingPeople(false);
        }
      })();
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [peopleQuery, userId]);

  const toggle = (kind: RuleKind, value: string) => {
    setPicked((current) => {
      const list = current[kind];
      return { ...current, [kind]: list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value] };
    });
  };

  const addPerson = (person: SearchPerson) => {
    setPickedPeople((current) => (current.some((entry) => entry.id === person.id) ? current : [...current, person]));
  };

  const matched = preview?.matched ?? 0;
  const headerType = React.useMemo(() => {
    const template = templates.find((entry) => entry.name === templateName);
    const header = (template?.components || []).find((component: any) => String(component.type).toUpperCase() === 'HEADER');
    const format = String(header?.format || '').toUpperCase();
    return format === 'IMAGE' || format === 'VIDEO' || format === 'DOCUMENT' ? format : null;
  }, [templates, templateName]);

  const bodyText = React.useMemo(() => {
    const template = templates.find((entry) => entry.name === templateName);
    const body = (template?.components || []).find((component: any) => String(component.type).toUpperCase() === 'BODY');
    return body?.text || 'Hello {{1}}, here is an update from {{3}}.';
  }, [templates, templateName]);

  /** The placeholders this template actually asks for, in order. */
  const placeholders = React.useMemo(() => {
    const found: number[] = [];
    const pattern = /\{\{(\d+)\}\}/g;
    let hit: RegExpExecArray | null = pattern.exec(bodyText);
    while (hit) {
      const value = Number(hit[1]);
      if (Number.isFinite(value)) found.push(value);
      hit = pattern.exec(bodyText);
    }
    return Array.from(new Set(found)).sort((a, b) => a - b);
  }, [bodyText]);

  const launch = async () => {
    setLaunchError('');
    if (!templateName) {
      setLaunchError('Pick the template first — that is the message people receive.');
      return;
    }
    if (!title.trim()) {
      setLaunchError('Give the campaign a name so you can recognise it in the list.');
      return;
    }
    if (matched === 0) {
      setLaunchError('This audience matches nobody. Nothing was launched.');
      return;
    }
    setLaunching(true);
    try {
      const res = await fetch('/api/whatsapp/broadcasts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(),
          templateName,
          headerMediaUrl: headerMediaUrl || undefined,
          scheduledAt: scheduledAt || undefined,
          variableMappings,
          audience: audienceBody,
          impersonateId: userId,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setLaunchError(json?.error || `Could not launch (${res.status}).`);
        return;
      }
      toast.success(json?.message || `Queued for ${json?.recipientsCount ?? matched} people.`);
      onLaunched();
      onClose();
    } catch (error: any) {
      setLaunchError(String(error?.message ?? error));
    } finally {
      setLaunching(false);
    }
  };

  const renderOptions = (kind: RuleKind, options: Option[] | undefined) => {
    const list = options ?? [];
    const filter = (optionFilter[kind] ?? '').toLowerCase();
    const shown = filter ? list.filter((option) => option.name.toLowerCase().includes(filter)) : list;
    if (!list.length) {
      return <p className="text-[11px] text-slate-400 font-semibold px-1">Nothing here yet.</p>;
    }
    return (
      <>
        {list.length > 6 && (
          <div className="relative">
            <Search size={12} className="absolute left-2 top-2 text-slate-400" />
            <input
              value={optionFilter[kind] ?? ''}
              onChange={(event) => setOptionFilter((current) => ({ ...current, [kind]: event.target.value }))}
              placeholder="Filter this list…"
              className="w-full pl-7 pr-2 py-1.5 text-[11px] rounded-lg border border-slate-200 outline-none focus:border-indigo-400"
            />
          </div>
        )}
        <div className="max-h-44 overflow-y-auto space-y-0.5">
          {shown.map((option) => {
            const checked = picked[kind].includes(option.name);
            return (
              <label
                key={option.name}
                className="flex items-center gap-2 px-1.5 py-1 rounded-lg hover:bg-slate-50 cursor-pointer select-none"
                title={option.name}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggle(kind, option.name)}
                  className="w-3.5 h-3.5 rounded text-indigo-600 shrink-0"
                />
                <span className="text-[11px] font-semibold text-slate-700 truncate flex-1">{option.name}</span>
                <span
                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full shrink-0 ${
                    option.reachable > 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'
                  }`}
                  title={`${option.leads} lead(s), ${option.reachable} can be messaged`}
                >
                  {option.reachable}/{option.leads}
                </span>
              </label>
            );
          })}
          {shown.length === 0 && <p className="text-[11px] text-slate-400 px-1">Nothing matches that filter.</p>}
        </div>
      </>
    );
  };

  const pickedCount = (Object.keys(picked) as RuleKind[]).reduce((sum, kind) => sum + picked[kind].length, 0);
  const skipped = preview?.skipped;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-0 sm:p-4" role="dialog" aria-modal="true">
      <div className="w-full sm:max-w-3xl h-full sm:h-auto sm:max-h-[92vh] bg-white sm:rounded-3xl shadow-2xl flex flex-col overflow-hidden">
        {/* header */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-start gap-3 shrink-0">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-black text-slate-900">New WhatsApp campaign</h2>
            <p className="text-xs text-slate-500 font-medium mt-0.5">
              Choose who gets it, pick the template, launch. The count is what will be sent.
            </p>
          </div>
          <button type="button" onClick={onClose} className="p-2 rounded-full hover:bg-slate-100 text-slate-500" aria-label="Close">
            <X size={18} />
          </button>
        </div>

        {health && health.ok === false && (
          <div className="mx-5 mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 shrink-0">
            <p className="text-[11px] font-black text-rose-800 flex items-center gap-1.5">
              <AlertTriangle size={12} /> This account cannot deliver right now
            </p>
            <ul className="mt-1 space-y-0.5">
              {health.blockers?.map((blocker: string, index: number) => (
                <li key={index} className="text-[11px] text-rose-700 font-semibold">
                  · {blocker}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* ── message first: it is the thing that has to exist ── */}
          <div className="space-y-2">
            <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">Campaign name (only you see it)</label>
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="e.g. Diwali offer — warm leads"
              className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-xs font-bold outline-none focus:border-indigo-400"
            />
            <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block pt-1">Template</label>
            <select
              value={templateName}
              onChange={(event) => {
                setTemplateName(event.target.value);
                setHeaderMediaUrl('');
              }}
              className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-xs font-bold outline-none cursor-pointer"
            >
              <option value="">Choose an approved template…</option>
              {templates
                .filter((template) => String(template.status).toUpperCase() === 'APPROVED')
                .map((template) => (
                  <option key={template.name} value={template.name}>
                    {template.name}
                  </option>
                ))}
            </select>
            {headerType && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 space-y-2">
                <p className="text-[10px] font-black uppercase tracking-wider text-emerald-900">
                  This template needs {headerType.toLowerCase()} media
                </p>
                <WhatsAppTemplateMediaPicker
                  headerType={headerType as any}
                  mediaUrl={headerMediaUrl}
                  onMediaSelect={(url: string) => setHeaderMediaUrl(url)}
                  userId={userId || undefined}
                />
              </div>
            )}
            {templateName && (
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
                <WhatsAppLivePreview
                  headerType={headerType === 'IMAGE' || headerType === 'VIDEO' || headerType === 'DOCUMENT' ? headerType : 'TEXT'}
                  headerMediaUrl={headerMediaUrl}
                  bodyText={bodyText}
                  sampleLeadName="Rahul Sharma"
                  samplePropertyTitle="your project"
                  sampleBusinessName="your business"
                />
                {placeholders.length > 0 && (
                  <div className="pt-1 space-y-1.5">
                    <p className="text-[10px] font-black uppercase tracking-wider text-slate-500">
                      What each blank in this template should say
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {placeholders.map((index) => (
                        <label key={index} className="flex items-center gap-1.5">
                          <span className="text-[10px] font-black text-indigo-700 bg-indigo-50 border border-indigo-200 rounded px-1.5 py-0.5 shrink-0">
                            {`{{${index}}}`}
                          </span>
                          <select
                            value={variableMappings[String(index)] ?? LEGACY_VARIABLE_DEFAULTS[String(index)] ?? 'business_name'}
                            onChange={(event) =>
                              setVariableMappings((current) => ({ ...current, [String(index)]: event.target.value }))
                            }
                            className="flex-1 min-w-0 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-semibold outline-none cursor-pointer"
                          >
                            {TEMPLATE_VARIABLE_FIELDS.map((field) => (
                              <option key={field.value} value={field.value}>
                                {field.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      ))}
                    </div>
                    <p className="text-[10px] text-slate-500 font-semibold">
                      Each person&apos;s own record fills the blank. A field that is empty falls back to your business
                      name, so the message never arrives with a gap.
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* ── audience ── */}
          <div className="space-y-2 pt-2 border-t border-slate-100">
            <div className="flex items-center justify-between">
              <label className="text-[10px] font-black uppercase tracking-wider text-slate-500">Who gets it</label>
              <div className="flex items-center gap-1 rounded-full bg-slate-100 p-0.5">
                {(['all', 'any'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setMatch(mode)}
                    className={`px-2.5 py-1 rounded-full text-[10px] font-black transition ${
                      match === mode ? 'bg-white shadow text-slate-900' : 'text-slate-500'
                    }`}
                    title={mode === 'all' ? 'A person must match every category you pick' : 'A person matching any one category is included'}
                  >
                    {mode === 'all' ? 'Must match all' : 'Match any'}
                  </button>
                ))}
              </div>
            </div>

            {loadingCatalogue ? (
              <div className="flex items-center gap-2 text-xs text-slate-400 font-semibold py-4">
                <Loader2 size={14} className="animate-spin" /> Reading your campaigns, lists and stages…
              </div>
            ) : catalogueError ? (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-700 font-semibold">
                {catalogueError}
              </div>
            ) : (
              <>
                {/* the picked rules, always visible so nobody loses track */}
                {pickedCount > 0 && (
                  <div className="flex flex-wrap gap-1 rounded-xl border border-slate-200 bg-slate-50 p-2">
                    {(Object.keys(picked) as RuleKind[]).map((kind) =>
                      picked[kind].map((value) => (
                        <Chip key={`${kind}:${value}`} onRemove={() => toggle(kind, value)}>
                          {value.length > 34 ? `${value.slice(0, 34)}…` : value}
                        </Chip>
                      )),
                    )}
                  </div>
                )}

                <Section
                  title="Meta campaigns & ads"
                  hint="The campaign each lead came from"
                  count={picked.campaign.length}
                  open={openSection === 'campaign'}
                  onToggle={() => setOpenSection(openSection === 'campaign' ? '' : 'campaign')}
                >
                  {renderOptions('campaign', catalogue?.campaigns)}
                  {(catalogue?.leadFormAds?.length ?? 0) > 0 && (
                    <div className="pt-2 border-t border-slate-100">
                      <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 px-1 pb-1">
                        Lead-form ads (kept separate — these came from an instant form)
                      </p>
                      {renderOptions(
                        'campaign',
                        (catalogue?.leadFormAds ?? []).map((option) => ({ ...option, name: option.name })),
                      )}
                    </div>
                  )}
                </Section>

                {SECTION_ORDER.filter((section) => section.kind !== 'campaign').map((section) => {
                  const options =
                    section.kind === 'form'
                      ? catalogue?.leadForms
                      : section.kind === 'group'
                        ? catalogue?.savedAudiences
                        : section.kind === 'csv'
                          ? [
                              ...(catalogue?.lists ?? []),
                              ...(catalogue?.registrationForms ?? []).map((form) => ({
                                name: form.slug,
                                leads: 0,
                                reachable: 0,
                                kind: 'csv' as RuleKind,
                              })),
                            ]
                          : section.kind === 'stage'
                            ? catalogue?.stages
                            : section.kind === 'source'
                              ? catalogue?.sources
                              : catalogue?.projects;
                  return (
                    <Section
                      key={section.kind}
                      title={section.title}
                      hint={section.hint}
                      count={picked[section.kind].length}
                      open={openSection === section.kind}
                      onToggle={() => setOpenSection(openSection === section.kind ? '' : section.kind)}
                    >
                      {renderOptions(section.kind, options)}
                    </Section>
                  );
                })}

                {/* narrow by search */}
                <div className="pt-1">
                  <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">
                    Narrow to a name or number
                  </label>
                  <div className="relative mt-1">
                    <Search size={13} className="absolute left-2.5 top-2.5 text-slate-400" />
                    <input
                      value={audienceSearch}
                      onChange={(event) => setAudienceSearch(event.target.value)}
                      placeholder="Optional: only people whose name, email or number contains…"
                      className="w-full pl-8 pr-2 py-2 text-[11px] rounded-xl border border-slate-200 outline-none focus:border-indigo-400"
                    />
                  </div>
                </div>

                {/* add individual people */}
                <div className="pt-1">
                  <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">
                    Add one person by name or number
                  </label>
                  <div className="relative mt-1">
                    <Search size={13} className="absolute left-2.5 top-2.5 text-slate-400" />
                    <input
                      value={peopleQuery}
                      onChange={(event) => setPeopleQuery(event.target.value)}
                      placeholder="Search your CRM, then add the exact person…"
                      className="w-full pl-8 pr-2 py-2 text-[11px] rounded-xl border border-slate-200 outline-none focus:border-indigo-400"
                    />
                    {searchingPeople && <Loader2 size={12} className="absolute right-2.5 top-2.5 animate-spin text-slate-400" />}
                  </div>
                  {peopleResults.length > 0 && (
                    <div className="mt-1 max-h-40 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100">
                      {peopleResults.map((person) => (
                        <button
                          key={person.id}
                          type="button"
                          onClick={() => addPerson(person)}
                          disabled={pickedPeople.some((entry) => entry.id === person.id)}
                          className="w-full text-left px-2.5 py-1.5 hover:bg-slate-50 disabled:opacity-50 flex items-center gap-2"
                        >
                          <Plus size={11} className="text-indigo-600 shrink-0" />
                          <span className="text-[11px] font-bold text-slate-800 truncate flex-1">{person.name}</span>
                          <span className="text-[10px] text-slate-500">{person.rawPhone || person.phone || 'no number'}</span>
                          {!person.reachable && (
                            <span className="text-[9px] font-bold text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded">{person.why}</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                  {pickedPeople.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {pickedPeople.map((person) => (
                        <Chip
                          key={person.id}
                          onRemove={() => setPickedPeople((current) => current.filter((entry) => entry.id !== person.id))}
                        >
                          {person.name}
                        </Chip>
                      ))}
                    </div>
                  )}
                </div>

                {/* typed numbers */}
                <div className="pt-1">
                  <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">
                    Or type / paste numbers
                  </label>
                  <textarea
                    value={manualText}
                    onChange={(event) => setManualText(event.target.value)}
                    rows={2}
                    placeholder="9876543210, +919876543211 — one per line or comma separated"
                    className="w-full mt-1 rounded-xl border border-slate-200 px-2.5 py-2 text-[11px] outline-none focus:border-indigo-400"
                  />
                  {manualNumbers.length > 0 && (
                    <p className="text-[10px] text-slate-500 font-semibold mt-0.5">
                      {manualNumbers.length} number{manualNumbers.length === 1 ? '' : 's'} read — duplicates of people already in
                      the audience are merged.
                    </p>
                  )}
                </div>

                {/* exclusions */}
                <div className="pt-1 rounded-xl border border-slate-200 bg-slate-50 p-2.5 space-y-1.5">
                  <p className="text-[10px] font-black uppercase tracking-wider text-slate-500">Leave out</p>
                  <div className="flex flex-wrap gap-3">
                    <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700">
                      <input type="checkbox" checked={skipOptedOut} onChange={(event) => setSkipOptedOut(event.target.checked)} className="w-3.5 h-3.5 rounded" />
                      people who opted out
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700">
                      <input type="checkbox" checked={skipWhatsappOff} onChange={(event) => setSkipWhatsappOff(event.target.checked)} className="w-3.5 h-3.5 rounded" />
                      people with WhatsApp switched off
                    </label>
                  </div>
                  {(catalogue?.stages?.length ?? 0) > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {catalogue!.stages!.slice(0, 14).map((stage) => {
                        const on = excludeStages.includes(stage.name);
                        return (
                          <button
                            key={stage.name}
                            type="button"
                            onClick={() =>
                              setExcludeStages((current) =>
                                on ? current.filter((entry) => entry !== stage.name) : [...current, stage.name],
                              )
                            }
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold border transition ${
                              on ? 'bg-rose-600 border-rose-600 text-white' : 'bg-white border-slate-200 text-slate-600'
                            }`}
                            title="Exclude this stage from the audience"
                          >
                            {stage.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* ── when ── */}
          <div className="pt-2 border-t border-slate-100 space-y-2">
            <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 block">
              When (leave empty to send now)
            </label>
            <input
              type="datetime-local"
              value={scheduledAt}
              onChange={(event) => setScheduledAt(event.target.value)}
              className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-xs font-bold outline-none"
            />
          </div>

          {/* ── the number ── */}
          <div className="rounded-2xl bg-slate-900 text-white p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-black uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                <Users size={13} className="text-emerald-400" /> Who this reaches
              </span>
              <button
                type="button"
                onClick={() => setPreviewing(true)}
                className="text-[10px] font-bold text-slate-400 hover:text-white flex items-center gap-1"
                title="The count recalculates automatically"
              >
                <RefreshCw size={11} className={previewing ? 'animate-spin' : ''} /> recount
              </button>
            </div>
            {preview?.error ? (
              <p className="text-[11px] font-semibold text-rose-300">{preview.error}</p>
            ) : previewing && !preview ? (
              <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
                <Loader2 size={12} className="animate-spin" /> counting…
              </p>
            ) : (
              <>
                <div className="flex items-baseline gap-2">
                  <span className="text-3xl font-black text-emerald-400 tabular-nums">{matched.toLocaleString()}</span>
                  <span className="text-xs font-bold text-slate-300">
                    {matched === 1 ? 'person' : 'people'} will be messaged
                  </span>
                  {previewing && <Loader2 size={12} className="animate-spin text-slate-500" />}
                </div>
                <p className="text-[10px] font-semibold text-slate-400">{preview?.description || 'everyone you can reach'}</p>
                <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
                  {!!skipped?.duplicates && (
                    <span className="rounded-full bg-slate-800 px-2 py-0.5 text-slate-300">
                      {skipped.duplicates} duplicate number{skipped.duplicates === 1 ? '' : 's'} merged
                    </span>
                  )}
                  {!!skipped?.noPhone && (
                    <span className="rounded-full bg-amber-950/60 px-2 py-0.5 text-amber-300">{skipped.noPhone} without a number</span>
                  )}
                  {!!skipped?.optedOut && (
                    <span className="rounded-full bg-slate-800 px-2 py-0.5 text-slate-300">{skipped.optedOut} opted out</span>
                  )}
                  {!!skipped?.whatsappOff && (
                    <span className="rounded-full bg-slate-800 px-2 py-0.5 text-slate-300">{skipped.whatsappOff} WhatsApp off</span>
                  )}
                  {!!skipped?.excludedStage && (
                    <span className="rounded-full bg-slate-800 px-2 py-0.5 text-slate-300">{skipped.excludedStage} in an excluded stage</span>
                  )}
                  {!!preview?.manual && (
                    <span className="rounded-full bg-indigo-900/70 px-2 py-0.5 text-indigo-200">{preview.manual} typed in</span>
                  )}
                </div>
                {(preview?.notes ?? []).map((note, index) => (
                  <p key={index} className="text-[10px] font-semibold text-amber-300">
                    {note}
                  </p>
                ))}
                {(preview?.sample?.length ?? 0) > 0 && (
                  <details className="pt-1">
                    <summary className="text-[10px] font-bold text-slate-400 cursor-pointer hover:text-white">
                      See a few of them ({preview!.sample!.length})
                    </summary>
                    <ul className="mt-1 space-y-0.5 max-h-32 overflow-y-auto">
                      {preview!.sample!.map((person, index) => (
                        <li key={`${person.leadId ?? person.phone}-${index}`} className="text-[10px] text-slate-300 flex gap-2">
                          <span className="truncate flex-1">{person.name}</span>
                          <span className="tabular-nums text-slate-400">{person.phone}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
          </div>

          {launchError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] font-semibold text-rose-700">
              {launchError}
            </div>
          )}
        </div>

        {/* footer */}
        <div className="px-5 py-3 border-t border-slate-100 bg-white flex items-center gap-2 shrink-0">
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-black text-slate-800 truncate">
              {matched > 0 ? `${matched.toLocaleString()} ${matched === 1 ? 'person' : 'people'}` : 'Nobody yet'}
              {templateName ? ` · ${templateName}` : ' · pick a template'}
            </p>
            <p className="text-[10px] text-slate-500 truncate">{scheduledAt ? `Scheduled for ${scheduledAt}` : 'Sends immediately'}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-2 rounded-full text-xs font-bold text-slate-600 hover:bg-slate-100"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void launch()}
            disabled={launching || matched === 0 || !templateName || !title.trim()}
            className="px-4 py-2 rounded-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-black flex items-center gap-1.5"
          >
            {launching ? <Loader2 size={13} className="animate-spin" /> : scheduledAt ? <CheckCheck size={13} /> : <Send size={13} />}
            {scheduledAt ? 'Schedule' : 'Launch'} to {matched.toLocaleString()}
          </button>
        </div>
      </div>
    </div>
  );
}
