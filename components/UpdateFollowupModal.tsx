'use client'

import React, { useState, useEffect, useRef } from 'react'
import { X, Calendar, User, Building2, PhoneCall, CheckSquare, Clock, Tag, Sparkles, Loader2, AlertCircle } from 'lucide-react'
import { getPropertyTags } from '@/utils/property-tags'
import { getPropertyDisplayLabel } from '@/utils/property-helper'
import { createClient } from '@/utils/supabase/client'
import { categorizeLeadStage } from '@/utils/pipeline-stages'
import { parseCustomFields } from '@/utils/lead-helpers'
import { isBookableActionType } from '@/utils/followup-activity'

export const isPlanPostponedStage = (stage?: string | null): boolean => {
  if (!stage) return false
  return stage.toLowerCase().includes('postponed')
}

export const isNotInterestedOrLostStage = (stage?: string | null): boolean => {
  if (!stage) return false
  const norm = stage.toLowerCase().trim()
  // Plan Postponed is NOT a dead lead — future followups can and should be scheduled
  if (norm === 'plan postponed' || norm.includes('postponed')) return false

  const cat = categorizeLeadStage(stage)
  if (cat === 'not_interested' || cat === 'trash') return true
  return (
    norm === 'dealer' ||
    norm === 'lost/ni' ||
    norm === 'lost' ||
    norm === 'already purchased' ||
    norm === 'different requirement' ||
    norm === 'unqualified' ||
    norm.includes('not interested') ||
    norm.includes('lost') ||
    norm.includes('junk') ||
    norm.includes('dealer') ||
    norm.includes('purchased') ||
    norm.includes('fake') ||
    norm.includes('wrong')
  )
}

/**
 * IS THE NEXT-ACTION DATE REQUIRED?
 *
 * THE BUG THIS EXISTS TO PREVENT (reported from a real CRM: a lead in Deal/Token,
 * "No Followup Needed" clicked, Save did nothing at all)
 * ---------------------------------------------------------------------------------
 * The date input carried `required={!isClosedStatus && !isPostponed}`, and the
 * "🚫 No Followup Needed" button deliberately empties that same input. On an active
 * stage (Deal/Token is not a closed stage) the input was therefore required AND empty,
 * so the browser's own form validation silently refused the submit: no request, no
 * error state, no spinner, nothing. A dead button that looks alive.
 *
 * Two states cannot both be true: "there is a next action date" and "no follow-up is
 * needed". The rule is stated once, here, and the JSX reads it — so the field can never
 * again be required in the one case where the user just told us it must stay empty.
 */
export function isNextActionRequired(input: { stage?: string | null; noFutureFollowup: boolean }): boolean {
  if (input.noFutureFollowup) return false
  if (isNotInterestedOrLostStage(input.stage)) return false
  if (isPlanPostponedStage(input.stage)) return false
  return true
}

export function formatFriendlyDateWithDay(dateStr?: string | null): string | null {
  if (!dateStr) return null
  try {
    const d = new Date(dateStr)
    if (isNaN(d.getTime())) return null
    
    // e.g. "Sat, 06 Sep 2026 • 11:00 AM"
    const weekday = d.toLocaleDateString('en-US', { weekday: 'short' })
    const day = d.getDate().toString().padStart(2, '0')
    const month = d.toLocaleDateString('en-US', { month: 'short' })
    const year = d.getFullYear()
    
    let hours = d.getHours()
    const minutes = d.getMinutes().toString().padStart(2, '0')
    const ampm = hours >= 12 ? 'PM' : 'AM'
    hours = hours % 12
    hours = hours ? hours : 12
    const formattedHours = hours.toString().padStart(2, '0')

    return `${weekday}, ${day} ${month} ${year} • ${formattedHours}:${minutes} ${ampm}`
  } catch (e) {
    return null
  }
}

export const formatLocalIso = (d: Date): string => {
  const pad = (n: number) => n.toString().padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

interface UpdateFollowupModalProps {
  isOpen: boolean
  onClose: () => void
  onSuccess?: (updatedData?: any) => void
  lead: any
  properties?: any[]
  teamMembers?: any[]
}

const STAGES = [
  'New Lead',
  'Contacted',
  'Requirement Taken',
  'Visit Planned',
  'Visit Done',
  'Revisit Done',
  'Meeting Planned',
  'Meeting Done',
  'Never Picked',
  'Negotiation',
  'Deal/Token',
  'Dealer',
  'Plan Postponed',
  'Already Purchased',
  'Lost/NI',
  'Different Requirement',
  'Appointment Booked'
]

const FOLLOWUP_TYPES = ['Call', 'Visit', 'Revisit', 'Closing Meeting', 'Home Meeting', 'WhatsApp', 'Email']
const NEXT_ACTION_TYPES = ['Call', 'Visit', 'Revisit', 'Closing Meeting', 'Home Meeting']
const CLIENT_STATUSES = ['Hot', 'Warm', 'Cold']
const BUDGET_OPTIONS = [
  'Under 50 Lakhs',
  '50 Lakhs - 1 Crore',
  '1 Crore - 2 Crore',
  '2 Crore - 5 Crore',
  '5 Crore+'
]

let cachedInventoryProperties: any[] | null = null

export default function UpdateFollowupModal({
  isOpen,
  onClose,
  onSuccess,
  lead,
  properties = [],
  teamMembers = []
}: UpdateFollowupModalProps) {
  const [isDnp, setIsDnp] = useState(false)
  const [followupType, setFollowupType] = useState('Call')
  const [followupDate, setFollowupDate] = useState('')
  const [leadStage, setLeadStage] = useState('New Lead')
  const [clientStatus, setClientStatus] = useState('Warm')
  const [selectedPropertyId, setSelectedPropertyId] = useState('')
  const [budget, setBudget] = useState('')
  const [remarks, setRemarks] = useState('')
  
  // Next Action fields
  const [nextActionDate, setNextActionDate] = useState('')
  const [nextActionType, setNextActionType] = useState('Call')
  const [assignedTo, setAssignedTo] = useState('')
  const [nextRemarks, setNextRemarks] = useState('')
  const [remindMe, setRemindMe] = useState(true)
  const [noFutureFollowup, setNoFutureFollowup] = useState(false)
  const nextActionRef = useRef<HTMLDivElement>(null)

  const [loading, setLoading] = useState(false)
  const isSubmittingRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [localProperties, setLocalProperties] = useState<any[]>(properties)

  useEffect(() => {
    const loadProperties = async () => {
      // 1. If properties prop provided from parent, use it
      if (properties && properties.length > 0) {
        setLocalProperties(properties)
        cachedInventoryProperties = properties
        return
      }

      // 2. If already cached in module memory, reuse immediately without network overhead
      if (cachedInventoryProperties && cachedInventoryProperties.length > 0) {
        setLocalProperties(cachedInventoryProperties)
        return
      }

      // 3. Fetch properties via /api/inventory API route (bypasses browser RLS blocks)
      try {
        const res = await fetch('/api/inventory')
        const data = await res.json()
        if (data.success && Array.isArray(data.properties) && data.properties.length > 0) {
          cachedInventoryProperties = data.properties
          setLocalProperties(data.properties)
          return
        }
      } catch (e) {}

      // 4. Fallback: Query Supabase directly
      try {
        const supabase = createClient()
        const { data } = await supabase
          .from('properties')
          .select('id, title, tags, configurations')
          .order('created_at', { ascending: false })

        if (data && data.length > 0) {
          cachedInventoryProperties = data
          setLocalProperties(data)
        }
      } catch (e) {
        console.error("UpdateFollowupModal property fetch error:", e)
      }
    }

    if (isOpen) {
      loadProperties()
    }
  }, [isOpen, properties])

  const getTomorrowDefaultIso = (baseDate = new Date()) => {
    const tomorrow = new Date(baseDate)
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(11, 0, 0, 0)
    return formatLocalIso(tomorrow)
  }

  useEffect(() => {
    if (lead && isOpen) {
      setError(null)
      setIsDnp(false)
      setNoFutureFollowup(false)

      const cf = parseCustomFields(lead.custom_fields)
      const rawCurrentStage = (lead.pipeline_stage || lead.status || '').trim()
      const rawNorm = rawCurrentStage.toLowerCase()
      const isFresh = !rawNorm || ['new', 'new lead', 'new_lead', 'fresh', 'new inquiry', 'uncontacted', 'unprocessed'].includes(rawNorm)

      // When an agent opens followup modal to log an interaction on a fresh lead, default stage to Contacted!
      setLeadStage(isFresh ? 'Contacted' : (rawCurrentStage || 'Contacted'))
      setClientStatus(lead.client_status || cf.client_status || 'Warm')
      setSelectedPropertyId(lead.property_id || '')
      setBudget(lead.budget || '')
      setAssignedTo(lead.assigned_to || '')
      setRemarks('')
      setNextRemarks('')

      // Always reset followupType and nextActionType to 'Call' by default when opening for a lead
      setFollowupType('Call')
      setNextActionType(cf.next_action_type || 'Call')

      // Default dates
      const now = new Date()
      setFollowupDate(formatLocalIso(now))
      
      // Intelligent Next Action Date: Preserve existing action date if available, or default to tomorrow 11 AM!
      const existingDate = lead.next_followup || cf.next_action_date || lead.next_action_date
      let initialNextDate = ''
      if (existingDate) {
        try {
          const d = new Date(existingDate)
          if (!isNaN(d.getTime())) {
            initialNextDate = formatLocalIso(d)
          }
        } catch (e) {}
      }
      if (!initialNextDate) {
        initialNextDate = getTomorrowDefaultIso(now)
      }
      setNextActionDate(initialNextDate)
    }
  }, [lead, isOpen])

  if (!isOpen || !lead) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmittingRef.current) return
    isSubmittingRef.current = true
    setLoading(true)
    setError(null)

    const supabase = createClient()
    const isClosedStatus = isNotInterestedOrLostStage(leadStage)
    const isPostponed = isPlanPostponedStage(leadStage)
    const hasNextAction = !noFutureFollowup && !!nextActionDate && nextActionDate.trim() !== ''

    if (!isClosedStatus && !isPostponed && !hasNextAction && !noFutureFollowup) {
      setError('Next Action Date & Time is required for active/ongoing leads. Please select a date or choose "No Followup Needed".')
      setLoading(false)
      isSubmittingRef.current = false
      nextActionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      return
    }

    let parsedIsoNextAction: string | null = null
    if (hasNextAction) {
      try {
        const d = new Date(nextActionDate)
        if (!isNaN(d.getTime())) {
          parsedIsoNextAction = d.toISOString()
        }
      } catch (e) {
        parsedIsoNextAction = null
      }
    }

    // A next action is a commitment, so a date already in the past is a typo — usually a
    // month/day mix-up ("11/17" meant 17 Nov) or a stale value carried over from the last
    // call (the field is pre-filled from the lead's existing date). Those typos used to be
    // saved verbatim and then re-read as the follow-up's own timestamp, which pushed real work
    // out of "today".
    //
    // Not applied when the date will be discarded anyway: closing a lead (Lost/NI, Closed,
    // Postponed) clears the next action, and blocking there would stop an agent closing a lead
    // whose old date has simply gone stale.
    if (parsedIsoNextAction && !isClosedStatus && !isPostponed && !noFutureFollowup) {
      const nextMs = new Date(parsedIsoNextAction).getTime()
      const fiveMinutesAgo = Date.now() - 5 * 60 * 1000
      const oneYearAhead = Date.now() + 366 * 24 * 60 * 60 * 1000
      if (nextMs < fiveMinutesAgo) {
        setError('The Next Action date is in the past. Pick a future date and time for the next follow-up.')
        setLoading(false)
        isSubmittingRef.current = false
        nextActionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
      if (nextMs > oneYearAhead) {
        setError('The Next Action date is more than a year away. Check the month and day.')
        setLoading(false)
        isSubmittingRef.current = false
        nextActionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
    }

    // Bookable next actions (meeting / visit / appointment) must carry a booking time, or the
    // appointment is invisible in every booking view — the "book a meeting at 9pm" case.
    const isBookableNextAction = parsedIsoNextAction ? isBookableActionType(nextActionType) : false

    // One save, one identity. Every retry of this submit reuses it, so the API can recognise
    // a repeat and the offline fallback can tell "my write landed" from "my write did not".
    const writeId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `w-${Date.now()}-${Math.random().toString(36).slice(2)}`

    const currentStageNorm = (lead.pipeline_stage || lead.status || '').toLowerCase().trim()
    const isCurrentFresh = (
      !currentStageNorm ||
      ['new', 'new lead', 'new_lead', 'fresh', 'new inquiry', 'uncontacted', 'unprocessed'].includes(currentStageNorm)
    )
    const stageNorm = (leadStage || '').toLowerCase().trim()
    const isChosenFresh = !stageNorm || ['new', 'new lead', 'new_lead', 'fresh'].includes(stageNorm)

    const effectiveStage = isDnp 
      ? (isCurrentFresh ? 'Contacted' : (lead.pipeline_stage || lead.status || 'Contacted')) 
      : (isChosenFresh ? 'Contacted' : leadStage)
    const effectiveStatus = effectiveStage
    const effectivePipelineStage = effectiveStage

    const payload = {
      action: 'update_followup',
      leadId: lead.id,
      isDnp,
      followupType,
      followupDate,
      leadStatus: effectiveStatus,
      pipelineStage: effectivePipelineStage,
      clientStatus: isDnp ? lead.client_status : clientStatus,
      propertyId: selectedPropertyId || null,
      budget: budget || null,
      remarks: remarks || '',
      nextActionRemark: nextRemarks || null,
      nextRemarks: nextRemarks || null,
      nextActionDate: parsedIsoNextAction,
      nextActionType: parsedIsoNextAction ? nextActionType : null,
      assignedTo: assignedTo || null,
      remindMe: parsedIsoNextAction ? remindMe : false,
      writeId
    }

    try {
      let sessionToken: string | null = null
      let currentUserId: string | null = null
      try {
        const sessionPromise = supabase.auth.getSession()
        const sessionTimeout = new Promise<any>((resolve) => setTimeout(() => resolve({ data: { session: null } }), 2500))
        const { data: { session } } = await Promise.race([sessionPromise, sessionTimeout])
        if (session) {
          sessionToken = session.access_token
          currentUserId = session.user?.id || null
        }
      } catch (e) {}

      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (sessionToken) headers['Authorization'] = `Bearer ${sessionToken}`

      // A follow-up must be written exactly once.
      //
      // The old code aborted the request after 12s and then unconditionally ran a direct
      // Supabase fallback. Aborting is a client-side act: the server kept running and usually
      // committed anyway. The result was two follow-ups, two history rows a second apart (one
      // attributed "by <name>" and one not) and a followup_count incremented twice — which is
      // what made reps think somebody else was editing their leads.
      //
      // Now a timeout is treated as "unknown", and we ask the database whether this exact save
      // (identified by `writeId`) landed before deciding to write again.
      const postFollowup = async (signal?: AbortSignal) => {
        const res = await fetch('/api/crm/followup', {
          method: 'POST',
          headers,
          signal,
          body: JSON.stringify({
            ...payload,
            // Only ever the authenticated user. This used to fall back to the lead's assignee,
            // so a save made without a resolved session was credited to somebody else.
            userId: currentUserId || undefined
          })
        })
        if (res.ok) return { ok: true as const }
        const errData = await res.json().catch(() => null)
        return { ok: false as const, status: res.status, error: errData?.error || `Server returned error (${res.status})` }
      }

      /** Did a write carrying this writeId reach the lead? */
      const didMyWriteLand = async (): Promise<boolean> => {
        try {
          const readPromise = supabase
            .from('leads')
            .select('custom_fields')
            .eq('id', lead.id)
            .maybeSingle()
          const timeout = new Promise<any>((resolve) => setTimeout(() => resolve(null), 6000))
          const result: any = await Promise.race([readPromise, timeout])
          if (!result?.data?.custom_fields) return false
          let cf = result.data.custom_fields
          for (let i = 0; i < 3 && typeof cf === 'string'; i += 1) {
            try { cf = JSON.parse(cf) } catch { return false }
          }
          return Boolean(cf && cf.last_write_id === writeId)
        } catch {
          return false
        }
      }

      let saveSuccess = false
      let failureMessage: string | null = null
      // A 4xx is the server refusing this save on its merits (bad date, bad permission).
      // Retrying or writing around it would store something the server just rejected.
      let rejectedByServer = false

      // Attempt 1 — with a timeout, but a timeout no longer means "did not save".
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 12000)
        try {
          const outcome = await postFollowup(controller.signal)
          if (outcome.ok) {
            saveSuccess = true
          } else {
            failureMessage = outcome.error
            if (outcome.status >= 400 && outcome.status < 500) rejectedByServer = true
          }
        } finally {
          clearTimeout(timer)
        }
      } catch (fetchErr: any) {
        const isNetworkDisconnect =
          fetchErr?.name === 'AbortError' ||
          fetchErr?.message?.includes('Failed to fetch') ||
          fetchErr?.message?.includes('NetworkError')

        if (!isNetworkDisconnect) {
          // A real server rejection (validation, permissions) — surface it, never paper over it.
          throw fetchErr
        }
        failureMessage = fetchErr?.message || 'Request interrupted'
        console.warn('[UpdateFollowupModal] Request did not complete in time; verifying whether it landed...')
      }

      // Attempt 1 timed out or errored in transit: ask the database before doing anything else.
      if (!saveSuccess && !rejectedByServer) {
        const landed = await didMyWriteLand()
        if (landed) {
          console.log('[UpdateFollowupModal] The save did land — not writing a second time.')
          saveSuccess = true
        }
      }

      // Attempt 2 — one clean retry with the same writeId. The API is idempotent on it, so a
      // duplicate cannot be created even if attempt 1 was still committing.
      if (!saveSuccess && !rejectedByServer && currentUserId) {
        try {
          const outcome = await postFollowup()
          if (outcome.ok) {
            saveSuccess = true
            failureMessage = null
          } else {
            failureMessage = outcome.error
            if (outcome.status >= 400 && outcome.status < 500) rejectedByServer = true
          }
        } catch (retryErr: any) {
          failureMessage = retryErr?.message || 'Retry failed'
        }

        if (!saveSuccess && !rejectedByServer && (await didMyWriteLand())) {
          saveSuccess = true
          failureMessage = null
        }
      }

      // The server refused this save on its merits — tell the agent, do not route around it.
      if (!saveSuccess && rejectedByServer) {
        throw new Error(failureMessage || 'The follow-up was rejected. Please check the details and try again.')
      }

      // Last resort: a direct write, but only with a real actor and only for this one save.
      // Refusing here is better than writing a follow-up under the wrong person's name.
      if (!saveSuccess) {
        if (!currentUserId) {
          throw new Error(
            failureMessage ||
              'Your session has expired. Please sign in again so the follow-up is recorded against your name.'
          )
        }
        console.warn('[UpdateFollowupModal] API unreachable; writing directly with the signed-in user id.')

        let cf = lead.custom_fields || {}
        if (typeof cf === 'string') {
          try { cf = JSON.parse(cf) } catch (e) { cf = {} }
        }

        cf = {
          ...cf,
          last_followup_at: new Date().toISOString(),
          last_followup_type: isDnp ? 'Call (DNP)' : followupType,
          last_call_dnp: isDnp,
          client_status: clientStatus,
          last_remark: remarks || null,
          last_followup_remark: remarks || null,
          last_followup_by: currentUserId,
          last_write_id: writeId,
          followup_count: (cf.followup_count || 0) + 1,
          next_action_date: parsedIsoNextAction,
          next_action_type: parsedIsoNextAction ? nextActionType : null,
          next_action_remark: nextRemarks || null,
          next_remarks: nextRemarks || null,
          pipeline_stage: payload.pipelineStage,
          status: payload.leadStatus
        }

        if (isBookableNextAction && parsedIsoNextAction) {
          cf.booked_time = parsedIsoNextAction
          cf.booked_at = new Date().toISOString()
          cf.booked_by = currentUserId
        }

        // Resolve the actor's name so the note block and the history row are attributable.
        // Offline-written notes used to carry no "by <name>", which is why follow-ups logged
        // this way could not be credited to the person who actually made them.
        let actorName = ''
        try {
          const { data: actorProfile } = await supabase
            .from('profiles')
            .select('full_name, email')
            .eq('id', currentUserId)
            .maybeSingle()
          actorName = actorProfile?.full_name || actorProfile?.email || ''
        } catch {}

        let newNotes = lead.notes || ''
        const formattedDateStr = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
        const byClause = actorName ? ` by ${actorName}` : ''
        if (isDnp) {
          const dnpNote = `[⚠️ Call Not Picked - DNP (${formattedDateStr})${byClause}]: Next action scheduled for ${parsedIsoNextAction ? new Date(parsedIsoNextAction).toLocaleString('en-IN') : 'None'}.${remarks ? ` Remarks: ${remarks}` : ''}`
          newNotes = dnpNote + (newNotes ? `\n\n${newNotes}` : '')
        } else if (remarks && remarks.trim()) {
          const remNote = `[📝 Followup (${followupType}) - ${formattedDateStr}${byClause}]: Stage: ${payload.pipelineStage}. ${remarks.trim()}${nextRemarks ? ` | Next: ${nextRemarks}` : ''}`
          newNotes = remNote + (newNotes ? `\n\n${newNotes}` : '')
        }

        const directUpdate: Record<string, any> = {
          status: payload.leadStatus,
          pipeline_stage: payload.pipelineStage,
          next_followup: parsedIsoNextAction,
          custom_fields: cf,
          notes: newNotes
        }
        if (selectedPropertyId) directUpdate.property_id = selectedPropertyId
        if (budget) directUpdate.budget = budget
        if (assignedTo) directUpdate.assigned_to = assignedTo

        const dbUpdatePromise = supabase
          .from('leads')
          .update(directUpdate)
          .eq('id', lead.id)

        const dbTimeout = new Promise<any>((_, reject) => 
          setTimeout(() => reject(new Error('Database update timed out. Please check your network connection.')), 8000)
        )

        const { error: dbErr } = await Promise.race([dbUpdatePromise, dbTimeout])

        if (dbErr) {
          throw new Error(dbErr.message || 'Failed to save followup to database.')
        }

        try {
          await supabase.from('lead_history').insert({
            lead_id: lead.id,
            // `currentUserId` is guaranteed non-null here (checked above). It used to fall back
            // to `lead.assigned_to`, which silently credited one agent's work to another.
            user_id: currentUserId,
            actor_id: currentUserId,
            action_type: isDnp ? 'REMARK' : 'FOLLOWUP',
            description: `📝 Followup (${followupType}) updated${byClause}. Stage: ${payload.pipelineStage}.${remarks ? ` Remarks: ${remarks}` : ''}${parsedIsoNextAction ? ` Next Action: ${nextActionType} on ${new Date(parsedIsoNextAction).toLocaleString()}` : ''}`
          })
        } catch (hErr) {}

        saveSuccess = true
      }

      const existingCustomFields = parseCustomFields(lead.custom_fields)
      const safeNextActionDate = (parsedIsoNextAction && !isNaN(new Date(parsedIsoNextAction).getTime())) ? parsedIsoNextAction : null

      const updatedPayload = {
        id: lead.id,
        status: payload.leadStatus,
        pipeline_stage: payload.pipelineStage,
        next_followup: safeNextActionDate,
        notes: (lead.notes || '') + (remarks ? `\n[Followup (${followupType})]: ${remarks}` : ''),
        custom_fields: {
          ...existingCustomFields,
          last_followup_at: new Date().toISOString(),
          last_followup_type: isDnp ? 'Call (DNP)' : followupType,
          last_call_dnp: isDnp,
          next_action_date: safeNextActionDate,
          next_action_type: safeNextActionDate ? nextActionType : null,
          next_action_remark: nextRemarks || null,
          next_remarks: nextRemarks || null,
          last_remark: remarks || null,
          last_followup_remark: remarks || null
        }
      }

      if (onSuccess) {
        try {
          onSuccess(updatedPayload)
        } catch (onSuccessErr) {
          console.error('[UpdateFollowupModal] Error in onSuccess callback:', onSuccessErr)
        }
      }

      // Safe asynchronous dismissal to ensure parent render loop has scheduled before modal DOM teardown
      setTimeout(() => {
        try {
          onClose()
        } catch (closeErr) {
          console.error('[UpdateFollowupModal] Error in onClose callback:', closeErr)
        }
      }, 0)
    } catch (err: any) {
      console.error('[UpdateFollowupModal] Save error:', err)
      setError(err.message || 'Failed to save followup. Please check your internet connection and try again.')
    } finally {
      setLoading(false)
      isSubmittingRef.current = false
    }
  }

  return (
    <div className="fixed inset-0 z-[99999] flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-md overflow-y-auto animate-in fade-in duration-200 pb-24 sm:pb-8">
      <div className="relative w-full max-w-3xl bg-white border border-slate-200 rounded-3xl shadow-2xl overflow-hidden my-auto">
        
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 bg-slate-50 border-b border-slate-100">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 rounded-xl bg-blue-50 text-blue-600 border border-blue-200">
              <PhoneCall className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-lg font-bold text-slate-900">Update Followup</h3>
              <p className="text-xs text-slate-500">Lead: <span className="text-slate-800 font-bold">{lead.name || 'Unnamed Prospect'}</span> ({lead.phone || 'No Phone'})</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-6 max-h-[80vh] overflow-y-auto custom-scrollbar">
          
          {error && (
            <div className="flex items-center space-x-2 p-4 bg-rose-500/10 border border-rose-500/20 rounded-xl text-rose-400 text-sm">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* DNP Checkbox Header Banner */}
          <div className={`p-4 rounded-2xl border transition-all ${isDnp ? 'bg-amber-50 border-amber-300' : 'bg-slate-50 border-slate-200'}`}>
            <label className="flex items-center space-x-3 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={isDnp}
                onChange={(e) => setIsDnp(e.target.checked)}
                className="w-5 h-5 rounded border-slate-300 bg-white text-amber-600 focus:ring-amber-500 cursor-pointer"
              />
              <div>
                <span className="text-sm font-bold text-slate-900">Call Not Picked (DNP)</span>
                <p className="text-xs text-slate-500">
                  {isDnp ? 'Check this if the client did not answer. Enables quick retry scheduling.' : 'Check if the lead did not answer the phone call.'}
                </p>
              </div>
            </label>
          </div>

          {/* Full Followup Section (Hidden if DNP is checked) */}
          {!isDnp ? (
            <div className="space-y-6">
              
              {/* Row 1: Followup Type, Date & Single Unified Lead Status / Stage */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    Followup Type <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={followupType}
                    onChange={(e) => setFollowupType(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                  >
                    {FOLLOWUP_TYPES.map(t => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    Followup Date & Time <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="datetime-local"
                    value={followupDate}
                    onChange={(e) => setFollowupDate(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                  />
                  {followupDate && (
                    <div className="mt-1.5 text-[11px] font-bold text-blue-700 bg-blue-50/90 border border-blue-200/60 px-2.5 py-1 rounded-lg flex items-center gap-1.5 w-fit">
                      <Calendar className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                      <span>{formatFriendlyDateWithDay(followupDate)}</span>
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    Lead Status / Stage <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={leadStage}
                    onChange={(e) => {
                      const newStage = e.target.value
                      setLeadStage(newStage)
                      if (isNotInterestedOrLostStage(newStage)) {
                        // Clear next action date when picking not interested/lost stage
                        setNextActionDate('')
                      } else if (isPlanPostponedStage(newStage)) {
                        // For Plan Postponed: preserve any user-entered date; if empty, suggest 1 month ahead
                        if (!nextActionDate) {
                          const t = new Date()
                          t.setMonth(t.getMonth() + 1)
                          t.setHours(11, 0, 0, 0)
                          const pad = (num: number) => num.toString().padStart(2, '0')
                          setNextActionDate(`${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}`)
                        }
                      } else if (!nextActionDate) {
                        // Re-initialize default tomorrow date if switching back to active stage
                        const n = new Date()
                        const t = new Date(n)
                        t.setDate(t.getDate() + 1)
                        t.setHours(11, 0, 0, 0)
                        const pad = (num: number) => num.toString().padStart(2, '0')
                        setNextActionDate(`${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}`)
                      }
                    }}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-extrabold text-blue-700 focus:outline-none focus:border-blue-500 focus:bg-white"
                  >
                    {STAGES.map(s => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Row 2: Project, Budget, Client Status */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">Primary Project</label>
                  <select
                    value={selectedPropertyId}
                    onChange={(e) => setSelectedPropertyId(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                  >
                    <option value="">-- Choose Project --</option>
                    {localProperties.map(p => (
                      <option key={p.id} value={p.id}>
                        {getPropertyDisplayLabel(p)}
                      </option>
                    ))}
                  </select>
                  {(() => {
                    const selProp = localProperties.find(p => p.id === selectedPropertyId);
                    const tags = selProp ? getPropertyTags(selProp) : [];
                    if (tags.length === 0) return null;
                    return (
                      <p className="text-[11px] font-semibold text-blue-600 mt-1 truncate">
                        🏷️ Internal Tags: {tags.join(', ')}
                      </p>
                    );
                  })()}
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">Budget Range</label>
                  <select
                    value={budget}
                    onChange={(e) => setBudget(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                  >
                    <option value="">-- Choose Budget --</option>
                    {BUDGET_OPTIONS.map(b => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">Client Rating Status</label>
                  <div className="flex items-center space-x-2">
                    {CLIENT_STATUSES.map(cs => (
                      <button
                        type="button"
                        key={cs}
                        onClick={() => setClientStatus(cs)}
                        className={`flex-1 py-2 rounded-xl text-xs font-bold border transition-all ${
                          clientStatus === cs
                            ? cs === 'Hot'
                              ? 'bg-rose-50 text-rose-600 border-rose-300'
                              : cs === 'Warm'
                              ? 'bg-amber-50 text-amber-600 border-amber-300'
                              : 'bg-blue-50 text-blue-600 border-blue-300'
                            : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {cs === 'Hot' ? '🔥 Hot' : cs === 'Warm' ? '⚡ Warm' : '❄️ Cold'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Followup Detail / Remarks */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  Followup Detail & Key Discussion Points <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <textarea
                  rows={3}
                  placeholder="Enter notes on what was discussed during the call, client requirements, timeline, etc."
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl p-3.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white resize-none"
                />
              </div>
            </div>
          ) : (
            /* DNP View Banner */
            <div className="space-y-3">
              <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl flex items-center space-x-3 text-amber-900 text-sm">
                <PhoneCall className="w-5 h-5 text-amber-600 shrink-0" />
                <span>Call marked as <strong>Did Not Pick (DNP)</strong>. Schedule the next follow up attempt below.</span>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  Optional DNP Call Note / Remarks
                </label>
                <input
                  type="text"
                  placeholder="e.g. Call rang full, tried twice, or customer hung up"
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                />
              </div>
            </div>
          )}

          {/* Section: Next Action (Always visible, optional for Not Interested / Closed / Postponed stages, required for active stages) */}
          {(() => {
            const isClosedStatus = isNotInterestedOrLostStage(leadStage)
            const isPostponed = isPlanPostponedStage(leadStage)

            return (
              <div ref={nextActionRef} className="pt-4 border-t border-slate-100 space-y-4">
                <div className="flex items-center space-x-2">
                  <Clock className="w-4 h-4 text-blue-600" />
                  <h4 className="text-sm font-extrabold text-slate-900">Next Action Schedule</h4>
                  {noFutureFollowup ? (
                    <span className="text-[10px] font-bold text-rose-700 bg-rose-50 px-2 py-0.5 rounded-md border border-rose-200">
                      🚫 No follow-up
                    </span>
                  ) : isPostponed ? (
                    <span className="text-[10px] font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-md border border-amber-200">
                      Recommended for Plan Postponed
                    </span>
                  ) : isClosedStatus ? (
                    <span className="text-[10px] font-bold text-slate-600 bg-slate-100 px-2 py-0.5 rounded-md border border-slate-200">
                      Optional for {leadStage}
                    </span>
                  ) : (
                    <span className="text-[10px] font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-200">
                      Required
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1.5">
                      Next Action Date & Time {isNextActionRequired({ stage: leadStage, noFutureFollowup }) && <span className="text-rose-500">*</span>}
                    </label>
                    <input
                      type="datetime-local"
                      /*
                       * `required` IS PART OF THE FEATURE, NOT DECORATION.
                       *
                       * It used to be `!isClosedStatus && !isPostponed`, which stayed TRUE after the
                       * agent pressed "🚫 No Followup Needed" — a button whose whole job is to empty
                       * this field. The browser then refused the submit on its own: no request, no
                       * spinner, no error, nothing. Reported from a live CRM as "it is not submitting
                       * or saving" on a Deal/Token lead. See `isNextActionRequired`.
                       */
                      required={isNextActionRequired({ stage: leadStage, noFutureFollowup })}
                      value={nextActionDate}
                      onChange={(e) => {
                        setNextActionDate(e.target.value)
                        // Typing a date and "no follow-up" contradict each other; the date wins,
                        // because it is the more specific statement. Without this the form could be
                        // submitted with a date on screen that is silently thrown away.
                        if (e.target.value) setNoFutureFollowup(false)
                      }}
                      onFocus={() => {
                        if (!nextActionDate) {
                          setNextActionDate(getTomorrowDefaultIso())
                          setNoFutureFollowup(false)
                        }
                      }}
                      onClick={() => {
                        if (!nextActionDate) {
                          setNextActionDate(getTomorrowDefaultIso())
                          setNoFutureFollowup(false)
                        }
                      }}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                    />
                    {noFutureFollowup && (
                      <div className="mt-1.5 text-[11px] font-bold text-rose-700 bg-rose-50 border border-rose-200 px-2.5 py-1.5 rounded-lg flex items-center gap-1.5">
                        <span className="shrink-0">🚫</span>
                        <span>No follow-up will be scheduled. Saving clears this lead&apos;s next action.</span>
                      </div>
                    )}
                    {nextActionDate ? (
                      <div className="mt-1.5 text-[11px] font-bold text-blue-700 bg-blue-50/90 border border-blue-200/60 px-2.5 py-1 rounded-lg flex items-center gap-1.5 w-fit">
                        <Calendar className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                        <span>{formatFriendlyDateWithDay(nextActionDate)}</span>
                      </div>
                    ) : (isClosedStatus || isPostponed) ? (
                      <p className="text-[11px] text-slate-500 font-medium mt-1">Optional: Leave blank if no future followup is needed.</p>
                    ) : null}

                    {/* Quick date shortcuts */}
                    <div className="flex items-center gap-1.5 mt-2 flex-wrap">
                      <button
                        type="button"
                        onClick={() => {
                          const t = new Date()
                          t.setHours(t.getHours() + 2)
                          setNextActionDate(formatLocalIso(t))
                          setNoFutureFollowup(false)
                        }}
                        className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 transition-colors cursor-pointer"
                        title="Set reminder for 2 hours from now"
                      >
                        +2 Hours
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const t = new Date()
                          t.setHours(t.getHours() + 6)
                          setNextActionDate(formatLocalIso(t))
                          setNoFutureFollowup(false)
                        }}
                        className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 transition-colors cursor-pointer"
                        title="Set reminder for 6 hours from now"
                      >
                        +6 Hours
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const t = new Date()
                          t.setDate(t.getDate() + 1)
                          t.setHours(11, 0, 0, 0)
                          setNextActionDate(formatLocalIso(t))
                          setNoFutureFollowup(false)
                        }}
                        className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-100 hover:bg-blue-50 hover:text-blue-700 text-slate-600 border border-slate-200 transition-colors cursor-pointer"
                      >
                        Tomorrow 11 AM
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const t = new Date()
                          t.setDate(t.getDate() + 2)
                          t.setHours(11, 0, 0, 0)
                          setNextActionDate(formatLocalIso(t))
                          setNoFutureFollowup(false)
                        }}
                        className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-100 hover:bg-blue-50 hover:text-blue-700 text-slate-600 border border-slate-200 transition-colors cursor-pointer"
                      >
                        +2 Days
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const t = new Date()
                          t.setDate(t.getDate() + 7)
                          t.setHours(11, 0, 0, 0)
                          setNextActionDate(formatLocalIso(t))
                          setNoFutureFollowup(false)
                        }}
                        className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-100 hover:bg-blue-50 hover:text-blue-700 text-slate-600 border border-slate-200 transition-colors cursor-pointer"
                      >
                        +1 Week
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const t = new Date()
                          t.setMonth(t.getMonth() + 1)
                          t.setHours(11, 0, 0, 0)
                          setNextActionDate(formatLocalIso(t))
                          setNoFutureFollowup(false)
                        }}
                        className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 transition-colors cursor-pointer"
                        title="Set followup for 1 month later"
                      >
                        +1 Month
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const t = new Date()
                          t.setMonth(t.getMonth() + 2)
                          t.setHours(11, 0, 0, 0)
                          setNextActionDate(formatLocalIso(t))
                          setNoFutureFollowup(false)
                        }}
                        className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 transition-colors cursor-pointer"
                        title="Set followup for 2 months later"
                      >
                        +2 Months
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const t = new Date()
                          t.setMonth(t.getMonth() + 3)
                          t.setHours(11, 0, 0, 0)
                          setNextActionDate(formatLocalIso(t))
                          setNoFutureFollowup(false)
                        }}
                        className="px-2 py-0.5 text-[10px] font-bold rounded-md bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 transition-colors cursor-pointer"
                        title="Set followup for 3 months later"
                      >
                        +3 Months
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setNextActionDate('')
                          setNoFutureFollowup(true)
                        }}
                        className={`px-2 py-0.5 text-[10px] font-bold rounded-md border transition-colors cursor-pointer ${
                          noFutureFollowup || !nextActionDate
                            ? 'bg-rose-50 text-rose-700 border-rose-300'
                            : 'bg-slate-100 hover:bg-slate-200 text-slate-600 border-slate-200'
                        }`}
                        title="Do not schedule any future follow-up for this lead"
                      >
                        🚫 No Followup Needed
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1.5">
                      Next Action {isNextActionRequired({ stage: leadStage, noFutureFollowup }) && <span className="text-rose-500">*</span>}
                    </label>
                    <select
                      value={nextActionType}
                      onChange={(e) => setNextActionType(e.target.value)}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                    >
                      {NEXT_ACTION_TYPES.map(t => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                    {/*
                      The "book a meeting at 9pm" trap. An agent writes the appointment into the
                      remark, leaves the next action as a plain Call, and the lead is saved with
                      no booked_time — so the meeting never appears in any appointment view and
                      silently lapses. Nudge them before they save.
                    */}
                    {/meet|meeting|appointment|demo|site visit/i.test(`${remarks} ${nextRemarks}`) &&
                      !isBookableActionType(nextActionType) &&
                      !isClosedStatus &&
                      !isPostponed && (
                        <p className="mt-1.5 text-[11px] font-semibold text-amber-700 flex items-start gap-1">
                          <AlertCircle size={12} className="mt-0.5 shrink-0" />
                          <span>
                            You mentioned a meeting or visit. Choose <strong>Visit</strong>,{' '}
                            <strong>Revisit</strong>, <strong>Closing Meeting</strong> or{' '}
                            <strong>Home Meeting</strong> so it is booked on the calendar — otherwise
                            it stays a plain call and will not show under appointments.
                          </span>
                        </p>
                      )}
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1.5">Assigned To</label>
                    <select
                      value={assignedTo}
                      onChange={(e) => setAssignedTo(e.target.value)}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                    >
                      <option value="">Me (Current User)</option>
                      {teamMembers.map(m => (
                        <option key={m.id} value={m.id}>{m.full_name || m.business_name || m.email || 'Team Member'}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">Next Action Remarks / Reminder Notes</label>
                  <input
                    type="text"
                    placeholder="e.g. Try calling again in the afternoon / send project brochure beforehand"
                    value={nextRemarks}
                    onChange={(e) => setNextRemarks(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-900 font-medium focus:outline-none focus:border-blue-500 focus:bg-white"
                  />
                </div>

                <div className="flex items-center space-x-2 pt-1">
                  <input
                    type="checkbox"
                    id="remindMe"
                    checked={remindMe}
                    onChange={(e) => setRemindMe(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  <label htmlFor="remindMe" className="text-xs font-semibold text-slate-700 cursor-pointer">
                    Send automated push reminder before next action time
                  </label>
                </div>
              </div>
            )
          })()}

          {/* Bottom inline error so agent ALWAYS sees validation or network errors even when scrolled to bottom */}
          {error && (
            <div className="flex items-center space-x-2 p-3.5 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-semibold animate-in fade-in duration-200">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
              <span>{error}</span>
            </div>
          )}

          {/* Buttons */}
          <div className="flex items-center justify-end space-x-3 pt-4 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2.5 text-sm font-bold text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-xl transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="flex items-center space-x-2 px-6 py-2.5 text-sm font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-xl transition-all shadow-md shadow-blue-600/20 active:scale-95"
            >
              {loading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Saving...</span>
                </>
              ) : (
                <>
                  <CheckSquare className="w-4 h-4" />
                  <span>Save Followup</span>
                </>
              )}
            </button>
          </div>

        </form>
      </div>
    </div>
  )
}
