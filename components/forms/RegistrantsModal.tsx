'use client';

/**
 * WHO REGISTERED — the list behind the number.
 *
 * "4 registered" is a fact an owner cannot act on; a name with a phone number is a lead they can call.
 * The count on the Forms card opens this, which reads `/api/forms/[id]/registrations` — the same
 * membership rule the count uses, so the list and the number can never disagree.
 *
 * WHAT IT DELIBERATELY SHOWS
 * The answers, in the order the form asks them, because "what did they say they want" decides who to
 * call first. The date, because a registration from three weeks ago is a different conversation from
 * one this morning. And the CRM link, because the follow-up belongs in the CRM rather than in a modal
 * that forgets everything when it closes.
 */
import * as React from 'react';
import { Loader2, RefreshCw, X, ExternalLink, UserX, Phone, Mail } from 'lucide-react';

export interface Registrant {
  leadId: string;
  name: string;
  phone: string;
  email: string;
  registeredAt: string | null;
  answers: { label: string; value: string }[];
  formsRegistered: string[];
}

interface RegistrationsPayload {
  ok?: boolean;
  form?: { id: string; slug: string; title: string };
  total?: number;
  hasMore?: boolean;
  registrants?: Registrant[];
  note?: string;
  error?: string;
}

const when = (iso: string | null): string => {
  if (!iso) return 'date unknown';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return 'date unknown';
  const minutes = Math.round((Date.now() - at.getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  return at.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
};

/**
 * WHO REGISTERED — a sheet on a phone, a dialog on a desktop.
 *
 * This overlay was `z-50`, which is UNDER the app's navigation (`fixed z-[70]`): the last registrants in
 * the list sat behind the bottom nav bar and could not be reached. Reported from the Forms page with a
 * screenshot, and it is the third time that number has caused it — see the layer scale in
 * `app/globals.css`, where `nobo-layer-modal` is the answer to "is this above the nav?".
 *
 * `88dvh` rather than `88vh` on the panel: mobile browsers include the collapsing address bar in `vh`, so a
 * `vh` sheet is taller than the visible area and its bottom edge is off-screen even with nothing over it.
 */
export default function RegistrantsModal({
  formId,
  formTitle,
  accent = '#1d4ed8',
  onClose,
}: {
  formId: string;
  formTitle: string;
  accent?: string;
  onClose: () => void;
}) {
  const [payload, setPayload] = React.useState<RegistrationsPayload | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState('');

  const load = React.useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`/api/forms/${formId}/registrations?limit=200`, { cache: 'no-store' });
      const json = (await res.json()) as RegistrationsPayload;
      if (!res.ok || json?.ok === false) {
        setError(json?.error || `Could not load the registrations (${res.status}).`);
        setPayload(null);
      } else {
        setPayload(json);
        if (json?.error) setError(json.error);
      }
    } catch (err: any) {
      setError(String(err?.message ?? err));
      setPayload(null);
    } finally {
      setLoading(false);
    }
  }, [formId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const people = payload?.registrants ?? [];

  return (
    <div
      className="nobo-layer-modal fixed inset-0 flex items-end sm:items-center justify-center bg-slate-900/40 p-0 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={`Registrations for ${formTitle}`}
    >
      <div className="nobo-sheet-safe-bottom w-full sm:max-w-2xl max-h-[88dvh] flex flex-col rounded-t-2xl sm:rounded-2xl bg-white shadow-xl">
        <div className="flex items-start gap-3 px-5 py-4 border-b border-slate-100">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-black text-slate-900 truncate">Registered for {formTitle}</h3>
            <p className="mt-0.5 text-xs text-slate-500">
              {loading
                ? 'Reading the list…'
                : payload?.total === 0
                  ? 'Nobody has registered yet.'
                  : `${payload?.total ?? 0} ${payload?.total === 1 ? 'person' : 'people'} — everyone here is already a lead in your CRM.`}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 disabled:opacity-50"
            aria-label="Refresh the list"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100" aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-3">
          {loading ? (
            <div className="flex items-center justify-center py-10 text-slate-400">
              <Loader2 className="animate-spin" size={18} />
            </div>
          ) : error && people.length === 0 ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</div>
          ) : people.length === 0 ? (
            <div className="py-10 text-center">
              <UserX className="mx-auto mb-2 text-slate-300" size={22} />
              <p className="text-sm font-semibold text-slate-700">No registrations yet</p>
              <p className="mx-auto mt-1 max-w-sm text-xs text-slate-500">
                Share the link, or embed the form in a landing page. Every registration lands here and in your CRM the
                moment it arrives.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {people.map((person) => (
                <li key={person.leadId} className="py-3">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold text-slate-900 truncate">{person.name}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-600">
                        {person.phone ? (
                          <a href={`tel:${person.phone}`} className="inline-flex items-center gap-1 hover:text-slate-900">
                            <Phone size={11} /> {person.phone}
                          </a>
                        ) : null}
                        {person.email ? (
                          <a href={`mailto:${person.email}`} className="inline-flex items-center gap-1 hover:text-slate-900">
                            <Mail size={11} /> {person.email}
                          </a>
                        ) : null}
                        <span className="text-slate-400">{when(person.registeredAt)}</span>
                      </div>
                      {person.answers.length > 0 && (
                        <dl className="mt-1.5 grid gap-x-4 gap-y-0.5 text-[11px] sm:grid-cols-2">
                          {person.answers.map((answer) => (
                            <div key={answer.label} className="flex gap-1 min-w-0">
                              <dt className="text-slate-400 shrink-0">{answer.label}:</dt>
                              <dd className="text-slate-700 truncate">{answer.value}</dd>
                            </div>
                          ))}
                        </dl>
                      )}
                      {person.formsRegistered.length > 1 && (
                        <p className="mt-1 text-[10px] font-semibold text-emerald-700">
                          Registered for {person.formsRegistered.length} of your forms in total
                        </p>
                      )}
                    </div>
                    <a
                      href={`/dashboard/crm/${person.leadId}`}
                      className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-50"
                      style={{ color: accent }}
                    >
                      Open <ExternalLink size={10} />
                    </a>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {payload?.note && <p className="mt-2 text-[11px] text-slate-400">{payload.note}</p>}
          {!loading && payload?.hasMore && (
            <p className="mt-2 text-[11px] text-slate-500">
              Showing the first {people.length} of {payload.total}. The rest are in your CRM under this form&apos;s audience.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
