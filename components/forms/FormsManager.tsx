'use client';

/**
 * FORMS & REGISTRATIONS — the owner's side of the webinar funnel.
 *
 * Create a form, copy its public link, watch the registrations come in, and know that every one of
 * them is already a lead tagged with `csv_audience = <form slug>` — which is what makes them
 * selectable in the WhatsApp broadcast composer and in automations the moment they arrive.
 */
import * as React from 'react';
import { Plus, Copy, Check, Loader2, Trash2, ExternalLink, Users, Link2, ClipboardList } from 'lucide-react';
import RegistrantsModal from './RegistrantsModal';

interface FormField {
  key: string;
  label: string;
  type: string;
  required: boolean;
  placeholder?: string;
  options?: string[];
  helpText?: string;
}

interface LeadForm {
  id: string;
  slug: string;
  title: string;
  description?: string;
  fields: FormField[];
  submitLabel?: string;
  successTitle?: string;
  successMessage?: string;
  isActive: boolean;
  /** How many people registered. `null` means the count could not be read — shown as "—", never as 0. */
  registrations: number | null;
  createdAt: string;
}

const STARTER_FIELDS: FormField[] = [
  { key: 'name', label: 'Full name', type: 'text', required: true },
  { key: 'whatsapp_number', label: 'WhatsApp number', type: 'phone', required: true, placeholder: '+91…' },
  { key: 'email', label: 'Email', type: 'email', required: false },
  { key: 'city', label: 'City', type: 'text', required: false },
];

const FIELD_TYPES = ['text', 'email', 'phone', 'number', 'textarea', 'date', 'select', 'radio', 'checkbox', 'consent'];

export default function FormsManager({ accent = '#1d4ed8' }: { accent?: string }) {
  const [forms, setForms] = React.useState<LeadForm[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [editing, setEditing] = React.useState<null | {
    id?: string;
    title: string;
    description: string;
    fields: FormField[];
    submitLabel: string;
    successTitle: string;
    successMessage: string;
  }>(null);
  const [copied, setCopied] = React.useState<string>('');
  /** Which form's registrant list is open. Null when the modal is closed. */
  const [viewing, setViewing] = React.useState<LeadForm | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/forms', { cache: 'no-store' });
      const json = await res.json();
      if (res.ok) setForms(json.forms || []);
      else setError(json?.error || 'Could not load your forms.');
    } catch {
      setError('Could not load your forms.');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => { void load(); }, [load]);

  const startCreate = () =>
    setEditing({
      title: '',
      description: '',
      fields: STARTER_FIELDS.map((f) => ({ ...f })),
      submitLabel: 'Register',
      successTitle: "You're registered",
      successMessage: 'We have saved your details and will send the joining link before the session.',
    });

  const copyLink = async (slug: string) => {
    const url = `${window.location.origin}/register/${slug}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(slug);
      setTimeout(() => setCopied(''), 2_000);
    } catch {
      window.prompt('Copy the registration link:', url);
    }
  };

  /**
   * EMBED SNIPPET — the form inside a landing page or a website section.
   *
   * A registration form one click away from the page that earned the visit converts far worse than the
   * same form on the page. The snippet is an iframe pointed at `?embed=1`, which drops the form's own
   * chrome and reports its height back, so the owner pastes one line and gets a form that fits.
   */
  const copyEmbed = async (slug: string) => {
    const url = `${window.location.origin}/register/${slug}?embed=1`;
    const snippet =
      `<iframe src="${url}" title="Registration" ` +
      `style="width:100%;border:0;min-height:620px;overflow:hidden" loading="lazy" ` +
      `onload="window.addEventListener('message',function(e){if(e.data&&e.data.type==='nobogent-form-height'&&e.data.slug==='${slug}'){this.style.height=e.data.height+'px'}}.bind(this))"></iframe>`;
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(`embed:${slug}`);
      setTimeout(() => setCopied(''), 2_000);
    } catch {
      window.prompt('Copy this embed code into your page:', snippet);
    }
  };

  const save = async () => {
    if (!editing) return;
    setBusy(true);
    setError('');
    try {
      const payload = {
        title: editing.title,
        description: editing.description,
        fields: editing.fields.filter((f) => f.label.trim()),
        submitLabel: editing.submitLabel,
        successTitle: editing.successTitle,
        successMessage: editing.successMessage,
      };
      const res = await fetch(editing.id ? `/api/forms/${editing.id}` : '/api/forms', {
        method: editing.id ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json?.problems?.length ? json.problems.join(' ') : json?.error || 'Could not save the form.');
        return;
      }
      setEditing(null);
      await load();
    } catch {
      setError('Could not save the form.');
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (form: LeadForm) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/forms/${form.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !form.isActive }),
      });
      if (res.ok) await load();
    } finally {
      setBusy(false);
    }
  };

  const remove = async (form: LeadForm) => {
    const kept = form.registrations === null ? 'the leads it brought in' : `${form.registrations} lead(s) it brought in`;
    if (!window.confirm(`Archive "${form.title}"? The registration link stops working, but ${kept} stay in your CRM.`)) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/forms/${form.id}`, { method: 'DELETE' });
      if (res.ok) await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-100">
        <div className="flex items-center gap-3 min-w-0">
          <span className="p-2 rounded-xl text-white shrink-0" style={{ backgroundColor: accent }}>
            <ClipboardList size={16} />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-black text-slate-900">Forms &amp; Registrations</h3>
            <p className="text-xs text-slate-500">
              Webinar and event sign-ups. Everyone who registers becomes a lead you can broadcast to or automate on.
            </p>
          </div>
        </div>
        {!editing ? (
          <button
            onClick={startCreate}
            className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold text-white shrink-0"
            style={{ backgroundColor: accent }}
          >
            <Plus size={14} /> New form
          </button>
        ) : null}
      </div>

      {error ? (
        <div className="mx-5 mt-4 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</div>
      ) : null}

      {editing ? (
        <div className="p-5 space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="text-xs font-semibold text-slate-700">Form title</span>
              <input
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                value={editing.title}
                onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                placeholder="AI CEO for Real Estate — Live Webinar, 4 Dec"
              />
            </label>
            <label className="block">
              <span className="text-xs font-semibold text-slate-700">Button label</span>
              <input
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                value={editing.submitLabel}
                onChange={(e) => setEditing({ ...editing, submitLabel: e.target.value })}
              />
            </label>
          </div>
          <label className="block">
            <span className="text-xs font-semibold text-slate-700">Description (optional)</span>
            <textarea
              rows={2}
              className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              value={editing.description}
              onChange={(e) => setEditing({ ...editing, description: e.target.value })}
              placeholder="What the session covers, when it is, and who it is for."
            />
          </label>

          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold text-slate-700">Questions</span>
              <button
                onClick={() =>
                  setEditing({
                    ...editing,
                    fields: [...editing.fields, { key: '', label: '', type: 'text', required: false }],
                  })
                }
                className="text-xs font-bold text-slate-600 hover:text-slate-900"
              >
                + Add question
              </button>
            </div>
            <div className="space-y-2">
              {editing.fields.map((f, i) => (
                <div key={i} className="grid grid-cols-12 gap-2 items-center">
                  <input
                    className="col-span-5 rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
                    placeholder="Question label"
                    value={f.label}
                    onChange={(e) => {
                      const fields = [...editing.fields];
                      fields[i] = { ...f, label: e.target.value };
                      setEditing({ ...editing, fields });
                    }}
                  />
                  <select
                    className="col-span-3 rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
                    value={f.type}
                    onChange={(e) => {
                      const fields = [...editing.fields];
                      fields[i] = { ...f, type: e.target.value };
                      setEditing({ ...editing, fields });
                    }}
                  >
                    {FIELD_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>
                  <input
                    className="col-span-2 rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
                    placeholder="options, comma"
                    disabled={!['select', 'radio', 'checkbox'].includes(f.type)}
                    value={(f.options || []).join(', ')}
                    onChange={(e) => {
                      const fields = [...editing.fields];
                      fields[i] = { ...f, options: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) };
                      setEditing({ ...editing, fields });
                    }}
                  />
                  <label className="col-span-1 flex items-center gap-1 text-[11px] text-slate-600">
                    <input
                      type="checkbox"
                      checked={f.required}
                      onChange={(e) => {
                        const fields = [...editing.fields];
                        fields[i] = { ...f, required: e.target.checked };
                        setEditing({ ...editing, fields });
                      }}
                    />
                    req
                  </label>
                  <button
                    className="col-span-1 text-slate-400 hover:text-rose-600"
                    onClick={() => setEditing({ ...editing, fields: editing.fields.filter((_, x) => x !== i) })}
                    aria-label="Remove question"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-slate-500">
              A name and a phone or email are required — WhatsApp reminders and calling need a contact, and every
              registration has to end up as a lead.
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="text-xs font-semibold text-slate-700">Thank-you title</span>
              <input
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                value={editing.successTitle}
                onChange={(e) => setEditing({ ...editing, successTitle: e.target.value })}
              />
            </label>
            <label className="block">
              <span className="text-xs font-semibold text-slate-700">Thank-you message</span>
              <input
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                value={editing.successMessage}
                onChange={(e) => setEditing({ ...editing, successMessage: e.target.value })}
              />
            </label>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={save}
              disabled={busy || !editing.title.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
              style={{ backgroundColor: accent }}
            >
              {busy ? <Loader2 className="animate-spin" size={14} /> : <Check size={14} />}
              {editing.id ? 'Save changes' : 'Create form'}
            </button>
            <button onClick={() => { setEditing(null); setError(''); }} className="rounded-xl px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100">
              Cancel
            </button>
          </div>
        </div>
      ) : loading ? (
        <div className="p-8 flex items-center justify-center text-slate-400">
          <Loader2 className="animate-spin" size={18} />
        </div>
      ) : forms.length === 0 ? (
        <div className="p-8 text-center">
          <Link2 className="mx-auto mb-2 text-slate-300" size={24} />
          <p className="text-sm font-semibold text-slate-700">No registration forms yet</p>
          <p className="mx-auto mt-1 max-w-sm text-xs text-slate-500">
            Create one to take webinar sign-ups. You get a public link to share, and everyone who registers lands in
            your CRM as a lead you can broadcast to.
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-slate-100">
          {forms.map((f) => (
            <li key={f.id} className="px-5 py-3.5 flex items-center gap-3 flex-wrap">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-bold text-slate-900 truncate">{f.title}</p>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      f.isActive ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    {f.isActive ? 'LIVE' : 'CLOSED'}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-slate-500 truncate">
                  /register/{f.slug} · {f.fields.length} question{f.fields.length === 1 ? '' : 's'}
                </p>
              </div>
              {/**
               * THE COUNT IS THE WAY IN.
               *
               * "4 registered" answers a question nobody asked; the owner's question is "who are they
               * and can I reach them". This was a static chip, so the number was a dead end — the list
               * of people it counted was only reachable by going to the CRM and guessing the filter.
               */}
              <button
                type="button"
                onClick={() => setViewing(f)}
                className="flex items-center gap-1.5 rounded-lg bg-slate-50 px-2.5 py-1.5 hover:bg-slate-100 transition"
                title="See who registered"
              >
                <Users size={13} className="text-slate-500" />
                <span className="text-xs font-bold text-slate-800">{f.registrations === null ? '—' : f.registrations}</span>
                <span className="text-[11px] text-slate-500">registered</span>
              </button>
              <div className="flex items-center gap-1">
                <button onClick={() => copyLink(f.slug)} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100" title="Copy registration link">
                  {copied === f.slug ? <Check size={14} className="text-emerald-600" /> : <Copy size={14} />}
                </button>
                <button
                  onClick={() => copyEmbed(f.slug)}
                  className="rounded-lg px-2 py-1.5 text-[11px] font-bold text-slate-600 hover:bg-slate-100"
                  title="Copy an iframe to drop this form into a landing page or website"
                >
                  {copied === `embed:${f.slug}` ? <Check size={14} className="text-emerald-600" /> : 'Embed'}
                </button>
                <a
                  href={`/register/${f.slug}`}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-lg p-2 text-slate-500 hover:bg-slate-100"
                  title="Open the form"
                >
                  <ExternalLink size={14} />
                </a>
                <button onClick={() => toggle(f)} disabled={busy} className="rounded-lg px-2 py-1.5 text-[11px] font-bold text-slate-600 hover:bg-slate-100">
                  {f.isActive ? 'Close' : 'Reopen'}
                </button>
                <button onClick={() => remove(f)} disabled={busy} className="rounded-lg p-2 text-slate-400 hover:text-rose-600" title="Archive">
                  <Trash2 size={14} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {viewing && (
        <RegistrantsModal
          formId={viewing.id}
          formTitle={viewing.title}
          accent={accent}
          onClose={() => {
            setViewing(null);
            // The list is the truth: if it disagrees with the number on the card, the number refreshes.
            void load();
          }}
        />
      )}
    </div>
  );
}
