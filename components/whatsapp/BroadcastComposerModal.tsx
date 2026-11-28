'use client';

/**
 * THE BROADCAST COMPOSER — one modal, and every way of choosing who gets it.
 *
 * WHY IT IS A MODAL
 * Creating a campaign used to expand a form twelve hundred lines tall inside the Broadcasts tab: the
 * page jumped, the campaign list disappeared behind the thing being configured, and on a phone the
 * launch button was several screens below the count. A campaign is one task, so it happens in one
 * place, over the page.
 *
 * THE LAYOUT IS TWO COLUMNS BECAUSE THE TASK IS TWO QUESTIONS
 * Left: who gets it. Right: what they get. On a phone they stack, message first (there is no point
 * choosing an audience before knowing what will be sent). The count lives in the footer, always
 * visible, because it is the number the owner is deciding with.
 *
 * ABOVE EVERYTHING, INCLUDING THE BOTTOM BAR
 * The app's navigation is `fixed z-[70]` — the first version of this modal was `z-50` and its footer,
 * with the Launch button on it, sat underneath the nav bar. It now sits at `z-[120]`, and the panel is
 * a flex column: header and footer are fixed height, only the middle scrolls.
 *
 * THE NUMBER IS THE TRUTH
 * Every count comes from `POST /api/whatsapp/broadcasts/preview`, which runs the same resolver as the
 * launch. The number above the Launch button is the number of people the campaign will queue.
 */
import * as React from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Loader2,
  Plus,
  Search,
  Send,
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
  form?: string;
  campaign?: string;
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
  /** What the other match mode would reach, so a zero can explain itself. */
  alternate?: { match: 'any' | 'all'; matched: number } | null;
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
  health?: any;
}

const SECTION_TITLES: Record<RuleKind, string> = {
  campaign: 'Campaigns & ads',
  form: 'Sign-up forms',
  group: 'Saved audiences',
  csv: 'CSV lists',
  stage: 'Pipeline stage',
  source: 'Lead source',
  property: 'Project interest',
};

/** The kinds the builder offers as an include section, in the order they are shown. */
const INCLUDE_SECTIONS: RuleKind[] = ['group', 'csv', 'stage', 'source', 'form', 'property'];
/** The kinds that can be excluded. Stages have their own pill row, so they are not repeated here. */
const EXCLUDE_SECTIONS: RuleKind[] = ['campaign', 'csv', 'form', 'source', 'group'];

/* ── small pieces ──────────────────────────────────────────────────────────────────────────────── */

function Pill({ tone, children }: { tone: 'ink' | 'green' | 'amber' | 'slate'; children: React.ReactNode }) {
  const tones: Record<string, string> = {
    ink: 'bg-indigo-50 border-indigo-200 text-indigo-800',
    green: 'bg-emerald-50 border-emerald-200 text-emerald-700',
    amber: 'bg-amber-50 border-amber-200 text-amber-800',
    slate: 'bg-slate-100 border-slate-200 text-slate-600',
  };
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold ${tones[tone]}`}>
      {children}
    </span>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 flex items-baseline justify-between gap-2">
        <span className="text-[10px] font-black uppercase tracking-wider text-slate-500">{label}</span>
        {hint && <span className="text-[10px] font-semibold text-slate-400">{hint}</span>}
      </span>
      {children}
    </label>
  );
}

const inputClass =
  'w-full rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-800 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100';

/* ── the composer ──────────────────────────────────────────────────────────────────────────────── */

export default function BroadcastComposerModal({ userId, templates, onClose, onLaunched, health }: ComposeProps) {
  const [catalogue, setCatalogue] = React.useState<Catalogue | null>(null);
  const [loadingCatalogue, setLoadingCatalogue] = React.useState(true);
  const [catalogueError, setCatalogueError] = React.useState('');

  const [title, setTitle] = React.useState('');
  const [templateName, setTemplateName] = React.useState('');
  const [headerMediaUrl, setHeaderMediaUrl] = React.useState('');
  const [scheduledAt, setScheduledAt] = React.useState('');
  const [variableMappings, setVariableMappings] = React.useState<Record<string, string>>({});

  const [picked, setPicked] = React.useState<Record<RuleKind, string[]>>({
    campaign: [],
    form: [],
    source: [],
    stage: [],
    csv: [],
    property: [],
    group: [],
  });
  /** What to leave out. Kept apart from `picked` so an exclusion can never be read as an inclusion. */
  const [excluded, setExcluded] = React.useState<Record<RuleKind, string[]>>({
    campaign: [],
    form: [],
    source: [],
    stage: [],
    csv: [],
    property: [],
    group: [],
  });
  /**
   * 'any' by default, because that is what people mean when they tick three campaigns.
   *
   * 'all' stays available and is the right answer for "fresh leads FROM this campaign" — a person has
   * one campaign, so AND across two campaigns can only ever match nobody.
   */
  const [match, setMatch] = React.useState<'all' | 'any'>('any');
  const [audienceSearch, setAudienceSearch] = React.useState('');
  const [manualText, setManualText] = React.useState('');
  const [pickedPeople, setPickedPeople] = React.useState<SearchPerson[]>([]);
  const [excludeStages, setExcludeStages] = React.useState<string[]>([]);
  const [skipOptedOut, setSkipOptedOut] = React.useState(true);
  const [skipWhatsappOff, setSkipWhatsappOff] = React.useState(true);

  const [openSection, setOpenSection] = React.useState<string>('campaign');
  const [optionFilter, setOptionFilter] = React.useState<Record<string, string>>({});
  const [showSample, setShowSample] = React.useState(false);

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
    const excludeRules = (Object.keys(excluded) as RuleKind[])
      .map((kind) => ({ kind, values: excluded[kind] }))
      .filter((rule) => rule.values.length > 0);
    return {
      match,
      rules,
      excludeRules,
      search: audienceSearch.trim(),
      leadIds: pickedPeople.map((person) => person.id),
      manualNumbers,
      excludeStages,
      excludeOptedOut: skipOptedOut,
      excludeWhatsappOff: skipWhatsappOff,
    };
  }, [picked, excluded, match, audienceSearch, pickedPeople, manualNumbers, excludeStages, skipOptedOut, skipWhatsappOff]);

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

  /* the count */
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
          setPreview(
            !res.ok || json?.ok === false
              ? { ok: false, matched: 0, error: json?.error || `Could not count this audience (${res.status}).` }
              : json,
          );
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

  /* escape closes */
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const toggle = (kind: RuleKind, value: string) => {
    setPicked((current) => {
      const list = current[kind];
      return { ...current, [kind]: list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value] };
    });
  };

  /** Excluding something removes it from the include list, and the other way round: one field, one truth. */
  const toggleExclude = (kind: RuleKind, value: string) => {
    setExcluded((current) => {
      const list = current[kind];
      const next = list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
      return { ...current, [kind]: next };
    });
    setPicked((current) => ({ ...current, [kind]: current[kind].filter((entry) => entry !== value) }));
  };

  const headerType = React.useMemo(() => {
    const template = templates.find((entry) => entry.name === templateName);
    const header = (template?.components || []).find((component: any) => String(component.type).toUpperCase() === 'HEADER');
    const format = String(header?.format || '').toUpperCase();
    return format === 'IMAGE' || format === 'VIDEO' || format === 'DOCUMENT' ? format : null;
  }, [templates, templateName]);

  const bodyText = React.useMemo(() => {
    const template = templates.find((entry) => entry.name === templateName);
    const body = (template?.components || []).find((component: any) => String(component.type).toUpperCase() === 'BODY');
    return body?.text || '';
  }, [templates, templateName]);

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
    if (!templateName) return setLaunchError('Pick the template first — that is the message people receive.');
    if (!title.trim()) return setLaunchError('Give the campaign a name so you can find it in the list.');
    if ((preview?.matched ?? 0) === 0) return setLaunchError('This audience matches nobody. Nothing was launched.');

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
      toast.success(json?.message || `Queued for ${json?.recipientsCount ?? preview?.matched ?? 0} people.`);
      onLaunched();
      onClose();
    } catch (error: any) {
      setLaunchError(String(error?.message ?? error));
    } finally {
      setLaunching(false);
    }
  };

  const optionsFor = (kind: RuleKind): Option[] => {
    if (kind === 'campaign') return catalogue?.campaigns ?? [];
    if (kind === 'form') return catalogue?.leadForms ?? [];
    if (kind === 'group') return catalogue?.savedAudiences ?? [];
    if (kind === 'stage') return catalogue?.stages ?? [];
    if (kind === 'source') return catalogue?.sources ?? [];
    if (kind === 'property') return catalogue?.projects ?? [];
    return [
      ...(catalogue?.lists ?? []),
      ...(catalogue?.registrationForms ?? []).map((form) => ({
        name: form.slug,
        leads: 0,
        reachable: 0,
        kind: 'csv' as RuleKind,
      })),
    ];
  };

  /**
   * One option row. `mode` decides whether ticking it adds the value to the audience or removes it —
   * the same list, so a value can never be both included and excluded.
   */
  const renderOptions = (kind: RuleKind, options: Option[], emptyNote: string, mode: 'include' | 'exclude' = 'include') => {
    const source = mode === 'include' ? picked[kind] : excluded[kind];
    const filterKey = mode === 'include' ? kind : `exclude:${kind}`;
    const filter = (optionFilter[filterKey] ?? '').toLowerCase();
    const shown = filter ? options.filter((option) => option.name.toLowerCase().includes(filter)) : options;
    if (!options.length) return <p className="px-1 py-2 text-[11px] font-semibold text-slate-400">{emptyNote}</p>;
    return (
      <>
        {options.length > 5 && (
          <div className="relative">
            <Search size={12} className="absolute left-2 top-2 text-slate-400" />
            <input
              value={optionFilter[filterKey] ?? ''}
              onChange={(event) => setOptionFilter((current) => ({ ...current, [filterKey]: event.target.value }))}
              placeholder="Filter…"
              className="w-full rounded-md border border-slate-200 py-1 pl-6 pr-2 text-[11px] outline-none focus:border-indigo-400"
            />
          </div>
        )}
        <div className="max-h-40 space-y-px overflow-y-auto pr-0.5">
          {shown.map((option) => {
            const checked = source.includes(option.name);
            return (
              <label
                key={option.name}
                className={`flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 select-none ${
                  checked ? (mode === 'include' ? 'bg-indigo-50/70' : 'bg-rose-50') : 'hover:bg-slate-50'
                }`}
                title={option.name}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => (mode === 'include' ? toggle(kind, option.name) : toggleExclude(kind, option.name))}
                  className={`h-3.5 w-3.5 shrink-0 rounded ${mode === 'include' ? 'text-indigo-600' : 'text-rose-600'}`}
                />
                <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-slate-700">{option.name}</span>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                    option.reachable > 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-400'
                  }`}
                  title={`${option.leads} lead(s), ${option.reachable} can be messaged`}
                >
                  {option.reachable}/{option.leads}
                </span>
              </label>
            );
          })}
          {shown.length === 0 && <p className="px-1 py-2 text-[11px] text-slate-400">Nothing matches that filter.</p>}
        </div>
      </>
    );
  };

  const matched = preview?.matched ?? 0;
  const skipped = preview?.skipped;
  const includeChips = (Object.keys(picked) as RuleKind[]).flatMap((kind) =>
    picked[kind].map((value) => ({ kind, value })),
  );
  const excludeChips = (Object.keys(excluded) as RuleKind[]).flatMap((kind) =>
    excluded[kind].map((value) => ({ kind, value })),
  );
  const leadFormAds = catalogue?.leadFormAds ?? [];
  /** The one-tap way out of a zero. */
  const alternate = preview?.alternate ?? null;

  /**
   * RENDERED INTO document.body.
   *
   * A `position: fixed` overlay is only fixed relative to the viewport if no ancestor has a
   * transform, filter or backdrop-filter — and the WhatsApp settings panel is wrapped in animation
   * classes that set exactly those. The first version of this modal therefore opened *inside* the
   * page column, half the width it should have been, with its footer behind the app's bottom bar.
   * A portal takes it out of that tree entirely.
   */
  const overlay = (
    <div
      className="fixed inset-0 z-[120] flex items-stretch justify-center bg-slate-950/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="New WhatsApp campaign"
    >
      <div className="flex h-full w-full flex-col overflow-hidden bg-white shadow-2xl sm:h-auto sm:max-h-[92vh] sm:max-w-5xl sm:rounded-2xl">
        {/* ── header ── */}
        <header className="flex shrink-0 items-center gap-3 border-b border-slate-200 px-4 py-3 sm:px-5">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-black text-slate-900 sm:text-base">New WhatsApp campaign</h2>
            <p className="truncate text-[11px] font-medium text-slate-500">
              {previewing && !preview
                ? 'Reading your audience…'
                : `Sending to ${matched.toLocaleString()} ${matched === 1 ? 'person' : 'people'}${templateName ? ` · ${templateName}` : ''}`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full p-2 text-slate-500 transition hover:bg-slate-100"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </header>

        {health && health.ok === false && (
          <div className="shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-2 sm:px-5">
            <p className="flex items-center gap-1.5 text-[11px] font-black text-rose-800">
              <AlertTriangle size={12} /> This account cannot deliver right now
            </p>
            <ul className="mt-0.5 space-y-0.5">
              {health.blockers?.map((blocker: string, index: number) => (
                <li key={index} className="text-[11px] font-semibold text-rose-700">
                  · {blocker}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* ── body: two columns ── */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_360px]">
            {/* LEFT — the message */}
            <div className="order-1 space-y-3 border-b border-slate-200 p-4 sm:p-5 lg:order-2 lg:border-b-0 lg:border-l">
              <Field label="Campaign name" hint="only you see it">
                <input
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="Diwali offer — warm leads"
                  className={inputClass}
                />
              </Field>

              <Field label="Template" hint="approved by Meta">
                <select
                  value={templateName}
                  onChange={(event) => {
                    setTemplateName(event.target.value);
                    setHeaderMediaUrl('');
                  }}
                  className={`${inputClass} cursor-pointer`}
                >
                  <option value="">Choose a template…</option>
                  {templates
                    .filter((template) => String(template.status).toUpperCase() === 'APPROVED')
                    .map((template) => (
                      <option key={template.name} value={template.name}>
                        {template.name}
                      </option>
                    ))}
                </select>
              </Field>

              {headerType && (
                <div className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50/60 p-2.5">
                  <p className="text-[10px] font-black uppercase tracking-wider text-emerald-900">
                    {headerType.toLowerCase()} media — required by this template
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
                <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
                  <p className="text-[10px] font-black uppercase tracking-wider text-slate-500">Preview</p>
                  <WhatsAppLivePreview
                    headerType={headerType === 'IMAGE' || headerType === 'VIDEO' || headerType === 'DOCUMENT' ? headerType : 'TEXT'}
                    headerMediaUrl={headerMediaUrl}
                    bodyText={bodyText || 'Hello {{1}}.'}
                    sampleLeadName="Rahul Sharma"
                    samplePropertyTitle="your project"
                    sampleBusinessName="your business"
                  />
                  {placeholders.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <p className="text-[10px] font-black uppercase tracking-wider text-slate-500">Blanks in this template</p>
                      {placeholders.map((index) => (
                        <div key={index} className="flex items-center gap-1.5">
                          <span className="shrink-0 rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-black text-indigo-700">
                            {`{{${index}}}`}
                          </span>
                          <select
                            value={variableMappings[String(index)] ?? LEGACY_VARIABLE_DEFAULTS[String(index)] ?? 'business_name'}
                            onChange={(event) =>
                              setVariableMappings((current) => ({ ...current, [String(index)]: event.target.value }))
                            }
                            className="min-w-0 flex-1 rounded-md border border-slate-200 px-1.5 py-1 text-[11px] font-semibold outline-none"
                          >
                            {TEMPLATE_VARIABLE_FIELDS.map((field) => (
                              <option key={field.value} value={field.value}>
                                {field.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <Field label="When">
                <input
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(event) => setScheduledAt(event.target.value)}
                  className={`${inputClass} cursor-pointer`}
                />
              </Field>
              <p className="-mt-1 text-[10px] font-semibold text-slate-400">
                {scheduledAt ? 'Queued now, sent at that time.' : 'Leave empty to send immediately.'}
              </p>
            </div>

            {/* RIGHT — the audience */}
            <div className="order-2 space-y-3 p-4 sm:p-5 lg:order-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-black uppercase tracking-wider text-slate-500">Who gets it</span>
                <div className="flex items-center gap-0.5 rounded-full bg-slate-100 p-0.5">
                  {(['any', 'all'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setMatch(mode)}
                      className={`rounded-full px-2 py-0.5 text-[10px] font-black transition ${
                        match === mode ? 'bg-white text-slate-900 shadow' : 'text-slate-500'
                      }`}
                      title={
                        mode === 'any'
                          ? 'Any of the sections I picked — three campaigns means anyone from any of the three'
                          : 'Every section I picked — a person must satisfy all of them (e.g. this campaign AND this stage)'
                      }
                    >
                      {mode === 'any' ? 'any' : 'all'}
                    </button>
                  ))}
                </div>
              </div>

              {/* What the toggle actually means, in the owner's words rather than two radio buttons. */}
              <p className="rounded-lg bg-slate-50 px-2 py-1.5 text-[10px] font-semibold leading-relaxed text-slate-500">
                {match === 'any' ? (
                  <>
                    <span className="font-black text-slate-700">Anyone matching any section.</span> Three campaigns = everyone from
                    all three. Use this for "send to my Diwali and Holi lists".
                  </>
                ) : (
                  <>
                    <span className="font-black text-slate-700">Only people who match every section.</span> One campaign + one stage =
                    fresh leads from that campaign. Two campaigns = nobody, because a person has one campaign.
                  </>
                )}
              </p>

              {(includeChips.length > 0 || excludeChips.length > 0) && (
                <div className="flex flex-wrap gap-1">
                  {includeChips.map(({ kind, value }) => (
                    <Pill key={`${kind}:${value}`} tone="ink">
                      {value.length > 30 ? `${value.slice(0, 30)}…` : value}
                      <button type="button" onClick={() => toggle(kind, value)} aria-label={`Remove ${value}`}>
                        <X size={9} />
                      </button>
                    </Pill>
                  ))}
                  {excludeChips.map(({ kind, value }) => (
                    <span
                      key={`x:${kind}:${value}`}
                      className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-bold text-rose-700 line-through"
                      title="Left out of this audience"
                    >
                      {value.length > 26 ? `${value.slice(0, 26)}…` : value}
                      <button type="button" onClick={() => toggleExclude(kind, value)} aria-label={`Stop excluding ${value}`}>
                        <X size={9} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {loadingCatalogue ? (
                <p className="flex items-center gap-2 py-4 text-[11px] font-semibold text-slate-400">
                  <Loader2 size={13} className="animate-spin" /> Reading your campaigns, lists and stages…
                </p>
              ) : catalogueError ? (
                <p className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] font-semibold text-rose-700">
                  {catalogueError}
                </p>
              ) : (
                <div className="space-y-1.5">
                  {/* campaigns, with lead-form ads kept apart */}
                  <div className="overflow-hidden rounded-lg border border-slate-200">
                    <button
                      type="button"
                      onClick={() => setOpenSection(openSection === 'campaign' ? '' : 'campaign')}
                      className="flex w-full items-center gap-2 bg-slate-50 px-2.5 py-2 text-left transition hover:bg-slate-100"
                    >
                      {openSection === 'campaign' ? (
                        <ChevronDown size={13} className="text-slate-400" />
                      ) : (
                        <ChevronRight size={13} className="text-slate-400" />
                      )}
                      <span className="flex-1 text-[11px] font-black text-slate-800">{SECTION_TITLES.campaign}</span>
                      {picked.campaign.length > 0 && <Pill tone="ink">{picked.campaign.length}</Pill>}
                    </button>
                    {openSection === 'campaign' && (
                      <div className="space-y-1.5 p-1.5">
                        {renderOptions('campaign', catalogue?.campaigns ?? [], 'No campaigns have brought leads in yet.')}
                        {leadFormAds.length > 0 && (
                          <div className="border-t border-slate-100 pt-1.5">
                            <p className="px-1 pb-1 text-[10px] font-black uppercase tracking-wide text-slate-400">
                              From a lead form ({leadFormAds.length})
                            </p>
                            {renderOptions('campaign', leadFormAds, '')}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* CSV LISTS AND SIGN-UP FORMS ARE DIFFERENT THINGS TO AN OWNER.
                      They are both stored as an audience tag, but "my imported Diwali sheet" and "people who
                      registered on the webinar form" are chosen for different reasons, so they get their
                      own sections instead of one list called "Lists & sign-ups". */}
                  {(() => {
                    const csvLists = catalogue?.lists ?? [];
                    const signUps = (catalogue?.registrationForms ?? []).map((form) => ({
                      name: form.slug,
                      leads: 0,
                      reachable: 0,
                      kind: 'csv' as RuleKind,
                    }));
                    return (
                      <>
                        <div className="overflow-hidden rounded-lg border border-slate-200">
                          <button
                            type="button"
                            onClick={() => setOpenSection(openSection === 'csv' ? '' : 'csv')}
                            className="flex w-full items-center gap-2 bg-slate-50 px-2.5 py-2 text-left transition hover:bg-slate-100"
                          >
                            {openSection === 'csv' ? (
                              <ChevronDown size={13} className="text-slate-400" />
                            ) : (
                              <ChevronRight size={13} className="text-slate-400" />
                            )}
                            <span className="flex-1 text-[11px] font-black text-slate-800">{SECTION_TITLES.csv}</span>
                            <span className="text-[10px] font-semibold text-slate-400">{csvLists.length}</span>
                            {picked.csv.length > 0 && <Pill tone="ink">{picked.csv.length}</Pill>}
                          </button>
                          {openSection === 'csv' && (
                            <div className="space-y-1.5 p-1.5">
                              {renderOptions('csv', csvLists, 'No imported lists yet — import a sheet and it appears here.')}
                            </div>
                          )}
                        </div>

                        <div className="overflow-hidden rounded-lg border border-slate-200">
                          <button
                            type="button"
                            onClick={() => setOpenSection(openSection === 'csvForms' ? '' : 'csvForms')}
                            className="flex w-full items-center gap-2 bg-slate-50 px-2.5 py-2 text-left transition hover:bg-slate-100"
                          >
                            {openSection === 'csvForms' ? (
                              <ChevronDown size={13} className="text-slate-400" />
                            ) : (
                              <ChevronRight size={13} className="text-slate-400" />
                            )}
                            <span className="flex-1 text-[11px] font-black text-slate-800">{SECTION_TITLES.form}</span>
                            <span className="text-[10px] font-semibold text-slate-400">{signUps.length}</span>
                          </button>
                          {openSection === 'csvForms' && (
                            <div className="space-y-1.5 p-1.5">
                              {renderOptions('csv', signUps, 'No registration forms yet — create one in Settings → Forms.')}
                            </div>
                          )}
                        </div>
                      </>
                    );
                  })()}

                  {INCLUDE_SECTIONS.filter((kind) => kind !== 'csv' && kind !== 'form').map((kind) => {
                    const options = optionsFor(kind);
                    return (
                      <div key={kind} className="overflow-hidden rounded-lg border border-slate-200">
                        <button
                          type="button"
                          onClick={() => setOpenSection(openSection === kind ? '' : kind)}
                          className="flex w-full items-center gap-2 bg-slate-50 px-2.5 py-2 text-left transition hover:bg-slate-100"
                        >
                          {openSection === kind ? (
                            <ChevronDown size={13} className="text-slate-400" />
                          ) : (
                            <ChevronRight size={13} className="text-slate-400" />
                          )}
                          <span className="flex-1 text-[11px] font-black text-slate-800">{SECTION_TITLES[kind]}</span>
                          <span className="text-[10px] font-semibold text-slate-400">{options.length}</span>
                          {picked[kind].length > 0 && <Pill tone="ink">{picked[kind].length}</Pill>}
                        </button>
                        {openSection === kind && (
                          <div className="space-y-1.5 p-1.5">{renderOptions(kind, options, 'Nothing here yet.')}</div>
                        )}
                      </div>
                    );
                  })}

                  {/* narrow + add people */}
                  <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/60 p-2.5">
                    <Field label="Only people matching" hint="optional">
                      <input
                        value={audienceSearch}
                        onChange={(event) => setAudienceSearch(event.target.value)}
                        placeholder="a name, an email, part of a number"
                        className={inputClass}
                      />
                    </Field>

                    <Field label="Add one person" hint="from your CRM">
                      <div className="relative">
                        <Search size={12} className="absolute left-2 top-2.5 text-slate-400" />
                        <input
                          value={peopleQuery}
                          onChange={(event) => setPeopleQuery(event.target.value)}
                          placeholder="search by name or number"
                          className={`${inputClass} pl-6`}
                        />
                        {searchingPeople && (
                          <Loader2 size={12} className="absolute right-2 top-2.5 animate-spin text-slate-400" />
                        )}
                      </div>
                    </Field>
                    {peopleResults.length > 0 && (
                      <div className="max-h-32 divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200 bg-white">
                        {peopleResults.map((person) => (
                          <button
                            key={person.id}
                            type="button"
                            onClick={() =>
                              setPickedPeople((current) =>
                                current.some((entry) => entry.id === person.id) ? current : [...current, person],
                              )
                            }
                            disabled={pickedPeople.some((entry) => entry.id === person.id)}
                            className="flex w-full items-center gap-2 px-2 py-1.5 text-left hover:bg-slate-50 disabled:opacity-50"
                          >
                            <Plus size={10} className="shrink-0 text-indigo-600" />
                            <span className="min-w-0 flex-1 truncate text-[11px] font-bold text-slate-800">{person.name}</span>
                            <span className="shrink-0 text-[10px] text-slate-500">{person.rawPhone || person.phone || '—'}</span>
                            {!person.reachable && <Pill tone="amber">{person.why}</Pill>}
                          </button>
                        ))}
                      </div>
                    )}
                    {pickedPeople.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {pickedPeople.map((person) => (
                          <Pill key={person.id} tone="green">
                            {person.name}
                            <button
                              type="button"
                              onClick={() => setPickedPeople((current) => current.filter((entry) => entry.id !== person.id))}
                              aria-label={`Remove ${person.name}`}
                            >
                              <X size={9} />
                            </button>
                          </Pill>
                        ))}
                      </div>
                    )}

                    <Field label="Or paste numbers" hint="one per line">
                      <textarea
                        value={manualText}
                        onChange={(event) => setManualText(event.target.value)}
                        rows={2}
                        placeholder="9876543210, +919876543211"
                        className={`${inputClass} resize-none`}
                      />
                    </Field>
                    {manualNumbers.length > 0 && (
                      <p className="text-[10px] font-semibold text-slate-500">
                        {manualNumbers.length} number{manualNumbers.length === 1 ? '' : 's'} read — anyone already in the audience is
                        merged, not messaged twice.
                      </p>
                    )}
                  </div>

                  {/* LEAVE OUT — a veto, not another criterion. */}
                  <div className="space-y-2 rounded-lg border border-rose-200 bg-rose-50/40 p-2.5">
                    <div className="flex items-center justify-between">
                      <p className="text-[10px] font-black uppercase tracking-wider text-rose-700">
                        Leave out {excludeChips.length > 0 && `(${excludeChips.length})`}
                      </p>
                      <p className="text-[10px] font-semibold text-rose-600">removes them, whatever else is ticked</p>
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-1">
                      <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700">
                        <input
                          type="checkbox"
                          checked={skipOptedOut}
                          onChange={(event) => setSkipOptedOut(event.target.checked)}
                          className="h-3.5 w-3.5 rounded"
                        />
                        opted out
                      </label>
                      <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700">
                        <input
                          type="checkbox"
                          checked={skipWhatsappOff}
                          onChange={(event) => setSkipWhatsappOff(event.target.checked)}
                          className="h-3.5 w-3.5 rounded"
                        />
                        WhatsApp off
                      </label>
                    </div>

                    {/* stages, as pills — the commonest exclusion */}
                    {(catalogue?.stages?.length ?? 0) > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {catalogue!.stages!.slice(0, 12).map((stage) => {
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
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-bold transition ${
                                on ? 'border-rose-600 bg-rose-600 text-white' : 'border-slate-200 bg-white text-slate-600'
                              }`}
                              title={on ? 'Click to stop excluding this stage' : 'Exclude this stage'}
                            >
                              {stage.name}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* and the same pickers for campaigns, lists, forms, sources and saved audiences */}
                    {EXCLUDE_SECTIONS.map((kind) => {
                      const options =
                        kind === 'campaign'
                          ? [...(catalogue?.campaigns ?? []), ...leadFormAds]
                          : kind === 'csv'
                            ? optionsFor('csv')
                            : optionsFor(kind);
                      if (!options.length) return null;
                      const sectionKey = `exclude-${kind}`;
                      return (
                        <div key={sectionKey} className="overflow-hidden rounded-md border border-rose-200 bg-white">
                          <button
                            type="button"
                            onClick={() => setOpenSection(openSection === sectionKey ? '' : sectionKey)}
                            className="flex w-full items-center gap-2 px-2 py-1.5 text-left transition hover:bg-rose-50/60"
                          >
                            {openSection === sectionKey ? (
                              <ChevronDown size={12} className="text-rose-400" />
                            ) : (
                              <ChevronRight size={12} className="text-rose-400" />
                            )}
                            <span className="flex-1 text-[11px] font-bold text-slate-700">
                              Except by {SECTION_TITLES[kind].toLowerCase()}
                            </span>
                            {excluded[kind].length > 0 && (
                              <span className="rounded-full bg-rose-600 px-1.5 py-0.5 text-[10px] font-black text-white">
                                {excluded[kind].length}
                              </span>
                            )}
                          </button>
                          {openSection === sectionKey && (
                            <div className="space-y-1 border-t border-rose-100 p-1.5">
                              {renderOptions(kind, options, 'Nothing here yet.', 'exclude')}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ── footer: the number and the button, always visible ── */}
        <footer className="shrink-0 border-t border-slate-200 bg-white px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:px-5">
          {launchError && (
            <p className="mb-2 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700">
              {launchError}
            </p>
          )}
          {preview?.error ? (
            <p className="mb-2 text-[11px] font-semibold text-rose-600">{preview.error}</p>
          ) : (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-baseline gap-1 text-slate-900">
                <span className={`text-xl font-black tabular-nums ${matched === 0 ? 'text-rose-600' : ''}`}>
                  {matched.toLocaleString()}
                </span>
                <span className="text-[11px] font-bold text-slate-500">
                  {matched === 1 ? 'person' : 'people'} will be messaged
                </span>
                {previewing && <Loader2 size={11} className="ml-0.5 animate-spin text-slate-400" />}
              </span>
              {/**
               * A ZERO MUST EXPLAIN ITSELF.
               *
               * "0 people" with fifteen campaigns ticked is the most confusing thing this screen can say,
               * and it is almost always the match mode: nobody is in fifteen campaigns at once. The
               * resolver already knows what the other mode would reach, so the fix is one click.
               */}
              {matched === 0 && alternate && alternate.matched > 0 && (
                <button
                  type="button"
                  onClick={() => setMatch(alternate.match)}
                  className="rounded-full border border-indigo-300 bg-indigo-50 px-2 py-0.5 text-[10px] font-black text-indigo-700 hover:bg-indigo-100"
                  title={`Switching to "${alternate.match}" would reach these people`}
                >
                  nobody matches “{match}” → switch to “{alternate.match}”: {alternate.matched.toLocaleString()} people
                </button>
              )}
              {matched > 0 && alternate && alternate.matched > matched * 1.2 && (
                <button
                  type="button"
                  onClick={() => setMatch(alternate.match)}
                  className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-bold text-slate-600 hover:bg-slate-50"
                  title={`Switching to "${alternate.match}" would reach more people`}
                >
                  “{alternate.match}” would reach {alternate.matched.toLocaleString()}
                </button>
              )}
              {!!skipped?.duplicates && <Pill tone="slate">{skipped.duplicates} duplicates merged</Pill>}
              {!!skipped?.noPhone && <Pill tone="amber">{skipped.noPhone} no number</Pill>}
              {!!skipped?.optedOut && <Pill tone="slate">{skipped.optedOut} opted out</Pill>}
              {!!skipped?.whatsappOff && <Pill tone="slate">{skipped.whatsappOff} WhatsApp off</Pill>}
              {!!skipped?.excludedStage && <Pill tone="slate">{skipped.excludedStage} excluded stage</Pill>}
              {!!preview?.manual && <Pill tone="ink">{preview.manual} typed in</Pill>}
              {(preview?.sample?.length ?? 0) > 0 && (
                <button
                  type="button"
                  onClick={() => setShowSample((value) => !value)}
                  className="text-[10px] font-bold text-indigo-600 underline-offset-2 hover:underline"
                >
                  {showSample ? 'hide' : 'see'} who
                </button>
              )}
            </div>
          )}

          {showSample && (preview?.sample?.length ?? 0) > 0 && (
            <ul className="mb-2 max-h-24 space-y-0.5 overflow-y-auto rounded-lg bg-slate-50 px-2 py-1.5">
              {preview!.sample!.map((person, index) => (
                <li key={`${person.leadId ?? person.phone}-${index}`} className="flex gap-2 text-[10px] text-slate-600">
                  <span className="min-w-0 flex-1 truncate">{person.name}</span>
                  <span className="shrink-0 tabular-nums text-slate-400">{person.phone}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-full px-3 py-2 text-xs font-bold text-slate-600 transition hover:bg-slate-100"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void launch()}
              disabled={launching || matched === 0 || !templateName || !title.trim()}
              className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-4 py-2 text-xs font-black text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {launching ? (
                <Loader2 size={13} className="animate-spin" />
              ) : scheduledAt ? (
                <CheckCheck size={13} />
              ) : (
                <Send size={13} />
              )}
              {scheduledAt ? 'Schedule' : 'Launch'} to {matched.toLocaleString()}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return overlay;
  return createPortal(overlay, document.body);
}
