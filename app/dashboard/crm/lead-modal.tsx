'use client'

import { createContext, useContext } from 'react'

/**
 * The CRM lead detail, shown in a modal instead of on its own page.
 *
 * WHY THIS EXISTS
 * Tapping a lead card navigated to `/dashboard/crm/[id]`, which replaces the pipeline you were
 * working in — so checking one lead's history costs you your place in the list. The detail
 * workspace itself is 3,800 lines of very specific behaviour (call logging, follow-ups, WhatsApp
 * templates, sibling-lead paging) that nobody should be asked to reimplement as a "modal version".
 *
 * So the SAME component renders in both places. This context is the only thing that differs:
 *
 *   - rendered by the route, `useLeadModal()` returns null and the component behaves exactly as the
 *     standalone page always has: it reads the id from the URL and its back/next/prev buttons drive
 *     the router;
 *   - rendered inside the CRM list's modal, the context supplies the id (the URL has no `[id]`
 *     segment) and turns those same buttons into modal state changes — next/prev stay inside the
 *     modal, and back closes it, returning you to the pipeline with your scroll position intact.
 *
 * One implementation, two hosts. Nothing about the detail workspace had to be rewritten to get it.
 */
export interface LeadModalApi {
  /** The lead the modal is showing. */
  leadId: string
  /** Show a different lead without leaving the modal (sibling paging). */
  openLead: (leadId: string) => void
  /** Close the modal and return to the pipeline. */
  closeLead: () => void
}

const LeadModalContext = createContext<LeadModalApi | null>(null)

export const LeadModalProvider = LeadModalContext.Provider

/** Null when the detail is rendered as a route rather than inside the CRM list's modal. */
export function useLeadModal(): LeadModalApi | null {
  return useContext(LeadModalContext)
}
