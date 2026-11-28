'use client';

/**
 * The public registration page — the link an owner sends out.
 *
 * It carries no session: whoever registers is a prospect, not a user. Everything it needs comes from
 * `/api/forms/public/<slug>`, and a successful POST has already created the lead before this page
 * says "you're registered", so the success screen is never a promise the CRM has not kept.
 */
import * as React from 'react';
import { useParams } from 'next/navigation';
import { Loader2, CheckCircle2, AlertCircle } from 'lucide-react';

interface Field {
  key: string;
  label: string;
  type: string;
  required: boolean;
  placeholder?: string;
  helpText?: string;
  options?: string[];
}

interface PublicForm {
  slug: string;
  title: string;
  description: string;
  fields: Field[];
  submitLabel: string;
  successTitle: string;
  successMessage: string;
  redirectUrl: string;
}

export default function RegisterPage() {
  const params = useParams<{ slug: string }>();
  const slug = String(params?.slug || '');

  /**
   * EMBEDDED MODE — `?embed=1`.
   *
   * A registration form is most useful where the traffic already is: inside a landing page or a
   * website section, not one click away from it. Embedded, the page drops its own chrome and reports
   * its height to the parent, so an <iframe> on the owner's page can fit it exactly and never shows a
   * scrollbar inside a scrollbar.
   *
   * Read from `window.location` in an effect rather than `useSearchParams`, so this page needs no
   * Suspense boundary to stay a plain client route.
   */
  const [embedded, setEmbedded] = React.useState(false);

  const [form, setForm] = React.useState<PublicForm | null>(null);
  const [business, setBusiness] = React.useState<{ name: string; logoUrl: string; brandColor: string } | null>(null);
  const [loadError, setLoadError] = React.useState('');
  const [answers, setAnswers] = React.useState<Record<string, any>>({});
  const [problems, setProblems] = React.useState<string[]>([]);
  const [submitting, setSubmitting] = React.useState(false);
  const [done, setDone] = React.useState<{ title: string; message: string; redirectUrl: string; already: boolean } | null>(null);

  React.useEffect(() => {
    if (!slug) return;
    try {
      setEmbedded(new URLSearchParams(window.location.search).get('embed') === '1');
    } catch { /* no location during prerender */ }
    let live = true;
    (async () => {
      try {
        const res = await fetch(`/api/forms/public/${encodeURIComponent(slug)}`, { cache: 'no-store' });
        const json = await res.json();
        if (!live) return;
        if (!res.ok) { setLoadError(json?.error || 'This registration form is not available.'); return; }
        setForm(json.form);
        setBusiness(json.business);
      } catch {
        if (live) setLoadError('Could not reach the registration service. Please try again.');
      }
    })();
    return () => { live = false; };
  }, [slug]);

  const accent = business?.brandColor && /^#[0-9a-f]{3,8}$/i.test(business.brandColor) ? business.brandColor : '#1d4ed8';

  /**
   * TELL THE PARENT HOW TALL WE ARE. An embedded form that is taller than its iframe is a form with a
   * hidden submit button, which is the most expensive kind of bug on a page that is trying to convert.
   */
  React.useEffect(() => {
    if (!embedded || typeof window === 'undefined' || window.parent === window) return;
    const send = () => {
      try {
        window.parent.postMessage({ type: 'nobogent-form-height', slug, height: document.body.scrollHeight }, '*');
      } catch { /* the parent is a different origin we cannot read; the listener will ignore us */ }
    };
    send();
    const timer = setInterval(send, 600);
    return () => clearInterval(timer);
  }, [embedded, slug, form, done]);

  const set = (key: string, value: any) => {
    setAnswers((prev) => ({ ...prev, [key]: value }));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setProblems([]);
    setSubmitting(true);
    try {
      const res = await fetch(`/api/forms/public/${encodeURIComponent(slug)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answers, sourceUrl: typeof window !== 'undefined' ? window.location.href : undefined }),
      });
      const json = await res.json();
      if (!res.ok) {
        setProblems(json?.problems?.length ? json.problems : [json?.error || 'Registration failed.']);
        return;
      }
      setDone({
        title: json.successTitle || "You're registered",
        message: json.successMessage || '',
        redirectUrl: json.redirectUrl || '',
        already: json.alreadyRegistered === true,
      });
      if (json.redirectUrl) {
        // Give the person a beat to read the confirmation, then follow the owner's link.
        setTimeout(() => { window.location.href = json.redirectUrl; }, 1_800);
      }
    } catch {
      setProblems(['Could not reach the registration service. Please check your connection and try again.']);
    } finally {
      setSubmitting(false);
    }
  };

  if (loadError) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
        <div className="max-w-md text-center bg-white rounded-2xl border border-slate-200 p-8">
          <AlertCircle className="mx-auto mb-3 text-rose-500" size={28} />
          <h1 className="text-lg font-semibold text-slate-900">Registration unavailable</h1>
          <p className="mt-2 text-sm text-slate-600">{loadError}</p>
        </div>
      </main>
    );
  }

  if (!form) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-slate-50">
        <Loader2 className="animate-spin text-slate-400" size={22} />
      </main>
    );
  }

  if (done) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-slate-50 p-6">
        <div className="max-w-md w-full text-center bg-white rounded-2xl border border-slate-200 p-8">
          <CheckCircle2 className="mx-auto mb-3" size={32} style={{ color: accent }} />
          <h1 className="text-xl font-semibold text-slate-900">{done.title}</h1>
          {done.message ? <p className="mt-2 text-sm text-slate-600 whitespace-pre-line">{done.message}</p> : null}
          {done.already ? (
            <p className="mt-3 text-xs text-slate-500">We already had your details — they have been updated.</p>
          ) : null}
          {done.redirectUrl ? (
            <a href={done.redirectUrl} className="mt-5 inline-block text-sm font-semibold underline" style={{ color: accent }}>
              Continue
            </a>
          ) : null}
        </div>
      </main>
    );
  }

  return (
    <main className={embedded ? 'bg-transparent py-2 px-1' : 'min-h-screen bg-slate-50 py-10 px-4'}>
      <div className="mx-auto w-full max-w-lg">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="px-6 pt-6 pb-4 border-b border-slate-100 flex items-center gap-3">
            {business?.logoUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={business.logoUrl} alt={business.name} className="h-10 w-10 rounded-lg object-contain" />
            ) : null}
            <div className="min-w-0">
              {business?.name ? <p className="text-xs font-medium text-slate-500 truncate">{business.name}</p> : null}
              <h1 className="text-lg font-semibold text-slate-900 leading-snug">{form.title}</h1>
            </div>
          </div>

          <form onSubmit={submit} className="px-6 py-5 space-y-4">
            {form.description ? <p className="text-sm text-slate-600 whitespace-pre-line">{form.description}</p> : null}

            {form.fields.map((field) => {
              const value = answers[field.key];
              const label = (
                <label className="block text-sm font-medium text-slate-800 mb-1" htmlFor={`f_${field.key}`}>
                  {field.label}
                  {field.required ? <span className="text-rose-500"> *</span> : null}
                </label>
              );
              const common = {
                id: `f_${field.key}`,
                required: field.required,
                placeholder: field.placeholder || '',
                className:
                  'w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2.5 text-sm text-slate-900 ' +
                  'outline-none focus:border-slate-400 focus:bg-white transition',
              };

              return (
                <div key={field.key}>
                  {label}
                  {field.type === 'textarea' ? (
                    <textarea {...common} rows={4} value={value ?? ''} onChange={(e) => set(field.key, e.target.value)} />
                  ) : field.type === 'select' ? (
                    <select {...common} value={value ?? ''} onChange={(e) => set(field.key, e.target.value)}>
                      <option value="">Choose…</option>
                      {(field.options || []).map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                  ) : field.type === 'radio' ? (
                    <div className="space-y-2 pt-1">
                      {(field.options || []).map((o) => (
                        <label key={o} className="flex items-center gap-2 text-sm text-slate-700">
                          <input type="radio" name={field.key} value={o} checked={value === o} onChange={() => set(field.key, o)} />
                          {o}
                        </label>
                      ))}
                    </div>
                  ) : field.type === 'checkbox' ? (
                    <div className="space-y-2 pt-1">
                      {(field.options || []).map((o) => {
                        const list: string[] = Array.isArray(value) ? value : [];
                        return (
                          <label key={o} className="flex items-center gap-2 text-sm text-slate-700">
                            <input
                              type="checkbox"
                              checked={list.includes(o)}
                              onChange={(e) =>
                                set(field.key, e.target.checked ? [...list, o] : list.filter((v) => v !== o))
                              }
                            />
                            {o}
                          </label>
                        );
                      })}
                    </div>
                  ) : field.type === 'consent' ? (
                    <label className="flex items-start gap-2 text-sm text-slate-700">
                      <input type="checkbox" checked={value === 'Yes'} onChange={(e) => set(field.key, e.target.checked ? 'Yes' : '')} />
                      <span>{field.placeholder || 'I agree to be contacted about this event.'}</span>
                    </label>
                  ) : (
                    <input
                      {...common}
                      type={field.type === 'phone' ? 'tel' : field.type === 'email' ? 'email' : field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'}
                      value={value ?? ''}
                      onChange={(e) => set(field.key, e.target.value)}
                    />
                  )}
                  {field.helpText ? <p className="mt-1 text-xs text-slate-500">{field.helpText}</p> : null}
                </div>
              );
            })}

            {problems.length > 0 ? (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5">
                {problems.map((p) => (
                  <p key={p} className="text-sm text-rose-700">{p}</p>
                ))}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-xl px-4 py-3 text-sm font-semibold text-white disabled:opacity-60 inline-flex items-center justify-center gap-2"
              style={{ backgroundColor: accent }}
            >
              {submitting ? <Loader2 className="animate-spin" size={16} /> : null}
              {submitting ? 'Registering…' : form.submitLabel}
            </button>
            <p className="text-center text-[11px] text-slate-400">Your details are used only for this event and its updates.</p>
          </form>
        </div>
      </div>
    </main>
  );
}
