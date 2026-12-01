'use client'

import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { 
  Search, Phone, MessageCircle, RefreshCw, Upload, 
  Plus, CheckCircle2, X, Download, Trash2, UserPlus, Eye,
  Clock, Bell, Users, Shuffle, Mail, Tag, Loader2, Filter, ChevronDown, ChevronUp, SlidersHorizontal, FileText, Send, HelpCircle, Target, Calendar,
  LayoutGrid, List, PhoneCall, PhoneOff, RotateCcw, History, ArrowRightLeft, Layers, FileSpreadsheet, Sparkles
} from 'lucide-react'
import { getPropertyDisplayLabel } from '@/utils/property-helper'
import { createClient } from '@/utils/supabase/client'
import TestNotificationBtn from '@/components/TestNotificationBtn'
import { toast } from 'sonner'
import WhatsAppTemplateMediaPicker from '@/components/WhatsAppTemplateMediaPicker'
import CallFeedbackModal from '@/components/CallFeedbackModal'
import UpdateFollowupModal from '@/components/UpdateFollowupModal'
import LeadHistoryModal from '@/components/LeadHistoryModal'
import GroupLeadDistributionModal from '@/components/GroupLeadDistributionModal'
import DownloadLeadsModal from '@/components/DownloadLeadsModal'
import LeadProfilePage from './[id]/page'
import { LeadModalProvider } from './lead-modal'
import CsvImportModal from '@/components/CsvImportModal'
import LeadScoreBadge from '@/components/LeadScoreBadge'
import LeadAdPreviewModal from '@/components/LeadAdPreviewModal'
import CRMErrorBoundary from '@/components/CRMErrorBoundary'
import { syncAndroidCallLogs } from '@/utils/callTracking'
import { DEFAULT_PIPELINE_STAGES, PipelineStageConfig, categorizeLeadStage, extractStagesFromProfile } from '@/utils/pipeline-stages'
import { parseCustomFields, getLeadFollowupCount, getLeadReopenCount, isLeadLastStatusDnp, getLeadNextActionRemark } from '@/utils/lead-helpers'
import { isHistoryRestrictedForViewer } from '@/utils/lead-visibility'
import { openPhoneDialer } from '@/utils/dialer'
import VoipCallingModal from '@/components/VoipCallingModal'
import {
  batchesOf,
  eagerPageIndexes,
  loadMoreLabel,
  loadProgressLabel,
  mergePages,
  orderLeadsDesc,
  pageRange,
  remainingPageIndexes,
} from '@/lib/crm/lead-pagination'
import CrmDialerTab from '@/components/CrmDialerTab'
import SearchableSelect from '@/components/SearchableSelect'
import type { SearchableSelectOption } from '@/components/SearchableSelect'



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


// Campaign / form / stage names arrive from Meta, from the DB and from lead rows, so
// they routinely differ only by surrounding or repeated whitespace and casing.
// Every filter comparison goes through this normaliser so a campaign that is ACTIVE
// in Meta is still recognised as active when the lead row spells it differently.
function normalizeFilterLabel(value: any): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * People lists are shown alphabetically.
 *
 * Team members arrived in whatever order the query returned — effectively the order they were invited
 * — so picking a name from an "Assigned Agent" list meant scanning it or typing. A list of people has no
 * meaningful intrinsic order; the only useful one is the one the reader can predict.
 *
 * `numeric` keeps "Agent 2" before "Agent 10", and `sensitivity: 'base'` ignores case.
 */
function sortByDisplayName<T extends { business_name?: any; full_name?: any; email?: any }>(people: T[]): T[] {
  const label = (p: T) => String(p?.business_name || p?.full_name || p?.email || '')
  return [...people].sort((a, b) =>
    label(a).localeCompare(label(b), undefined, { sensitivity: 'base', numeric: true })
  )
}

function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) { 
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function formatCallPhone(phoneRaw: string | null | undefined): string {
  if (!phoneRaw) return '';
  let clean = phoneRaw.trim();
  if (clean.startsWith('+')) return clean;
  let digits = clean.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.substring(1);
  }
  if (digits.length === 10) {
    return `+91${digits}`;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+${digits}`;
  }
  return `+${digits}`;
}

function hasLeadVisited(lead: any): boolean {
  if (!lead) return false;
  let cf = lead.custom_fields;
  if (cf && typeof cf === 'string') {
    try { while (typeof cf === 'string') cf = JSON.parse(cf); } catch (e) {}
  }
  if (cf?.has_visited === true || cf?.visited === true) return true;
  const stage = (lead.status || lead.pipeline_stage || '').toLowerCase().trim();
  if (
    stage.includes('planned') || 
    stage.includes('scheduled') || 
    stage.includes('booked') || 
    stage.includes('not visited') || 
    stage.includes('cancelled')
  ) {
    return false;
  }
  if (
    stage === 'visit done' || 
    stage === 'visited' || 
    stage === 'revisit done' || 
    stage === 're-visited' || 
    stage === 'revisit' || 
    stage === 'appointment done' ||
    stage.includes('visit done') || 
    stage.includes('site visit done') || 
    stage.includes('revisit done') || 
    stage.includes('appointment done')
  ) {
    return true;
  }
  return false;
}

function isGenericDnpText(text: string): boolean {
  if (!text) return false;
  const t = text.trim().toLowerCase();
  if (t === 'call not picked (dnp)' || t === 'call not picked' || t === 'dnp' || t === 'did not pick') return true;
  if (t.startsWith('next action scheduled for') && !t.includes('remarks:')) return true;
  return false;
}

function getLeadLastRemark(lead: any, currentRole?: string): string | null {
  if (!lead) return null;
  let cf = lead.custom_fields;
  if (cf && typeof cf === 'string') {
    try { while (typeof cf === 'string') cf = JSON.parse(cf); } catch (e) {}
  }

  const isAgent = isHistoryRestrictedForViewer(currentRole);
  const cutoff = cf?.history_visible_from;

  // For Agents:
  if (isAgent && cutoff) {
    // If history is hidden for this agent up to cutoff, don't show pre-transfer remarks
    const cutoffTime = new Date(cutoff).getTime();
    const tFollowup = cf?.last_followup_at ? new Date(cf.last_followup_at).getTime() : 0;
    const tAction = cf?.last_action_date ? new Date(cf.last_action_date).getTime() : 0;
    const tLastCall = lead.last_call_at ? new Date(lead.last_call_at).getTime() : 0;
    const latestActivity = Math.max(tFollowup, tAction, tLastCall);
    if (latestActivity === 0 || latestActivity < cutoffTime) {
      return null;
    }
  }
  
  // 1. Explicit latest followup / action remarks take priority only if NOT generic DNP text
  if (cf?.last_followup_remark && typeof cf.last_followup_remark === 'string' && cf.last_followup_remark.trim() && !isGenericDnpText(cf.last_followup_remark)) {
    if (isAgent && cutoff) {
      const cutoffTime = new Date(cutoff).getTime();
      const tFollowup = cf?.last_followup_at ? new Date(cf.last_followup_at).getTime() : 0;
      if (tFollowup < cutoffTime) return null;
    }
    return cf.last_followup_remark.trim();
  }
  if (cf?.last_remark && typeof cf.last_remark === 'string' && cf.last_remark.trim() && !isGenericDnpText(cf.last_remark)) {
    return cf.last_remark.trim();
  }
  if (lead.last_followup_remark && typeof lead.last_followup_remark === 'string' && lead.last_followup_remark.trim() && !isGenericDnpText(lead.last_followup_remark)) {
    return lead.last_followup_remark.trim();
  }
  if (lead.last_call_remark && typeof lead.last_call_remark === 'string' && lead.last_call_remark.trim() && !isGenericDnpText(lead.last_call_remark)) {
    return lead.last_call_remark.trim();
  }

  // 2. Parse from notes: look for actual human written remarks (skip purely automated DNP logs)
  if (lead.notes && typeof lead.notes === 'string' && lead.notes.trim()) {
    if (isAgent && cutoff) {
      const cutoffTime = new Date(cutoff).getTime();
      const tFollowup = cf?.last_followup_at ? new Date(cf.last_followup_at).getTime() : 0;
      if (tFollowup < cutoffTime) return null;
    }

    const notesStr = lead.notes.trim();
    const entries = notesStr.split(/\n\n+|---+|\n(?=\[\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4})/);

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i].trim();
      if (!entry) continue;
      const lower = entry.toLowerCase();

      if (
        lower.startsWith('[opening remarks]') || 
        lower.startsWith('advertisment') || 
        lower.startsWith('[followups taken]') ||
        lower.startsWith('lead created from')
      ) {
        continue;
      }

      const isDnpLog = lower.includes('call not picked') || lower.includes('dnp') || lower.includes('did not pick');

      let body = entry.includes(']:') ? entry.split(']:').slice(1).join(']:').trim() : entry;
      if (body.startsWith('Stage:')) {
        const dotIdx = body.indexOf('.');
        if (dotIdx !== -1) body = body.slice(dotIdx + 1).trim();
      }
      if (body.startsWith('Status:')) {
        const dotIdx = body.indexOf('.');
        if (dotIdx !== -1) body = body.slice(dotIdx + 1).trim();
      }

      let manualRemarkPortion = '';
      if (body.includes('Remarks:')) {
        const remIdx = body.indexOf('Remarks:');
        manualRemarkPortion = body.slice(remIdx + 8).trim();
      }

      // If it's a DNP log, only accept if there is an explicit human remark
      if (isDnpLog) {
        if (manualRemarkPortion && !isGenericDnpText(manualRemarkPortion)) {
          return manualRemarkPortion;
        }
        // Skip pure DNP log to search for earlier manual notes
        continue;
      }

      const candidate = manualRemarkPortion || body || entry;
      if (candidate && !isGenericDnpText(candidate)) {
        return candidate;
      }
    }

    if (notesStr.includes('[Last Remarks]:')) {
      const parts = notesStr.split('[Last Remarks]:');
      const lastSection = parts[parts.length - 1].split(/\[Followups Taken\]:|\[Next Action\]:|\[Opening Remarks\]:/i)[0].trim();
      if (lastSection && !isGenericDnpText(lastSection)) return lastSection;
    }
  }

  if (lead.voice_call_summary && typeof lead.voice_call_summary === 'string' && lead.voice_call_summary.trim() && !isGenericDnpText(lead.voice_call_summary)) {
    return `🎙️ AI Call: ${lead.voice_call_summary.trim()}`;
  }
  if (lead.summary && typeof lead.summary === 'string' && lead.summary.trim() && !isGenericDnpText(lead.summary)) {
    return lead.summary.trim();
  }
  if (cf?.notes && typeof cf.notes === 'string' && cf.notes.trim() && !isGenericDnpText(cf.notes)) {
    return cf.notes.trim();
  }

  return null;
}

function getLeadLastAttemptDate(lead: any): Date | null {
  if (!lead) return null;
  let cf = lead.custom_fields;
  if (cf && typeof cf === 'string') {
    try { while (typeof cf === 'string') cf = JSON.parse(cf); } catch (e) {}
  }
  const tFollowup = cf?.last_followup_at ? new Date(cf.last_followup_at).getTime() : 0;
  const tAction = cf?.last_action_date ? new Date(cf.last_action_date).getTime() : 0;
  const tCallInitiated = cf?.last_call_initiated_at ? new Date(cf.last_call_initiated_at).getTime() : 0;
  const tLastCall = lead.last_call_at ? new Date(lead.last_call_at).getTime() : 0;
  
  const lastAttempt = Math.max(tFollowup, tAction, tCallInitiated, tLastCall);
  if (lastAttempt > 0) return new Date(lastAttempt);
  return null;
}

function formatIsoDatesInText(text: any): string {
  if (!text) return '';
  const safeStr = typeof text === 'string' ? text : String(text);
  return safeStr.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, (match) => {
    try {
      const d = new Date(match);
      if (!isNaN(d.getTime())) {
        return d.toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
      }
    } catch (e) {}
    return match;
  });
}

function CRMPageContent() {
  const supabase = useMemo(() => createClient(), [])
  const router = useRouter()
  const searchParams = useSearchParams()
  const rawImpersonateId = searchParams.get('impersonate')
  const impersonateId = useMemo(() => {
    if (!rawImpersonateId) return null
    const cleaned = rawImpersonateId.trim().replace(/\s+/g, '-')
    return cleaned !== 'null' && cleaned !== 'undefined' ? cleaned : null
  }, [rawImpersonateId])
  
  // --- ROLE & HIERARCHY STATE ---
  const [role, setRole] = useState<'super_admin' | 'agency' | 'client' | 'admin' | 'agent'>('admin')
  const [team, setTeam] = useState<any[]>([])
  const [parentAdminId, setParentAdminId] = useState<string | null>(null)
  const [userId, setUserId] = useState<string | null>(null)
  const [targetUserId, setTargetUserId] = useState<string | null>(null)
  const [isAssigning, setIsAssigning] = useState(false)
  const [autoCallNewLeads, setAutoCallNewLeads] = useState(false)
  const [callingVoipLeadId, setCallingVoipLeadId] = useState<string | null>(null)

  // Only real admins may use the destructive/ownership controls (delete,
  // bulk transfer, distribution). This list previously contained all five roles,
  // so it was a constant `true` and every gate guarded by it was dead code —
  // removing the intended restriction on `agent`/`client` accounts entirely.
  const isAdminLike = ['super_admin', 'agency', 'admin'].includes(role)

  // --- CRM STATE (100% Live Real-Time Database Data) ---
  const [leads, setLeads] = useState<any[]>([])
  const [totalLeadsCount, setTotalLeadsCount] = useState<number>(0)
  /** How many leads are actually in memory (the page shows all of these). */
  const [loadedLeadCount, setLoadedLeadCount] = useState<number>(0)
  const [loadingRemaining, setLoadingRemaining] = useState(false)
  const leadPagesRef = useRef<Map<number, any[]>>(new Map())
  const leadFilterRef = useRef<((q: any) => any) | null>(null)
  const loadingRemainingRef = useRef(false)
  const [properties, setProperties] = useState<any[]>([])
  const [campaigns, setCampaigns] = useState<any[]>([])
  const [loading, setLoading] = useState<boolean>(true)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [isSyncingCalls, setIsSyncingCalls] = useState(false)
  const [showMobileCrmActions, setShowMobileCrmActions] = useState(false)

  // Clean up any old cache keys on mount
  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.removeItem('nobogent_crm_leads_cache')
        sessionStorage.removeItem('nobogent_crm_total_count')
        // Retired filter: it was applied to the lead list but never had any UI, so a
        // stale value silently hid leads with no way to clear it. Drop the leftovers.
        localStorage.removeItem('crm_filter_csv_audience')
        sessionStorage.removeItem('crm_filter_csv_audience')
      } catch (e) {}
    }
  }, [])
  const [assignedCampaigns, setAssignedCampaigns] = useState<string[]>([])
  const [activeMediaModal, setActiveMediaModal] = useState<any>(null)
  const [adPreviewLead, setAdPreviewLead] = useState<any | null>(null)

  // --- FILTER STATE ---
  const [sortOrder, setSortOrder] = useState<'last_attempted' | 'received_newest' | 'received_oldest' | 'crm_newest' | 'score_highest' | 'newest' | 'oldest'>(() => {
    if (typeof window !== 'undefined') {
      return (localStorage.getItem('crm_sort_order') || sessionStorage.getItem('crm_sort_order') || 'received_newest') as any
    }
    return 'received_newest'
  })
  const [customStages, setCustomStages] = useState<PipelineStageConfig[]>(DEFAULT_PIPELINE_STAGES)
  
  // 5 Primary Sections: all | fresh | ongoing | not_interested | dialer
  const [activeSection, setActiveSectionState] = useState<'all' | 'fresh' | 'ongoing' | 'not_interested' | 'dialer'>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('crm_section') || sessionStorage.getItem('crm_section')
      if (saved && ['all', 'fresh', 'ongoing', 'not_interested', 'dialer'].includes(saved)) {
        return saved as any
      }
      const legacyStage = sessionStorage.getItem('crm_stage')
      if (legacyStage) {
        if (legacyStage === 'All Leads') return 'all'
        if (legacyStage.includes('Lost') || legacyStage.includes('NI')) return 'not_interested'
        if (legacyStage === 'New Lead' || legacyStage === 'New') return 'fresh'
        return 'ongoing'
      }
    }
    return 'all'
  })
  
  const setActiveSection = (section: 'all' | 'fresh' | 'ongoing' | 'not_interested' | 'dialer') => {
    setActiveSectionState(section)
    setSelectedSpecificStage('ALL')
    setCurrentPageState(1)
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem('crm_section', section)
        sessionStorage.setItem('crm_section', section)
        sessionStorage.setItem('crm_page', '1')
      } catch (e) {}
    }
  }

  // Softphone VoIP Calling Modal State
  // The lead being shown in the detail modal, or null. Driven by state rather than the URL on
  // purpose: opening a lead must not cost the operator their place in the pipeline.
  const [modalLeadId, setModalLeadId] = useState<string | null>(null)
  const [voipModalData, setVoipModalData] = useState<{ isOpen: boolean; phone: string; name?: string; leadId?: string } | null>(null)

  const handleOpenVoipCallingModal = (leadOrPhone: any, name?: string, leadId?: string) => {
    if (typeof leadOrPhone === 'string') {
      setVoipModalData({ isOpen: true, phone: leadOrPhone, name, leadId })
    } else if (leadOrPhone) {
      const lead = leadOrPhone
      const phone = lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || ''
      setVoipModalData({ isOpen: true, phone, name: lead.name, leadId: lead.id })
    }
  }

  // Legacy activeStage fallback
  const activeStage = activeSection === 'fresh' ? 'New Lead' : activeSection === 'all' ? 'All Leads' : activeSection

  const [selectedSpecificStage, setSelectedSpecificStage] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_stage') || sessionStorage.getItem('crm_filter_stage') || 'ALL'
    }
    return 'ALL'
  })

  // Stages available for the active section filter
  const availableStagesForSection = useMemo(() => {
    if (activeSection === 'ongoing') {
      const ongoingStages = customStages.filter(s => s.category === 'ongoing')
      const hasNewLead = ongoingStages.some(s => s.id === 'new_lead' || s.name === 'New Lead')
      if (!hasNewLead) {
        return [{ id: 'new_lead', name: 'New Lead', category: 'ongoing' as any }, ...ongoingStages]
      }
      return ongoingStages
    }
    if (activeSection === 'not_interested') {
      return customStages.filter(s => s.category === 'not_interested')
    }
    if (activeSection === 'fresh') {
      return customStages.filter(s => s.category === 'fresh')
    }
    return customStages
  }, [activeSection, customStages])

  // Auto-validate selectedSpecificStage when activeSection or available stages change
  useEffect(() => {
    if (selectedSpecificStage && selectedSpecificStage !== 'ALL' && activeSection !== 'all') {
      const isValid = availableStagesForSection.some(s => s.name.toLowerCase() === selectedSpecificStage.toLowerCase())
      if (!isValid) {
        setSelectedSpecificStage('ALL')
      }
    }
  }, [activeSection, availableStagesForSection, selectedSpecificStage])

  /**
   * The search box, the campaign picker, the form picker and the CSV/list picker were the filters
   * that did NOT survive leaving the CRM. Opening a lead unmounts this page; coming back re-mounted
   * it with these four at their defaults while the agent/stage/DNP filters (which are persisted)
   * came back — so a filtered list appeared to "lose the filter" the moment you looked at a lead.
   * They read from storage on mount now, and the persist effect below writes them like the rest.
   */
  const [searchQuery, setSearchQuery] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_search') ?? sessionStorage.getItem('crm_filter_search') ?? ''
    }
    return ''
  })
  const [fullRemarkModal, setFullRemarkModal] = useState<{ leadName: string; remark: string; attemptDate?: Date | null } | null>(null)
  const [selectedCampaigns, setSelectedCampaigns] = useState<string[]>(() => {
    if (typeof window !== 'undefined') {
      const raw = localStorage.getItem('crm_filter_campaigns') ?? sessionStorage.getItem('crm_filter_campaigns')
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string')
        } catch {
          /* a corrupt value is not worth a broken page */
        }
      }
    }
    return []
  })
  const [isCampaignFilterOpen, setIsCampaignFilterOpen] = useState(false)
  const [campaignFilterSearch, setCampaignFilterSearch] = useState('')
  const campaignFilterRef = useRef<HTMLDivElement>(null)

  // Click outside listener to close campaign dropdown
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (campaignFilterRef.current && !campaignFilterRef.current.contains(event.target as Node)) {
        setIsCampaignFilterOpen(false)
      }
    }
    if (isCampaignFilterOpen) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [isCampaignFilterOpen])

  const [selectedForm, setSelectedForm] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_form') ?? sessionStorage.getItem('crm_filter_form') ?? ''
    }
    return ''
  })
  const [isFormFilterOpen, setIsFormFilterOpen] = useState(false)
  const [formFilterSearch, setFormFilterSearch] = useState('')
  const formFilterRef = useRef<HTMLDivElement>(null)

  /**
   * Which uploaded CSV a lead came from.
   *
   * `leads.csv_audience` holds the audience name the import stamped on the row
   * (CsvImportModal writes the file/audience name there), and it can carry MORE
   * THAN ONE tag — "ALL Leads 6001-12000, All Plots campaigns" — because the
   * audiences screen merges a lead into another list. So a match is "any tag in
   * that comma-separated list equals the chosen file", never string equality.
   *
   * Deliberately NOT persisted to storage. A previous version of this filter was
   * removed for exactly that reason: it was applied to the list with no UI, so a
   * stale persisted value silently hid leads with no way to clear it. It lives in
   * component state and shows as a chip in the active-filters bar.
   */
  const [selectedCsvAudience, setSelectedCsvAudience] = useState(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_csv') ?? sessionStorage.getItem('crm_filter_csv') ?? ''
    }
    return ''
  })

  /** Split a lead's csv_audience into its tags, trimmed and de-duplicated. */
  const csvAudienceTags = (lead: any): string[] => {
    const raw = lead?.csv_audience
    if (!raw || typeof raw !== 'string') return []
    return Array.from(
      new Set(
        raw
          .split(',')
          .map((tag: string) => tag.trim())
          .filter(Boolean)
      )
    )
  }

  // Click outside listener to close form dropdown
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (formFilterRef.current && !formFilterRef.current.contains(event.target as Node)) {
        setIsFormFilterOpen(false)
      }
    }
    if (isFormFilterOpen) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [isFormFilterOpen])
  // Whether the filter panel is open survives too: coming back to a filtered list with the panel
  // collapsed makes it look as though nothing is filtered.
  /**
   * The filters sheet always starts CLOSED.
   *
   * It used to restore whatever the storage said, which turned a full-screen modal into a trap: open
   * Filters once, and from then on every visit to the CRM — including a reload — dropped you inside a
   * modal covering the list, with no Escape handler to get out. The filter VALUES are still remembered
   * (those are genuinely useful); only the "sheet is open" flag is not.
   */
  const [showFilters, setShowFilters] = useState(false)
  // Clear the flag older sessions left behind, so nobody stays stuck inside the sheet.
  useEffect(() => {
    try {
      localStorage.removeItem('crm_show_filters')
      sessionStorage.removeItem('crm_show_filters')
    } catch {}
  }, [])

  // Escape closes the sheet, the way every other modal on the web behaves.
  useEffect(() => {
    if (!showFilters) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowFilters(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [showFilters])
  const [isMobileControlsCollapsed, setIsMobileControlsCollapsed] = useState(true)

  // --- VIEW MODE & DNP MANAGER STATE ---
  const [viewMode, setViewMode] = useState<'cards' | 'table'>(() => {
    if (typeof window !== 'undefined') {
      return (sessionStorage.getItem('crm_view_mode') as 'cards' | 'table') || 'cards'
    }
    return 'cards'
  })

  const setViewModeState = (mode: 'cards' | 'table') => {
    setViewMode(mode)
    if (typeof window !== 'undefined') {
      sessionStorage.setItem('crm_view_mode', mode)
    }
  }

  const [selectedDnpFilter, setSelectedDnpFilter] = useState<'ALL' | 'DNP_ONLY' | 'DNP_1' | 'DNP_2' | 'DNP_3PLUS' | 'NO_DNP'>(() => {
    if (typeof window !== 'undefined') {
      return (localStorage.getItem('crm_filter_dnp') || sessionStorage.getItem('crm_filter_dnp') || 'ALL') as any
    }
    return 'ALL'
  })
  const [selectedNextActionFilter, setSelectedNextActionFilter] = useState<'ALL' | 'HAS_ACTION' | 'TODAY' | 'OVERDUE' | 'UPCOMING' | 'NO_ACTION'>(() => {
    if (typeof window !== 'undefined') {
      return (localStorage.getItem('crm_filter_next_action') || sessionStorage.getItem('crm_filter_next_action') || 'ALL') as any
    }
    return 'ALL'
  })
  const [selectedNextActionType, setSelectedNextActionType] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_next_action_type') || sessionStorage.getItem('crm_filter_next_action_type') || 'ALL'
    }
    return 'ALL'
  })
  const [selectedAgentFilter, setSelectedAgentFilter] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_agent') || sessionStorage.getItem('crm_filter_agent') || 'ALL'
    }
    return 'ALL'
  })
  const [selectedDateRange, setSelectedDateRange] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_date_range') || sessionStorage.getItem('crm_filter_date_range') || 'ALL'
    }
    return 'ALL'
  })
  const [callFeedbackLead, setCallFeedbackLead] = useState<any>(null)
  const [updateFollowupLead, setUpdateFollowupLead] = useState<any>(null)
  const [historyLead, setHistoryLead] = useState<any>(null)
  const [isGroupDistributionModalOpen, setIsGroupDistributionModalOpen] = useState(false)
  const [isDownloadLeadsModalOpen, setIsDownloadLeadsModalOpen] = useState(false)
  const [isCsvImportModalOpen, setIsCsvImportModalOpen] = useState(false)
  const [csvImportHeaders, setCsvImportHeaders] = useState<string[]>([])
  const [csvImportRows, setCsvImportRows] = useState<string[][]>([])
  const [csvImportFileName, setCsvImportFileName] = useState('')
  
  // --- FILTERED BULK TRANSFER MODAL STATE ---
  const [isFilteredBulkTransferModalOpen, setIsFilteredBulkTransferModalOpen] = useState(false)
  const [filteredTransferFromIds, setFilteredTransferFromIds] = useState<string[]>(['ALL'])
  const [filteredTransferStage, setFilteredTransferStage] = useState<string[]>([])
  const [filteredTransferDnp, setFilteredTransferDnp] = useState<string>('ALL')
  const [filteredTransferDateRange, setFilteredTransferDateRange] = useState<string>('ALL')
  // Stage / Campaign / Form are multi-select: an admin may send leads from several campaigns to a
  // teammate in one pass. `[]` means "every one", which is what the All row clears to (the API
  // treats `[]` and the legacy 'ALL' identically).
  const [filteredTransferCampaign, setFilteredTransferCampaign] = useState<string[]>([])
  const [filteredTransferForm, setFilteredTransferForm] = useState<string[]>([])
  const [filteredTransferTargetAgentId, setFilteredTransferTargetAgentId] = useState<string>('')
  const [filteredTransferMaxLimit, setFilteredTransferMaxLimit] = useState<string>('')
  const [filteredTransferDeleteHistory, setFilteredTransferDeleteHistory] = useState<boolean>(false)
  const [filteredTransferKeepActions, setFilteredTransferKeepActions] = useState<boolean>(true)
  // Flexibility: the sender picks where the lead LANDs, and whether a fresh lead also gets a fresh attempt budget.
  const [filteredTransferTargetStage, setFilteredTransferTargetStage] = useState<string>('New Lead')
  const [filteredTransferResetAttempts, setFilteredTransferResetAttempts] = useState<boolean>(true)
  const [isExecutingFilteredTransfer, setIsExecutingFilteredTransfer] = useState<boolean>(false)
  const [previewCount, setPreviewCount] = useState<number | null>(null)
  const [isLoadingPreview, setIsLoadingPreview] = useState<boolean>(false)

  useEffect(() => {
    if (!isFilteredBulkTransferModalOpen) return

    const fetchPreview = async () => {
      setIsLoadingPreview(true)
      try {
        const res = await fetch('/api/crm/bulk-transfer', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            useFilters: true,
            previewOnly: true,
            fromAgentIds: filteredTransferFromIds,
            // Arrays; `[]` = no filter on that field. The preview must send the same shapes as
            // the execute call below, otherwise it counts a different set of leads than it moves.
            filterStage: filteredTransferStage,
            filterDnp: filteredTransferDnp,
            filterDateRange: filteredTransferDateRange,
            filterCampaign: filteredTransferCampaign,
            filterForm: filteredTransferForm,
            maxLimit: filteredTransferMaxLimit ? parseInt(filteredTransferMaxLimit, 10) : 0,
            impersonateId
          })
        })
        const data = await res.json()
        if (res.ok && data.success) {
          setPreviewCount(data.previewCount)
        } else {
          setPreviewCount(0)
        }
      } catch (e) {
        setPreviewCount(0)
      } finally {
        setIsLoadingPreview(false)
      }
    }

    const timer = setTimeout(fetchPreview, 250)
    return () => clearTimeout(timer)
  }, [
    isFilteredBulkTransferModalOpen,
    filteredTransferFromIds,
    filteredTransferStage,
    filteredTransferDnp,
    filteredTransferDateRange,
    filteredTransferCampaign,
    filteredTransferForm,
    filteredTransferMaxLimit
  ])

  const handleExecuteFilteredBulkTransfer = async () => {
    if (!filteredTransferTargetAgentId) {
      toast.error('Please select a target team member to reassign leads to.')
      return
    }

    setIsExecutingFilteredTransfer(true)
    try {
      const res = await fetch('/api/crm/bulk-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          useFilters: true,
          targetAgentId: filteredTransferTargetAgentId,
          fromAgentIds: filteredTransferFromIds,
          filterStage: filteredTransferStage,
          filterDnp: filteredTransferDnp,
          filterDateRange: filteredTransferDateRange,
          filterCampaign: filteredTransferCampaign,
          filterForm: filteredTransferForm,
          maxLimit: filteredTransferMaxLimit ? parseInt(filteredTransferMaxLimit, 10) : 0,
          deleteHistory: filteredTransferDeleteHistory,
          // Hide the history AND start the lead fresh, at whichever stage the sender chose.
          resetStage: filteredTransferDeleteHistory,
          targetStage: filteredTransferDeleteHistory ? filteredTransferTargetStage : undefined,
          resetAttempts: filteredTransferDeleteHistory ? filteredTransferResetAttempts : false,
          transferWithScheduledActions: filteredTransferKeepActions,
          impersonateId
        })
      })

      const data = await res.json()
      if (res.ok && data.success) {
        const moved = typeof data.updatedCount === 'number' ? data.updatedCount : data.transferredCount
        const parts = [`Transferred ${moved} lead(s) to ${data.targetAgentName}`]
        if (data.stageResetCount) parts.push(`${data.stageResetCount} reset to a fresh stage`)
        if (data.scheduledActionsClearedCount) parts.push(`${data.scheduledActionsClearedCount} had a stale scheduled action cleared`)
        toast.success(parts.join(' · '))
        if (data.failedCount || data.skippedCount) {
          toast.warning(
            `${data.failedCount || 0} failed and ${data.skippedCount || 0} were skipped out of ${data.transferredCount} selected.` +
              (data.updateErrors?.length ? ` First error: ${data.updateErrors[0]}` : '')
          )
        }
        setIsFilteredBulkTransferModalOpen(false)
        fetchLeads(true)
      } else {
        toast.error(data.error || 'Failed to transfer leads')
      }
    } catch (err: any) {
      toast.error('Error during transfer: ' + err.message)
    } finally {
      setIsExecutingFilteredTransfer(false)
    }
  }
  
  const [currentPage, setCurrentPageState] = useState(() => {
    if (typeof window !== 'undefined') {
      const p = sessionStorage.getItem('crm_page')
      return p ? parseInt(p, 10) : 1
    }
    return 1
  })
  
  const setCurrentPage = (page: number) => {
    setCurrentPageState(page)
    if (typeof window !== 'undefined') {
      sessionStorage.setItem('crm_page', page.toString())
    }
  }

  const [pageInputVal, setPageInputVal] = useState(String(currentPage))
  
  // Custom Pagination Limit State (persisted in localStorage)
  const [leadsPerPage, setLeadsPerPageState] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('nobogent_crm_leads_per_page')
      if (saved && !isNaN(parseInt(saved, 10)) && parseInt(saved, 10) > 0) {
        return parseInt(saved, 10)
      }
    }
    return 50
  })

  const setLeadsPerPage = (num: number) => {
    setLeadsPerPageState(num)
    setCurrentPageState(1)
    if (typeof window !== 'undefined') {
      localStorage.setItem('nobogent_crm_leads_per_page', num.toString())
      sessionStorage.setItem('crm_page', '1')
    }
  }

  // CRM Custom Date Filter State
  const [crmCustomDate, setCrmCustomDate] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_custom_date') || ''
    }
    return ''
  })
  const [crmStartDate, setCrmStartDate] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_start_date') || ''
    }
    return ''
  })
  const [crmEndDate, setCrmEndDate] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('crm_filter_end_date') || ''
    }
    return ''
  })
  const [isCrmDatePickerOpen, setIsCrmDatePickerOpen] = useState<boolean>(false)
  const [crmDateFilterMode, setCrmDateFilterMode] = useState<'single' | 'range'>('single')

  // Auto-persist active filters to localStorage/sessionStorage so refreshes and re-opens never lose applied filters
  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      localStorage.setItem('crm_filter_agent', selectedAgentFilter)
      sessionStorage.setItem('crm_filter_agent', selectedAgentFilter)

      localStorage.setItem('crm_filter_stage', selectedSpecificStage)
      sessionStorage.setItem('crm_filter_stage', selectedSpecificStage)

      localStorage.setItem('crm_filter_date_range', selectedDateRange)
      sessionStorage.setItem('crm_filter_date_range', selectedDateRange)

      localStorage.setItem('crm_filter_dnp', selectedDnpFilter)
      sessionStorage.setItem('crm_filter_dnp', selectedDnpFilter)

      localStorage.setItem('crm_filter_next_action', selectedNextActionFilter)
      sessionStorage.setItem('crm_filter_next_action', selectedNextActionFilter)

      localStorage.setItem('crm_filter_next_action_type', selectedNextActionType)
      sessionStorage.setItem('crm_filter_next_action_type', selectedNextActionType)

      localStorage.setItem('crm_sort_order', sortOrder)
      sessionStorage.setItem('crm_sort_order', sortOrder)

      // The four filters that used to be forgotten on the way back from a lead.
      localStorage.setItem('crm_filter_search', searchQuery)
      sessionStorage.setItem('crm_filter_search', searchQuery)
      localStorage.setItem('crm_filter_campaigns', JSON.stringify(selectedCampaigns))
      sessionStorage.setItem('crm_filter_campaigns', JSON.stringify(selectedCampaigns))
      localStorage.setItem('crm_filter_form', selectedForm)
      sessionStorage.setItem('crm_filter_form', selectedForm)
      localStorage.setItem('crm_filter_csv', selectedCsvAudience)
      sessionStorage.setItem('crm_filter_csv', selectedCsvAudience)
      // The sheet's open state is deliberately NOT stored: see the comment on showFilters above.

      if (crmCustomDate) {
        localStorage.setItem('crm_filter_custom_date', crmCustomDate)
      } else {
        localStorage.removeItem('crm_filter_custom_date')
      }

      if (crmStartDate && crmEndDate) {
        localStorage.setItem('crm_filter_start_date', crmStartDate)
        localStorage.setItem('crm_filter_end_date', crmEndDate)
      } else {
        localStorage.removeItem('crm_filter_start_date')
        localStorage.removeItem('crm_filter_end_date')
      }

    } catch (e) {}
  }, [
    selectedAgentFilter, selectedSpecificStage, selectedDateRange, selectedDnpFilter,
    selectedNextActionFilter, selectedNextActionType, sortOrder, crmCustomDate,
    crmStartDate, crmEndDate, searchQuery, selectedCampaigns, selectedForm, selectedCsvAudience,
    showFilters
  ])

  // Selected From Agent Filter State in Bulk Actions Modal
  const [selectedFromOwnerIds, setSelectedFromOwnerIds] = useState<string[]>([])

  const isFirstRender = useRef(true)
  const isSearchMounted = useRef(false)

  // Sync page input value when currentPage changes
  useEffect(() => {
    setPageInputVal(currentPage.toString())
  }, [currentPage])

  // --- MODAL STATE ---
  const [isSyncModalOpen, setIsSyncModalOpen] = useState(false)
  const [forms, setForms] = useState<any[]>([])
  const [selectedFormId, setSelectedFormId] = useState<string>('')
  const [isLoadingForms, setIsLoadingForms] = useState(false)
  const [isSyncing, setIsSyncing] = useState(false)
  const [pixels, setPixels] = useState<any[]>([])
  const [isLoadingPixels, setIsLoadingPixels] = useState(false)

  const [isAddModalOpen, setIsAddModalOpen] = useState(false)
  const [newLead, setNewLead] = useState({ name: '', phone: '', email: '', notes: '' })
  const [isAdding, setIsAdding] = useState(false)
 
  const [isCampaignAssignModalOpen, setIsCampaignAssignModalOpen] = useState(false)
  const [batchCampaign, setBatchCampaign] = useState('')
  const [batchAgentIds, setBatchAgentIds] = useState<string[]>([])
  const [autoAssignFuture, setAutoAssignFuture] = useState(true)
  
  const [isPushEnabled, setIsPushEnabled] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // --- BULK WHATSAPP STATE ---
  const [selectedLeadIds, setSelectedLeadIds] = useState<string[]>([])
  const [isSendTemplateModalOpen, setIsSendTemplateModalOpen] = useState(false)
  const [approvedTemplates, setApprovedTemplates] = useState<any[]>([])
  const [selectedTemplateName, setSelectedTemplateName] = useState('')
  const [selectedTemplateBody, setSelectedTemplateBody] = useState('')
  const [selectedTemplateLanguage, setSelectedTemplateLanguage] = useState('en_US')
  const [selectedHeaderFormat, setSelectedHeaderFormat] = useState<'IMAGE' | 'VIDEO' | 'DOCUMENT' | null>(null)
  const [selectedHeaderMediaUrl, setSelectedHeaderMediaUrl] = useState('')
  const [isSendingTemplates, setIsSendingTemplates] = useState(false)
  const [isCallingCampaign, setIsCallingCampaign] = useState(false)
  const [templateVarMappings, setTemplateVarMappings] = useState<Record<string, { field: string; customVal: string }>>({})
  const [userBusinessName, setUserBusinessName] = useState('')
  const [userRole, setUserRole] = useState<string>('admin')

  // --- BULK ACTIONS & TRANSFER STATE ---
  const [isBulkActionsModalOpen, setIsBulkActionsModalOpen] = useState(false)
  const [activeBulkTab, setActiveBulkTab] = useState<'transfer' | 'trash'>('transfer')
  const [targetTransferAgentId, setTargetTransferAgentId] = useState<string>('')
  const [deleteHistoryOnTransfer, setDeleteHistoryOnTransfer] = useState<boolean>(false)
  const [transferWithScheduledActions, setTransferWithScheduledActions] = useState<boolean>(true)
  const [isTransferring, setIsTransferring] = useState<boolean>(false)
  const [searchOwnerQuery, setSearchOwnerQuery] = useState('')
  const [searchTeammateQuery, setSearchTeammateQuery] = useState('')

  const selectedLeadsOwnerBreakdown = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number }>()
    selectedLeadIds.forEach(id => {
      const l = leads.find(item => item.id === id)
      if (l) {
        const ownerId = l.assigned_to || l.user_id || 'unassigned'
        const ownerName = team.find(t => t.id === ownerId)?.business_name || (ownerId === 'unassigned' ? 'Unassigned' : 'Unknown Owner')
        const existing = map.get(ownerId) || { id: ownerId, name: ownerName, count: 0 }
        existing.count += 1
        map.set(ownerId, existing)
      }
    })
    return Array.from(map.values())
  }, [selectedLeadIds, leads, team])

  // Auto-populate selectedFromOwnerIds with all current selected leads' owner IDs when opening Bulk Actions Modal
  useEffect(() => {
    if (isBulkActionsModalOpen) {
      const allOwnerIds = selectedLeadsOwnerBreakdown.map(o => o.id).filter(Boolean)
      setSelectedFromOwnerIds(allOwnerIds)
    }
  }, [isBulkActionsModalOpen])

  const handleExecuteBulkTransfer = async () => {
    if (!targetTransferAgentId) {
      return toast.error("Please select a target teammate to transfer leads to.")
    }
    if (selectedLeadIds.length === 0) return

    setIsTransferring(true)
    try {
      const res = await fetch('/api/crm/bulk-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leadIds: selectedLeadIds,
          targetAgentId: targetTransferAgentId,
          deleteHistory: deleteHistoryOnTransfer,
          transferWithScheduledActions,
          fromAgentIds: selectedFromOwnerIds,
          impersonateId
        })
      })

      const data = await res.json()
      if (res.ok && data.success) {
        // Report what actually landed, not what was requested. "Transferred 200" while 12 failed and 40 never reached the
        // Fresh bucket is how a partial transfer stays invisible until someone counts the list by hand.
        const moved = typeof data.updatedCount === 'number' ? data.updatedCount : data.transferredCount
        const parts = [`Transferred ${moved} lead(s) to ${data.targetAgentName}`]
        if (data.stageResetCount) parts.push(`${data.stageResetCount} reset to a fresh stage`)
        if (data.scheduledActionsClearedCount) parts.push(`${data.scheduledActionsClearedCount} had a stale scheduled action cleared`)
        toast.success(parts.join(' · ') + ' 🎉')
        if (data.failedCount || data.skippedCount) {
          toast.warning(
            `${data.failedCount || 0} failed and ${data.skippedCount || 0} were skipped out of ${data.transferredCount} selected.` +
              (data.updateErrors?.length ? ` First error: ${data.updateErrors[0]}` : '')
          )
        }
        setIsBulkActionsModalOpen(false)
        setSelectedLeadIds([])
        setSelectedFromOwnerIds([])
        fetchLeads(true)
      } else {
        toast.error(data.error || 'Failed to transfer leads.')
      }
    } catch (err: any) {
      toast.error('An error occurred during transfer: ' + (err.message || String(err)))
    } finally {
      setIsTransferring(false)
    }
  }

  const handleDeleteSelectedLeads = async () => {
    if (selectedLeadIds.length === 0) return
    try {
      const { error } = await supabase.from('leads').delete().in('id', selectedLeadIds)
      if (error) throw error
      toast.success(`Deleted ${selectedLeadIds.length} lead(s).`)
      setSelectedLeadIds([])
      fetchLeads(true)
    } catch (err: any) {
      toast.error('Failed to delete selected leads: ' + (err.message || String(err)))
    }
  }

  useEffect(() => {
    supabase.auth.getUser().then(({ data: { user } }) => {
      if (user) {
        supabase.from('profiles').select('role, business_name').eq('id', user.id).single().then(({ data }) => {
          if (data?.role) setUserRole(data.role)
          if (data?.business_name) setUserBusinessName(data.business_name)
        })
      }
    })
  }, [supabase])

  const getDetectedTemplateVars = (bodyText: string): number[] => {
    const matches = bodyText.match(/\{\{(\d+)\}\}/g) || []
    const parsed = matches.map((m: string) => parseInt(m.replace(/\D/g, '')))
    return Array.from<number>(new Set(parsed)).sort((a, b) => a - b)
  }

  const fetchApprovedTemplates = async () => {
    try {
      const res = await fetch('/api/whatsapp/templates')
      const data = await res.json()
      if (data.success) {
        setApprovedTemplates(data.templates || [])
      }
    } catch (e) {
      console.error("Failed to fetch templates:", e)
    }
  }

  useEffect(() => {
    if (isSendTemplateModalOpen) {
      fetchApprovedTemplates()
    }
  }, [isSendTemplateModalOpen])

  const handleBulkSendTemplate = async () => {
    if (!selectedTemplateName) return alert("Please select a template")
    setIsSendingTemplates(true)

    const selectedLeads = leads.filter(l => selectedLeadIds.includes(l.id))
    const detectedVars = getDetectedTemplateVars(selectedTemplateBody)
    
    let sentCount = 0
    let failedCount = 0

    for (const lead of selectedLeads) {
      const displayPhone = lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || '';
      if (!displayPhone) continue

      const parameters = detectedVars.map(vNum => {
        const mapping = templateVarMappings[vNum.toString()] || { 
          field: vNum === 1 ? 'name' : vNum === 2 ? 'property_title' : 'business_name', 
          customVal: '' 
        }
        let val = ''
        if (mapping.field === 'custom') val = mapping.customVal || 'Valued Customer'
        else if (mapping.field === 'name') val = lead.name || 'Valued Customer'
        else if (mapping.field === 'phone') val = lead.phone || ''
        else if (mapping.field === 'email') val = lead.email || ''
        else if (mapping.field === 'property_title') val = lead.custom_fields?.property_title || 'Premium Property'
        else if (mapping.field === 'business_name') val = userBusinessName
        else val = mapping.field || 'Valued Customer'
        
        return { type: 'text', text: val }
      })


      try {
        const res = await fetch('/api/whatsapp/test-send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipient: displayPhone,
            templateName: selectedTemplateName,
            isSandboxTest: selectedTemplateName === 'hello_world',
            parameters,
            headerMediaUrl: selectedHeaderMediaUrl,
            language: selectedTemplateLanguage
          })
        })

        if (res.ok) {
          sentCount++
          await fetch('/api/crm/lead-action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              leadId: lead.id,
              actionType: 'REMARK',
              description: `💬 Manual WhatsApp template sent: "${selectedTemplateName}"`
            })
          })
        } else {
          failedCount++
        }
      } catch (err) {
        failedCount++
      }
    }

    setIsSendingTemplates(false)
    setIsSendTemplateModalOpen(false)
    setSelectedLeadIds([])
    alert(`WhatsApp blast complete! Sent: ${sentCount}, Failed: ${failedCount}`)
    fetchLeads(true)
  }

  const handleBulkVoiceCampaign = async () => {
    if (selectedLeadIds.length === 0) return
    setIsCallingCampaign(true)
    try {
      const res = await fetch(`/api/voice/call${impersonateId ? `?impersonate=${impersonateId}` : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadIds: selectedLeadIds })
      })
      const data = await res.json()
      if (data.success) {
        const successes = data.results?.filter((r: any) => r.success).length || 0
        const total = data.results?.length || 0
        alert(`🎙️ AI Voice Agent Campaign triggered! Initiated calls to ${successes}/${total} leads.`)
        setSelectedLeadIds([])
        fetchLeads(true)
      } else {
        alert(data.error || 'Failed to trigger voice campaign.')
      }
    } catch (err: any) {
      alert(err.message || 'An error occurred triggering the campaign.')
    } finally {
      setIsCallingCampaign(false)
    }
  }
  const handleTriggerBluesquareVoipCall = async (targetLead: any) => {
    if (!targetLead) return
    const rawPhone = targetLead.phone || targetLead.custom_fields?.whatsapp_number || targetLead.custom_fields?.phone_number
    if (!rawPhone) {
      toast.error('This lead does not have a valid phone number.')
      return
    }

    setCallingVoipLeadId(targetLead.id)
    try {
      toast.info(`Initiating VoIP call via Bluesquare Infra DID (+91 79 6548 0905) to ${targetLead.name || rawPhone}...`)
      const res = await fetch(`/api/voice/call${impersonateId ? `?impersonate=${impersonateId}` : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leadId: targetLead.id,
          useBluesquareDid: true
        })
      })
      const data = await res.json()
      if (data.success) {
        toast.success(`🎙️ VoIP call initiated with Bluesquare DID (+91 79 6548 0905)! Recording and AI analysis will be processed automatically.`)
        setLeads(prev => prev.map(l => l.id === targetLead.id ? { ...l, voice_call_status: 'calling', last_called_by: 'Super Admin (Bluesquare VoIP)' } : l))
      } else {
        toast.error(data.error || 'Failed to initiate VoIP call.')
      }
    } catch (err: any) {
      toast.error(err.message || 'An error occurred triggering VoIP call.')
    } finally {
      setCallingVoipLeadId(null)
    }
  }

  const handleBulkBluesquareVoipCampaign = async () => {
    if (selectedLeadIds.length === 0) return
    setIsCallingCampaign(true)
    try {
      const res = await fetch(`/api/voice/call${impersonateId ? `?impersonate=${impersonateId}` : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leadIds: selectedLeadIds, useBluesquareDid: true })
      })
      const data = await res.json()
      if (data.success) {
        const successes = data.results?.filter((r: any) => r.success).length || 0
        const total = data.results?.length || 0
        toast.success(`🎙️ Bluesquare VoIP campaign triggered! Calls initiated to ${successes}/${total} leads.`)
        setSelectedLeadIds([])
        fetchLeads(true)
      } else {
        toast.error(data.error || 'Failed to trigger Bluesquare VoIP campaign.')
      }
    } catch (err: any) {
      toast.error(err.message || 'An error occurred triggering the VoIP campaign.')
    } finally {
      setIsCallingCampaign(false)
    }
  }

  const isFetchingLeadsRef = useRef(false)

  /**
 * One row of a lead, with custom_fields already parsed.
 *
 * Module scope so the first page and every later page go through the same parser — two parsers is how a
 * reopened badge shows up on page 1 and not on page 4.
 */
const parseLeadRows = (rawLeads: any[]) =>
  (rawLeads || []).map((lead) => {
    let cf = lead.custom_fields
    if (cf && typeof cf === 'string') {
      try { while (typeof cf === 'string') cf = JSON.parse(cf) } catch { cf = {} }
    }
    return { ...lead, custom_fields: cf || {} }
  })

const leadFields = 'id, created_at, user_id, name, email, phone, notes, status, pipeline_stage, source, ad_name, form_name, next_followup, assigned_to, budget, custom_fields, booked_time, pixel_id, property_id, campaign_id, csv_audience, whatsapp_enabled, calling_enabled, dnp_count, last_call_at, last_call_status, facebook_created_at, last_activity_at'

  // 1. DIRECT SUPABASE PARALLEL FETCH — No API route middleman
  const fetchLeads = async (force = false, silent = false) => {
    if (isFetchingLeadsRef.current && !force) return
    isFetchingLeadsRef.current = true

    if (!silent && leads.length === 0) setLoading(true)
    if (force && !silent) setIsRefreshing(true)

    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return
      setUserId(user.id)

      const urlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams()
      const rawImp = urlParams.get('impersonate')
      const impersonateId = rawImp ? rawImp.trim().replace(/\s+/g, '-') : null

      // Get profile for role resolution
      const { data: profile } = await supabase.from('profiles').select('role, parent_id, agency_id, business_name, full_name, enable_distribution, ad_account_id, auto_call_new_leads, badges').eq('id', user.id).single()
      const currentRole = (profile?.role as any) || 'admin'
      setRole(currentRole)
      setAutoCallNewLeads(!!profile?.auto_call_new_leads)
      const parentId = profile?.parent_id || profile?.agency_id
      if (parentId) setParentAdminId(parentId)

      let activeStages = extractStagesFromProfile(profile)
      if (parentId && (!profile?.badges || !Array.isArray(profile.badges) || !profile.badges.some((b: string) => typeof b === 'string' && b.startsWith('__PIPELINE_STAGES__:')))) {
        const { data: parentProfile } = await supabase.from('profiles').select('badges').eq('id', parentId).single()
        if (parentProfile) {
          activeStages = extractStagesFromProfile(parentProfile)
        }
      }
      setCustomStages(activeStages)

      let targetUserId = user.id
      if (impersonateId && impersonateId !== 'null' && impersonateId !== 'undefined' && impersonateId !== user.id) {
        if (['super_admin', 'agency'].includes(currentRole)) targetUserId = impersonateId
      }
      setTargetUserId(targetUserId)

      // Build filter condition for direct Supabase queries
      const isTeamUser = currentRole === 'agent' || currentRole === 'team_member' || Boolean(parentId)
      let filterFn: (q: any) => any

      if (isTeamUser) {
        filterFn = (q: any) => q.or(`assigned_to.eq.${user.id},user_id.eq.${user.id}`)
      } else if (currentRole === 'agency' && (!impersonateId || impersonateId === user.id)) {
        // Agency root view: can see agency owner leads + client sub-accounts
        const { data: teamProfiles } = await supabase.from('profiles')
          .select('id')
          .or(`parent_id.eq.${user.id},agency_id.eq.${user.id},id.eq.${user.id}`)
        
        const teamIds = Array.from(new Set((teamProfiles || []).map(p => p.id)))
        if (teamIds.length === 0) teamIds.push(user.id)
        
        const orConditions = teamIds.flatMap(id => [`user_id.eq.${id}`, `assigned_to.eq.${id}`]).join(',')
        filterFn = (q: any) => q.or(orConditions)
      } else {
        // Admin workspace (or agency impersonating specific client):
        // STRICT ISOLATION: Only fetch leads belonging to THIS specific workspace and its direct team members
        const { data: teamProfiles } = await supabase.from('profiles')
          .select('id')
          .or(`parent_id.eq.${targetUserId},id.eq.${targetUserId}`)
        
        const teamIds = Array.from(new Set((teamProfiles || []).map(p => p.id)))
        if (teamIds.length === 0) teamIds.push(targetUserId)
        
        const orConditions = teamIds.flatMap(id => [`user_id.eq.${id}`, `assigned_to.eq.${id}`]).join(',')
        filterFn = (q: any) => q.or(orConditions)
      }

      // Kept for loadRemainingLeads(): the same filter, so the rows that load later belong to the
      // same workspace and obey the same isolation rules as the first page.
      leadFilterRef.current = filterFn

      // Step 1: Get total count + first 1000 leads in parallel
      // Order by ACTIVITY, not arrival: a lead that goes cold and is reopened
      // months later is new work today, but created_at would pin it to the bottom
      // for ever. last_activity_at is bumped by a DB trigger on every insert and
      // update, so reopened and recently-touched leads surface at the top.
      //
      // `id` is the tiebreaker, and it is not decoration — see LEAD_ORDER_COLUMNS.
      // Bulk imports stamp thousands of leads with the same last_activity_at, and
      // without a unique second column two page requests can return the same row
      // (a duplicate card) and skip another one entirely.
      const firstPageQ = orderLeadsDesc(filterFn(supabase.from('leads').select(leadFields))).range(0, 999)
      const countQ = filterFn(supabase.from('leads').select('*', { count: 'exact', head: true }))

      const [firstPageRes, countRes] = await Promise.all([firstPageQ, countQ])

      const totalCount = countRes.count || (firstPageRes.data?.length || 0)
      setTotalLeadsCount(totalCount)

      // Same parser as every later page — see parseLeadRows at module scope.
      const parseLeads = parseLeadRows

      let allLeads = parseLeads(firstPageRes.data || [])
      const loadedPages = new Map<number, any[]>([[0, allLeads]])
      leadPagesRef.current = loadedPages

      // Show first batch immediately
      setLeads(allLeads)
      setLoadedLeadCount(allLeads.length)
      if (!silent) {
        setLoading(false)
        setIsRefreshing(false)
      }

      /**
       * THE REST OF THE BOOK, STREAMED IN WITHOUT A BUTTON.
       *
       * The first page (1,000 rows) is already on screen above. Everything after it is fetched here, in
       * batches of four pages, and merged by page index — the server already ordered the rows, so there is
       * no client sort and no re-render storm. The table stays interactive the whole time and fills in.
       *
       * This is what the owner asked for: "earlier it was good, it loaded 1000 leads first then loaded the
       * rest, i mean do whatever is the industry standard". The bounded window with a "load the other
       * 13,415 leads" button that replaced it made the counts and the filters describe only what had been
       * tapped into view, which read as the CRM losing leads.
       *
       * One request shape stays: 1,000 rows per page. A 16,415-lead book is ~32 MB and 17 requests, which
       * is why it is batched rather than fired at once.
       */
      const backgroundPages = remainingPageIndexes(totalCount, 1)
      for (const batch of batchesOf(backgroundPages)) {
        await Promise.all(
          batch.map((pageIdx) => {
            const { from, to } = pageRange(pageIdx)
            return orderLeadsDesc(filterFn(supabase.from('leads').select(leadFields)))
              .range(from, to)
              .then((r: any) => {
                if (r.data && r.data.length > 0) loadedPages.set(pageIdx, parseLeads(r.data))
              })
              .catch(() => null)
          })
        )
        allLeads = mergePages(loadedPages)
        setLeads(allLeads)
        setLoadedLeadCount(allLeads.length)
      }

      // Background: fetch team, campaigns, inventory (non-blocking)
      ;(async () => {
        try {
          const { data: { session } } = await supabase.auth.getSession()
          const authHeader: Record<string, string> = session?.access_token ? { 'Authorization': `Bearer ${session.access_token}` } : {}

          fetch(`/api/meta-ads/campaigns${impersonateId ? `?impersonate=${impersonateId}` : ''}`, { headers: authHeader })
            .then(res => res.json())
            .then(data => { 
              if (data?.campaigns && Array.isArray(data.campaigns)) {
                setCampaigns(prev => {
                  const map = new Map()
                  data.campaigns.forEach((c: any) => { if (c?.id) map.set(String(c.id), c) })
                  prev.forEach((c: any) => { if (c?.id && !map.has(String(c.id))) map.set(String(c.id), c) })
                  return Array.from(map.values())
                })
              }
            })
            .catch(() => {})

          supabase.from('campaigns').select('id, name, meta_campaign_id')
            .then(({ data: dbCamps }) => {
              if (dbCamps && Array.isArray(dbCamps) && dbCamps.length > 0) {
                setCampaigns(prev => {
                  const map = new Map()
                  prev.forEach((c: any) => { if (c?.id) map.set(String(c.id), c) })
                  dbCamps.forEach((c: any) => {
                    const idKey = String(c.id)
                    const metaKey = c.meta_campaign_id ? String(c.meta_campaign_id) : null
                    if (!map.has(idKey) && (!metaKey || !map.has(metaKey))) {
                      map.set(idKey, c)
                    }
                  })
                  return Array.from(map.values())
                })
              }
            })

          fetch(`/api/facebook/forms${impersonateId ? `?impersonate=${impersonateId}` : ''}`, { headers: authHeader })
            .then(res => res.json())
            .then(data => { if (data?.forms) setForms(data.forms) })
            .catch(() => {})

          fetch(`/api/inventory${impersonateId ? `?impersonate=${impersonateId}` : ''}`)
            .then(res => res.json())
            .then(invData => { if (invData?.properties && Array.isArray(invData.properties)) setProperties(invData.properties) })
            .catch(() => {})

          if (currentRole === 'agency' && (!impersonateId || impersonateId === user.id)) {
            const { data: teamData } = await supabase.from('profiles')
              .select('id, business_name, full_name, role')
              .or(`agency_id.eq.${user.id},parent_id.eq.${user.id}`)
              .in('role', ['admin', 'agent', 'agency'])
            
            let finalTeam = teamData || []
            if (!finalTeam.find(t => t.id === user.id)) {
              const { data: targetProfile } = await supabase.from('profiles').select('id, business_name, full_name, role').eq('id', user.id).single()
              if (targetProfile) finalTeam.push(targetProfile)
            }
            setTeam(sortByDisplayName(finalTeam))
          } else if (['super_admin', 'agency', 'admin'].includes(currentRole)) {
            // Strict Workspace Isolation: Only fetch staff/agents belonging directly to this workspace
            const { data: teamData } = await supabase.from('profiles')
              .select('id, business_name, full_name, role')
              .eq('parent_id', targetUserId)
              .in('role', ['admin', 'agent', 'agency'])
            
            let finalTeam = teamData || []
            if (!finalTeam.find(t => t.id === targetUserId)) {
              const { data: targetProfile } = await supabase.from('profiles').select('id, business_name, full_name, role').eq('id', targetUserId).single()
              if (targetProfile) finalTeam.push(targetProfile)
            }
            setTeam(sortByDisplayName(finalTeam))
          } else {
            setTeam([{ id: user.id, business_name: profile?.business_name || profile?.full_name || 'You', full_name: profile?.full_name || profile?.business_name || 'You' }])
          }
        } catch (bgErr) {}
      })()

    } catch (e: any) {
      console.error("[CRM fetchLeads Error]:", e?.message || e?.details || String(e), e)
    } finally {
      isFetchingLeadsRef.current = false
      if (!silent) {
        setLoading(false)
        setIsRefreshing(false)
      }
    }
  }

  /**
   * Fetch the pages the eager window left behind.
   *
   * On a 16,415-lead workspace that is ~13,000 more rows and ~26 MB, so it is a deliberate act rather
   * than something that happens while the owner is trying to read the first screen. Pages are merged by
   * index (the server already ordered them), painted in batches of four, and each batch updates the
   * list so the button's progress is visible instead of the tab going quiet for ten seconds.
   */
  const loadRemainingLeads = async () => {
    const filterFn = leadFilterRef.current
    if (!filterFn || loadingRemainingRef.current) return
    loadingRemainingRef.current = true
    setLoadingRemaining(true)
    try {
      const remaining = remainingPageIndexes(totalLeadsCount, leadPagesRef.current.size)
      for (const batch of batchesOf(remaining)) {
        await Promise.all(
          batch.map((pageIdx) => {
            const { from, to } = pageRange(pageIdx)
            return orderLeadsDesc(filterFn(supabase.from('leads').select(leadFields)))
              .range(from, to)
              .then((r: any) => {
                if (r.data && r.data.length > 0) leadPagesRef.current.set(pageIdx, parseLeadRows(r.data))
              })
              .catch(() => null)
          })
        )
        const merged = mergePages(leadPagesRef.current)
        setLeads(merged)
        setLoadedLeadCount(merged.length)
      }
    } catch (e: any) {
      console.error('[CRM loadRemainingLeads Error]:', e?.message || String(e))
    } finally {
      loadingRemainingRef.current = false
      setLoadingRemaining(false)
    }
  }

  const updateStage = async (leadId: string, newStage: string, e?: any) => {
    if (e) e.stopPropagation();
    try {
      const { error } = await supabase
        .from('leads')
        .update({ status: newStage, pipeline_stage: newStage })
        .eq('id', leadId);

      if (error) throw error;

      setLeads(prev => prev.map(l => l.id === leadId ? { ...l, status: newStage, pipeline_stage: newStage } : l));
      toast.success(`Pipeline stage updated to ${newStage}`);

      // 1. Log stage change action
      fetch('/api/crm/lead-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leadId,
          actionType: 'STATUS_CHANGE',
          description: `Stage updated to ${newStage}`
        })
      }).catch(err => console.error("Failed to log stage change:", err));

      // 2. Trigger Meta Conversion API (CAPI) in background if enabled for this stage
      fetch('/api/crm/capi-event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          leadId,
          stageName: newStage,
          impersonateId
        })
      }).catch(err => console.error("CAPI trigger error:", err));
    } catch (err: any) {
      toast.error("Failed to update stage: " + (err.message || String(err)));
    }
  };

  const handleUpdateFollowupSuccess = async (updatedData?: { 
    id: string; 
    status?: string; 
    pipeline_stage?: string;
    next_followup?: string | null;
    notes?: string;
    custom_fields?: any;
    last_call_remark?: string;
    last_followup_remark?: string;
    assigned_to?: string;
  }) => {
    if (updatedData && updatedData.id) {
      setLeads(prev => prev.map(l => {
        if (l.id === updatedData.id) {
          const merged = { ...l, ...updatedData }
          const targetStage = updatedData.pipeline_stage || updatedData.status
          if (targetStage) {
            merged.pipeline_stage = targetStage
            merged.status = targetStage
          }
          merged.custom_fields = parseCustomFields(merged.custom_fields)
          if (!merged.next_followup || isNaN(new Date(merged.next_followup).getTime())) {
            merged.next_followup = null
          }
          return merged
        }
        return l
      }))

      // Single-lead background sync: Never refetch the entire 16,000+ lead database on a followup update!
      try {
        const { data: freshLead, error: freshErr } = await supabase
          .from('leads')
          .select(leadFields)
          .eq('id', updatedData.id)
          .single()

        if (!freshErr && freshLead) {
          let cf = freshLead.custom_fields
          if (cf && typeof cf === 'string') {
            try { while (typeof cf === 'string') cf = JSON.parse(cf) } catch (e) { cf = {} }
          }
          const parsed = { ...freshLead, custom_fields: cf || {} }
          if (!parsed.next_followup || isNaN(new Date(parsed.next_followup).getTime())) {
            parsed.next_followup = null
          }
          setLeads(prev => prev.map(l => l.id === parsed.id ? { ...l, ...parsed } : l))
        }
      } catch (err) {
        // Optimistic update is already in place
      }
    }
  }

  const handleAssignProduct = async (leadId: string, propertyId: string | null) => {
    try {
      const selectedProp = properties.find(p => p.id === propertyId);
      const newPropTitle = selectedProp ? selectedProp.title : null;

      const targetLead = leads.find(l => l.id === leadId);
      let updatedCustomFields = targetLead?.custom_fields || {};
      if (updatedCustomFields.meta_ad_origin) {
        updatedCustomFields = {
          ...updatedCustomFields,
          meta_ad_origin: {
            ...updatedCustomFields.meta_ad_origin,
            product_name: newPropTitle,
            product_id: propertyId
          }
        };
      }

      const { error } = await supabase
        .from('leads')
        .update({ 
          property_id: propertyId,
          custom_fields: updatedCustomFields
        })
        .eq('id', leadId);

      if (error) throw error;

      setLeads(prev => prev.map(l => {
        if (l.id === leadId) {
          return {
            ...l,
            property_id: propertyId,
            custom_fields: updatedCustomFields
          };
        }
        return l;
      }));
    } catch (err: any) {
      alert("Failed to assign product: " + (err.message || String(err)));
    }
  }

  const handleToggleWhatsAppEnabled = async (leadId: string, currentlyDisabled: boolean) => {
    const nextState = currentlyDisabled ? true : false;
    try {
      const { error } = await supabase
        .from('leads')
        .update({ whatsapp_enabled: nextState })
        .eq('id', leadId);
      
      if (error) throw error;

      setLeads(prev => prev.map(l => l.id === leadId ? { ...l, whatsapp_enabled: nextState } : l));
      toast.success(nextState ? "WhatsApp auto-messaging enabled" : "WhatsApp auto-messaging paused");
    } catch(e: any) {
      toast.error("Failed to update WhatsApp settings: " + (e.message || String(e)));
    }
  };

  const openMediaModal = async (origin: any, liveAdUrl: string, leadId?: string) => {
    setActiveMediaModal({ origin, liveAdUrl })
    if (!origin?.video_url && (origin?.ad_id || leadId)) {
      try {
        const res = await fetch(`/api/meta-ads/video-source?adId=${origin.ad_id || ''}&leadId=${leadId || ''}`)
        if (res.ok) {
          const data = await res.json().catch(() => null)
          if (data && data.success && data.video_url) {
            const updatedOrigin = { 
              ...origin, 
              video_url: data.video_url, 
              headline: data.headline || origin.headline, 
              body: data.body || origin.body 
            }
            setActiveMediaModal({ origin: updatedOrigin, liveAdUrl })
            
            if (leadId) {
              setLeads(prev => prev.map(l => {
                if (l.id === leadId) {
                  let cf = l.custom_fields || {}
                  if (typeof cf === 'string') { try { cf = JSON.parse(cf) } catch (e) {} }
                  return { ...l, custom_fields: { ...cf, meta_ad_origin: updatedOrigin } }
                }
                return l
              }))
            }
          }
        }
      } catch (e) {
        console.error("Failed to resolve video URL:", e)
      }
    }
  }

  // --- BULLETPROOF MOBILE & SWIPE GESTURE SCROLL RESTORATION ---
  useEffect(() => {
    if (typeof window === 'undefined') return

    // Enforce manual scroll restoration so iOS Safari & Android Chrome don't force reset viewport to top (0,0)
    if ('scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual'
    }

    const saveScrollPosition = () => {
      if (window.scrollY > 0) {
        sessionStorage.setItem('crm_scroll_position', window.scrollY.toString())
      }
    }

    const restoreScroll = () => {
      const savedPos = sessionStorage.getItem('crm_scroll_position')
      if (savedPos && parseInt(savedPos, 10) > 0) {
        const targetY = parseInt(savedPos, 10)
        window.scrollTo({ top: targetY, behavior: 'instant' as any })
        requestAnimationFrame(() => window.scrollTo({ top: targetY, behavior: 'instant' as any }))
        setTimeout(() => window.scrollTo({ top: targetY, behavior: 'instant' as any }), 50)
        setTimeout(() => window.scrollTo({ top: targetY, behavior: 'instant' as any }), 150)
        setTimeout(() => window.scrollTo({ top: targetY, behavior: 'instant' as any }), 300)
        setTimeout(() => window.scrollTo({ top: targetY, behavior: 'instant' as any }), 500)
      }
    }

    window.addEventListener('scroll', saveScrollPosition, { passive: true })
    window.addEventListener('pageshow', restoreScroll)
    window.addEventListener('popstate', restoreScroll)

    return () => {
      saveScrollPosition()
      window.removeEventListener('scroll', saveScrollPosition)
      window.removeEventListener('pageshow', restoreScroll)
      window.removeEventListener('popstate', restoreScroll)
    }
  }, [])


  // Restore scroll position after leads finish rendering in DOM
  useEffect(() => {
    if (!loading && leads.length > 0 && typeof window !== 'undefined') {
      const savedPos = sessionStorage.getItem('crm_scroll_position')
      if (savedPos && parseInt(savedPos, 10) > 0) {
        const targetY = parseInt(savedPos, 10)
        const restore = () => window.scrollTo({ top: targetY, behavior: 'instant' as any })
        restore()
        requestAnimationFrame(restore)
        setTimeout(restore, 50)
        setTimeout(restore, 150)
        setTimeout(restore, 300)
      }
    }
  }, [loading, leads.length])

  // Trigger initial fetch on mount
  useEffect(() => { 
    fetchLeads()
    checkPushSubscription()
  }, [])

  // Debounced database-level global search
  useEffect(() => {
    if (!isSearchMounted.current) {
      isSearchMounted.current = true
      return
    }
    const delayDebounce = setTimeout(() => {
      fetchLeads(true)
    }, 600)
    return () => clearTimeout(delayDebounce)
  }, [searchQuery])
 
  // 1b. LIVE IN-APP NOTIFICATIONS.
  //
  // A new lead, an appointment booked, a lead assigned to someone, a zero-credit
  // pause — all of those already write a row into `notifications` (see
  // utils/notification-helper.ts). That table was not in the realtime publication,
  // so nothing arrived until a manual reload, and the CRM never listened for it.
  // Both are fixed: the row is published now, and this channel picks it up.
  //
  // Filtered on `user_id=eq.<me>`, so an agent receives their own assignments and
  // the owner receives business-wide events, without either seeing the other's noise.
  useEffect(() => {
    if (!userId) return

    const channel = supabase
      .channel('crm_notifications_live')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${userId}` },
        (payload) => {
          const row: any = payload.new
          if (!row) return

          const title = String(row.title || 'Notification')
          const body = String(row.message || '')

          toast(title, { description: body.slice(0, 140), duration: 8000 })

          // A real browser notification too, so it is seen when the CRM is in a
          // background tab — which is exactly when a new lead used to be missed.
          try {
            if ('Notification' in window && Notification.permission === 'granted') {
              const n = new Notification(title, { body: body.slice(0, 140), tag: String(row.id || '') })
              if (row.action_link) {
                n.onclick = () => {
                  window.focus()
                  window.location.href = row.action_link
                }
              }
            }
          } catch {
            /* a bonus, never load-bearing */
          }

          // Anything lead-shaped should land in the list immediately. The leads
          // channel normally does this; this covers the insert that happened before
          // that subscription was live.
          if (String(row.type || '').includes('lead')) {
            void fetchLeads(true, true)
          }
        }
      )
      .subscribe()

    return () => {
      void supabase.removeChannel(channel)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, supabase])
  // 2. SUPABASE REAL-TIME (Listen for Webhook Insertions & Updates)
  useEffect(() => {
    if (!userId) return
 
    const channel = supabase.channel('realtime_leads')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'leads' }, (payload) => {
        if (payload.eventType === 'INSERT') {
            const newLead = payload.new
            let parsedCustomFields = newLead.custom_fields;
            if (parsedCustomFields && typeof parsedCustomFields === 'string') {
                try {
                    while (typeof parsedCustomFields === 'string') {
                        parsedCustomFields = JSON.parse(parsedCustomFields);
                    }
                } catch (e) {
                    parsedCustomFields = {};
                }
            }
            newLead.custom_fields = parsedCustomFields;

            // Only inject into UI if this lead belongs to the target (impersonated/agency client), the logged-in user, or assigned to this user
            if (newLead.user_id === targetUserId || newLead.user_id === userId || newLead.assigned_to === userId) {
                 setLeads(prev => {
                      // Prevent duplicates if manual add triggered exactly at same time
                      if (prev.find(l => l.id === newLead.id)) return prev;
                      const updated = [newLead, ...prev];
                      return updated;
                 })
            }
        } else if (payload.eventType === 'UPDATE') {
            const updatedLead = payload.new
            let parsedCustomFields = updatedLead.custom_fields;
            if (parsedCustomFields && typeof parsedCustomFields === 'string') {
                try {
                    while (typeof parsedCustomFields === 'string') {
                        parsedCustomFields = JSON.parse(parsedCustomFields);
                    }
                } catch (e) {
                    parsedCustomFields = {};
                }
            }
            updatedLead.custom_fields = parsedCustomFields || {};
            if (!updatedLead.next_followup || isNaN(new Date(updatedLead.next_followup).getTime())) {
                updatedLead.next_followup = null;
            }

            setLeads(prev => {
                const index = prev.findIndex(l => l.id === updatedLead.id)
                if (index === -1) return prev;
                const updated = [...prev]
                updated[index] = { ...updated[index], ...updatedLead }
                return updated;
            })
        } else if (payload.eventType === 'DELETE') {
            const oldId = payload.old.id
            setLeads(prev => {
                const updated = prev.filter(l => l.id !== oldId)
                return updated;
            })
        }
      })
      .subscribe()

    return () => {
      supabase.removeChannel(channel)
    }
  }, [userId, targetUserId, supabase])

  const fetchPixels = async (adAccountId: string, impId: string | null) => {
    setIsLoadingPixels(true)
    try {
      const res = await fetch('/api/facebook/pixels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adAccountId, impersonateId: impId })
      })
      let data: any = null
      if (res.ok) {
        data = await res.json().catch(() => null)
      }
      if (data && data.pixels) {
        setPixels(data.pixels)
      } else {
        setPixels([])
      }
    } catch (e) {
      console.error("Error fetching pixels in CRM:", e)
      setPixels([])
    } finally {
      setIsLoadingPixels(false)
    }
  }

  const updateLeadPixel = async (leadId: string, pixelId: string | null) => {
    try {
      const { error } = await supabase
        .from('leads')
        .update({ pixel_id: pixelId })
        .eq('id', leadId)
      
      if (error) throw error
    } catch (e: any) {
      alert("Failed to update lead pixel: " + e.message)
    }
  }

  // --- PUSH NOTIFICATIONS ---
  const checkPushSubscription = async () => {
    if ('serviceWorker' in navigator && 'PushManager' in window) {
      try {
        let registration = await navigator.serviceWorker.getRegistration();
        if (!registration) {
          registration = await navigator.serviceWorker.register('/sw.js', {
            scope: '/',
            updateViaCache: 'none',
          });
        }
        const readyReg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise<ServiceWorkerRegistration | null>((resolve) => setTimeout(() => resolve(registration || null), 3000))
        ]) || registration;
        const pm = readyReg?.pushManager || registration?.pushManager;
        if (pm) {
          const subscription = await pm.getSubscription();
          if (subscription) setIsPushEnabled(true);
        }
      } catch (error) {
        console.error('Failed to check push subscription:', error);
      }
    }
  }

  const enablePushNotifications = async () => {
    try {
      if (!('Notification' in window)) return alert('Notifications not supported in this browser.');
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return alert('Permission denied.');
      
      let registration = await navigator.serviceWorker.getRegistration();
      if (!registration) {
        registration = await navigator.serviceWorker.register('/sw.js', {
          scope: '/',
          updateViaCache: 'none',
        });
      }

      const readyReg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<ServiceWorkerRegistration | null>((resolve) => setTimeout(() => resolve(registration || null), 4000))
      ]) || registration;

      if (!readyReg) {
        return alert('Service Worker could not be registered.');
      }

      // Ensure service worker is active before trying to subscribe
      if (!readyReg.active) {
        const worker = readyReg.installing || readyReg.waiting;
        if (worker) {
          await new Promise<void>((resolve) => {
            const stateChangeHandler = () => {
              if (worker.state === 'activated' || worker.state === 'redundant') {
                worker.removeEventListener('statechange', stateChangeHandler);
                resolve();
              }
            };
            worker.addEventListener('statechange', stateChangeHandler);
            setTimeout(resolve, 3000);
          });
        }
      }

      const pm = readyReg.pushManager || registration?.pushManager;
      if (!pm) return alert('Push messaging not supported.');

      let vapidPublicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
      if (!vapidPublicKey) {
        return alert('Configuration Error: Missing VAPID Key');
      }
      vapidPublicKey = vapidPublicKey.replace(/^['"]|['"]$/g, '').trim();
      
      let subscription = await pm.getSubscription();
      if (!subscription) {
        subscription = await pm.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey)
        });
      }
      const res = await fetch('/api/web-push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subscription: JSON.parse(JSON.stringify(subscription)) })
      });
      if (res.ok) { setIsPushEnabled(true); alert('Alerts Enabled!'); }
    } catch (e: any) { 
      console.error(e); 
      alert('Failed to enable alerts: ' + (e?.message || 'Unknown error'));
    }
  }

  const handleLeadClick = (lead: any) => {
      // The scroll position is still remembered for the full-page route and for a hard reload,
      // but the click itself no longer navigates: the lead opens over the list you are working in.
      sessionStorage.setItem('crm_scroll', window.scrollY.toString())
      setModalLeadId(String(lead.id))
  }

  // --- ACTIONS ---
  const handleAddLead = async () => {
    if (!newLead.name || !newLead.phone) return alert("Name and Phone required")
    setIsAdding(true)
    
    try {
        if (!userId) {
            alert("Error: You must be logged in to add a lead (userId is null).");
            setIsAdding(false);
            return;
        }

        const searchPhone = newLead.phone.trim()
        const cleanSearchPhone = searchPhone.replace(/\D/g, '')
        
        const orFilter = `phone.eq."${searchPhone}",phone.eq."${cleanSearchPhone}"`
        const { data: existingLead } = await supabase
            .from('leads')
            .select('id, name, phone')
            .eq('user_id', targetUserId || userId)
            .or(orFilter)
            .maybeSingle()

        if (existingLead) {
            const proceed = confirm(`A lead with this phone number already exists: ${existingLead.name} (${existingLead.phone}). Do you want to create a duplicate lead anyway?`);
            if (!proceed) {
                setIsAdding(false);
                return;
            }
        }

        const leadPayload: any = {
            user_id: targetUserId || userId,
            name: newLead.name.trim(),
            phone: newLead.phone.trim(),
            email: newLead.email?.trim() || null,
            notes: newLead.notes?.trim() || null,
            source: 'Manual',
            status: 'New Lead',
            pipeline_stage: 'New Lead',
            created_at: new Date().toISOString()
        }
        if (role === 'agent') leadPayload.assigned_to = userId

        console.log("[CRM] Inserting manual lead payload:", leadPayload);

        const { data: savedLead, error } = await supabase.from('leads').insert(leadPayload).select().single()
        if (!error && savedLead) {
            console.log("[CRM] Lead inserted successfully!", savedLead);

            // 1. Instantly inject new lead into local React state at top so it shows up immediately
            setLeads(prev => [savedLead, ...prev]);
            setTotalLeadsCount(prev => prev + 1);

            // 2. Instantly close modal and reset inputs
            setIsAddModalOpen(false);
            setNewLead({ name: '', phone: '', email: '', notes: '' });
            toast.success("Lead added successfully!");

            // 3. Silent background cache refresh without blocking UI or showing reload spinner
            fetchLeads(true, true).catch(() => {});
        } else {
            console.error("[CRM] Manual lead insert database error:", error);
            alert("Error adding lead: " + (error ? error.message : "Unknown error"));
        }
    } catch (err: any) {
        console.error("[CRM] Unhandled error in handleAddLead:", err);
        alert("Unhandled error: " + (err.message || err));
    } finally {
        setIsAdding(false)
    }
  }

  const handleDeleteLead = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation() 
    if (!confirm("Are you sure you want to delete this lead?")) return
    try {
      const { error } = await supabase.from('leads').delete().eq('id', id)
      if (error) throw error
      setLeads(prev => prev.filter(l => l.id !== id))
      setTotalLeadsCount(prev => Math.max(0, prev - 1))
      toast.success("Lead deleted")
      fetchLeads(true, true)
    } catch (err: any) {
      toast.error("Failed to delete lead: " + (err.message || String(err)))
      console.error("Failed to delete lead from database:", err)
    }
  }

  const assignLead = async (leadId: string, agentId: string, e: React.ChangeEvent<HTMLSelectElement>) => {
    e.stopPropagation()
    const targetAgentId = agentId === '' ? null : agentId;
    
    // Optimistically update assigned agent immediately in UI
    setLeads(prev => prev.map(l => l.id === leadId ? { ...l, assigned_to: targetAgentId } : l))
    toast.success("Lead assignment updated")

    try {
      const { error } = await supabase.from('leads').update({ assigned_to: targetAgentId }).eq('id', leadId)
      if (error) throw error
      
      // Notify Agent
      if (targetAgentId) {
          const leadName = leads.find(l => l.id === leadId)?.name || 'A new lead';
          fetch('/api/crm/notify-assignment', {
              method: 'POST',
              body: JSON.stringify({ agentId: targetAgentId, title: 'Lead Assigned to You', message: `${leadName} has been assigned to you.`, url: `/dashboard/crm/${leadId}` })
          }).catch(() => {})
      }
      
      fetchLeads(true, true) 
    } catch (err: any) {
      console.error("Failed to update lead assignment:", err)
      toast.error("Failed to update lead assignment: " + (err.message || String(err)))
      fetchLeads(true, true)
    }
  }


  const handleCampaignAssign = async () => {
    if (!batchCampaign || batchAgentIds.length === 0) return alert("Select both Campaign and at least one Agent")
    setIsAssigning(true)
    try {
        const effectiveUserId = targetUserId || userId;
        if (autoAssignFuture && effectiveUserId) {
            const ruleTitle = `Campaign-Assignment: ${batchCampaign}`;
            await supabase.from('automations').delete().eq('user_id', effectiveUserId).eq('title', ruleTitle);
            await supabase.from('automations').insert({
                user_id: effectiveUserId,
                title: ruleTitle,
                description: JSON.stringify(batchAgentIds),
                is_active: true
            });
        }

        const leadsToAssign = leads.filter(l => {
            if (l.assigned_to) return false;
            if (l.campaign_id) {
                const camp = campaigns.find(c => String(c.id) === String(l.campaign_id) || String(c.meta_campaign_id) === String(l.campaign_id));
                if (camp && camp.name.trim() === batchCampaign.trim()) return true;
            }
            return l.ad_name === batchCampaign || l.campaign_name === batchCampaign;
        })
        if (leadsToAssign.length > 0) {
            let idx = 0;
            const notifiedAgents = new Set();
            for (const lead of leadsToAssign) {
                const agentId = batchAgentIds[idx];
                await supabase.from('leads').update({ assigned_to: agentId }).eq('id', lead.id)
                
                if (!notifiedAgents.has(agentId)) {
                    notifiedAgents.add(agentId);
                    fetch('/api/crm/notify-assignment', {
                        method: 'POST',
                        body: JSON.stringify({ agentId, title: 'Campaign Leads Assigned', message: `You received leads from ${batchCampaign}.`, url: `/dashboard/crm` })
                    }).catch(() => {})
                }
                
                idx = (idx + 1) % batchAgentIds.length
            }
        }
        
        await fetchLeads(true)
        alert(`Successfully setup assignments for "${batchCampaign}". Processed ${leadsToAssign.length} existing leads.`)
        setIsCampaignAssignModalOpen(false)
    } catch (e: any) {
        alert(e.message)
    } finally {
        setIsAssigning(false)
    }
  }

  const handleSync = async () => {
    setIsSyncing(true)
    const urlParams = new URLSearchParams(window.location.search)
    const impersonateId = urlParams.get('impersonate')
    try {
        const res = await fetch(`/api/crm/sync${impersonateId ? `?impersonate=${impersonateId}` : ''}`, { 
            method: 'POST', headers: { 'Content-Type': 'application/json' }, 
            body: JSON.stringify({ formId: selectedFormId || undefined }) 
        })
        let data: any = null
        if (res.ok) {
          data = await res.json().catch(() => null)
        }
        if (data && data.success) {
            alert(`Imported ${data.count} new leads out of ${data.total} found.`)
            fetchLeads(true)
            setIsSyncModalOpen(false)
        }
    } finally { setIsSyncing(false) }
  }

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    const effectiveUserId = targetUserId || userId;
    if (!file || !effectiveUserId) return

    const reader = new FileReader()
    reader.onload = (event) => {
      const text = (event.target?.result as string) || ''
      
      // Multi-line CSV parser with quote handling
      const parseCSVRows = (str: string) => {
        const rows: string[][] = []
        let row: string[] = [], field = '', inQuotes = false
        for (let i = 0; i < str.length; i++) {
          const c = str[i]
          if (c === '"') inQuotes = !inQuotes
          else if (c === ',' && !inQuotes) { row.push(field); field = '' }
          else if ((c === '\r' || c === '\n') && !inQuotes) {
            if (c === '\r' && str[i + 1] === '\n') i++
            row.push(field)
            if (row.some(f => f.trim())) rows.push(row)
            row = []; field = ''
          } else { field += c }
        }
        if (field || row.length) { row.push(field); if (row.some(f => f.trim())) rows.push(row) }
        return rows
      }

      const rows = parseCSVRows(text)
      if (rows.length < 2) {
        toast.error('The selected CSV file appears to be empty or has no data rows.')
        return
      }

      const headers = rows[0].map(h => h.trim())
      setCsvImportHeaders(headers)
      setCsvImportRows(rows)
      setCsvImportFileName(file.name)
      setIsCsvImportModalOpen(true)
      // Reset input value so re-selecting the same file works
      e.target.value = ''
    }
    reader.readAsText(file)
  }

  const downloadAllVCard = () => {
    if (leads.length === 0) return alert("No contacts to export")
    
    let vcfContent = ""
    leads.forEach(lead => {
        const vcfName = lead.name || 'Lead'
        const vcfPhone = lead.phone || ''
        const vcfEmail = lead.email || ''
        
        vcfContent += `BEGIN:VCARD
VERSION:3.0
FN:${vcfName}
TEL;TYPE=CELL:${vcfPhone}
EMAIL:${vcfEmail}
END:VCARD\n`
    })
    
    const blob = new Blob([vcfContent], { type: 'text/vcard' })
    const url = window.URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `CRM_Contacts_Export_${new Date().toISOString().split('T')[0]}.vcf`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    window.URL.revokeObjectURL(url)
  }

  const getLeadCampaignName = useCallback((lead: any) => {
    if (!lead) return '';
    let cf = lead.custom_fields;
    if (cf && typeof cf === 'string') {
      try {
        while (typeof cf === 'string') cf = JSON.parse(cf);
      } catch (e) {}
    }
    const origin = cf?.meta_ad_origin;

    // 1. Dynamic check against live campaigns via campaign_id or origin.campaign_id
    const targetCampId = lead.campaign_id || origin?.campaign_id;
    if (targetCampId) {
      const camp = campaigns.find(c => String(c.id) === String(targetCampId) || String(c.meta_campaign_id) === String(targetCampId));
      if (camp?.name) return camp.name;
    }

    // 2. Check if lead.ad_name contains " / " with a campaign name prefix that matches a renamed campaign
    if (lead.ad_name && lead.ad_name.includes(' / ')) {
      const candidateCampPrefix = lead.ad_name.split(' / ')[0].trim().toLowerCase();
      const matchedCamp = campaigns.find(c => c.name && c.name.trim().toLowerCase() === candidateCampPrefix);
      if (matchedCamp?.name) return matchedCamp.name;
    }

    // 3. Check origin campaign metadata
    if (origin?.campaign_name) return origin.campaign_name;
    if (lead.campaign_name) return lead.campaign_name;

    // 4. Clean ad_name: if it has " / Variation", extract campaign prefix
    if (lead.ad_name) {
      if (lead.ad_name.includes(' / ')) {
        return lead.ad_name.split(' / ')[0].trim();
      }
      return lead.ad_name;
    }

    if (origin) {
      const originName = origin.ad_name || origin.headline || origin.product_name;
      if (originName) return originName;
    }

    if (cf?.campaign_name) return cf.campaign_name;
    if (cf?.ad_name) return cf.ad_name;
    if (cf?.source_detail) return cf.source_detail;
    if (cf?.referral_ad_title) return cf.referral_ad_title;
    if (lead.form_name) return lead.form_name;

    if (lead.source && lead.source.toLowerCase().includes('whatsapp')) {
      return 'WhatsApp Direct Message';
    }
    return '';
  }, [campaigns])

  const getLeadAdVariationName = useCallback((lead: any) => {
    if (!lead) return '';
    let cf = lead.custom_fields;
    if (cf && typeof cf === 'string') {
      try {
        while (typeof cf === 'string') cf = JSON.parse(cf);
      } catch (e) {}
    }
    const origin = cf?.meta_ad_origin;
    if (origin?.ad_name) return origin.ad_name;
    if (lead.ad_name && lead.ad_name.includes(' / ')) {
      const parts = lead.ad_name.split(' / ');
      return parts[parts.length - 1].trim();
    }
    return '';
  }, [])

  // --- ACTIVE CAMPAIGNS & ACTIVE LEAD FORMS TRACKING ---
  const activeCampaignSet = useMemo(() => {
    const names = new Set<string>()
    const ids = new Set<string>()
    campaigns.forEach((c: any) => {
      const status = String(c?.effective_status || c?.status || '').toUpperCase()
      if (status === 'ACTIVE') {
        if (c.name) names.add(normalizeFilterLabel(c.name))
        // A lead may carry either the DB id or the Meta id, so index both.
        if (c.id) ids.add(String(c.id).trim())
        if (c.meta_campaign_id) ids.add(String(c.meta_campaign_id).trim())
      }
    })

    // A lead can point at an ACTIVE campaign by id while displaying an older or
    // renamed campaign label (or only an ad name). Resolve those labels as active
    // too, otherwise the campaign filter shows a live campaign as if it were dead.
    leads.forEach((l: any) => {
      const cId = String(l.campaign_id || '').trim()
      if (!cId || !ids.has(cId)) return
      const label = getLeadCampaignName(l)
      if (label) names.add(normalizeFilterLabel(label))
    })

    return { names, ids }
  }, [campaigns, leads, getLeadCampaignName])

  const activeFormSet = useMemo(() => {
    const names = new Set<string>()
    const ids = new Set<string>()

    // 1. From live Meta forms API response (enriched with is_active_in_campaign)
    forms.forEach((f: any) => {
      if (f?.is_active_in_campaign) {
        if (f.name) names.add(normalizeFilterLabel(f.name))
        if (f.id) ids.add(String(f.id).trim())
      }
    })

    // 2. From leads whose campaign is active in Meta
    leads.forEach((l: any) => {
      const cId = String(l.campaign_id || '').trim()
      let parsedCf = l.custom_fields
      if (typeof parsedCf === 'string') {
        try { parsedCf = JSON.parse(parsedCf) } catch { parsedCf = {} }
      }
      const cName = normalizeFilterLabel(parsedCf?.meta_ad_origin?.campaign_name || l.campaign_name || l.ad_name)
      const isLeadInActiveCampaign = Boolean(cId && activeCampaignSet.ids.has(cId)) || Boolean(cName && activeCampaignSet.names.has(cName))

      if (isLeadInActiveCampaign) {
        if (l.form_name && typeof l.form_name === 'string') names.add(normalizeFilterLabel(l.form_name))
        if (l.source && typeof l.source === 'string') names.add(normalizeFilterLabel(l.source))
        if (l.form_id) ids.add(String(l.form_id).trim())
      }
    })

    return { names, ids }
  }, [forms, leads, activeCampaignSet])

  // --- DYNAMIC FILTER EXTRACTION ---
  // Campaign labels come from the lead resolver (which already falls back through
  // campaign_id -> live campaign name -> ad-name prefix -> raw ad name) plus the live
  // campaign list. Adding l.ad_name / l.campaign_name on top of that used to dump every
  // individual ad variation into the "campaign" dropdown as if it were a campaign.
  const uniqueCampaigns = useMemo(() => {
    const list: string[] = []
    leads.forEach(l => {
      const campName = getLeadCampaignName(l)
      if (campName && campName.trim()) list.push(campName.trim())
    })
    // Also include live Meta campaigns from the API so newly launched campaigns appear immediately
    campaigns.forEach((c: any) => {
      const name = typeof c === 'string' ? c : c?.name
      if (name && name.trim()) list.push(name.trim())
    })
    const seen = new Set<string>()
    const unique = list.filter(c => {
      if (!c || c === 'null' || c === 'undefined') return false
      const key = normalizeFilterLabel(c)
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
    return unique.sort((a, b) => {
      const aActive = activeCampaignSet.names.has(normalizeFilterLabel(a))
      const bActive = activeCampaignSet.names.has(normalizeFilterLabel(b))
      if (aActive && !bActive) return -1
      if (!aActive && bActive) return 1
      return a.localeCompare(b)
    })
  }, [leads, campaigns, getLeadCampaignName, activeCampaignSet])

  const uniqueForms = useMemo(() => {
    const list: string[] = []
    leads.forEach(l => {
      const fName = l.form_name || l.source
      if (fName && fName !== 'null' && fName !== 'undefined' && typeof fName === 'string') {
        list.push(fName.trim())
      }
    })
    forms.forEach((f: any) => {
      const name = typeof f === 'string' ? f : f?.name
      if (name && name !== 'null' && name !== 'undefined' && typeof name === 'string') {
        list.push(name.trim())
      }
    })
    const unique = Array.from(new Set(list)).filter(Boolean)
    return unique.sort((a, b) => {
      const aActive = activeFormSet.names.has(normalizeFilterLabel(a))
      const bActive = activeFormSet.names.has(normalizeFilterLabel(b))
      if (aActive && !bActive) return -1
      if (!aActive && bActive) return 1
      return a.localeCompare(b)
    })
  }, [leads, forms, activeFormSet])

  /**
   * The CSV files this account has imported, newest-tag-count first.
   *
   * Built from the loaded leads rather than a separate endpoint so the numbers in
   * the dropdown are the leads actually in view, and a tag that no longer exists
   * cannot be offered. A lead tagged "A, B" counts once under A and once under B,
   * which is what the filter does when you pick either.
   */
  const uniqueCsvAudiences = useMemo(() => {
    const counts = new Map<string, number>()
    leads.forEach((l: any) => {
      csvAudienceTags(l).forEach((tag) => counts.set(tag, (counts.get(tag) || 0) + 1))
    })
    return Array.from(counts.entries())
      .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, count }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leads])

  // Options for the "bulk transfer by filter" modal. These feed an API that matches
  // campaigns on campaign_id OR ad_name, and forms on form_id OR form_name - so live
  // records are offered by id (exact) and lead-only labels are offered by name.
  const transferCampaignOptions = useMemo(() => {
    const opts: SearchableSelectOption[] = []
    const seenLabels = new Set<string>()
    const push = (value: string, label: string, isActive: boolean) => {
      const labelKey = normalizeFilterLabel(label)
      if (!value || !labelKey || seenLabels.has(labelKey)) return
      seenLabels.add(labelKey)
      opts.push({ value, label, badge: isActive ? 'Active' : null, badgeTone: 'emerald' })
    }

    campaigns.forEach((c: any) => {
      if (!c) return
      if (typeof c === 'string') {
        push(c, c, activeCampaignSet.names.has(normalizeFilterLabel(c)))
        return
      }
      const label = String(c.name || c.id || '')
      const value = String(c.id || c.name || '')
      push(value, label, activeCampaignSet.names.has(normalizeFilterLabel(label)))
    })

    uniqueCampaigns.forEach(name => {
      push(name, name, activeCampaignSet.names.has(normalizeFilterLabel(name)))
    })

    return opts.sort((a, b) => {
      const aActive = Boolean(a.badge)
      const bActive = Boolean(b.badge)
      if (aActive && !bActive) return -1
      if (!aActive && bActive) return 1
      return a.label.localeCompare(b.label)
    })
  }, [campaigns, uniqueCampaigns, activeCampaignSet])

  const transferFormOptions = useMemo(() => {
    const opts: SearchableSelectOption[] = []
    const seenLabels = new Set<string>()
    const push = (value: string, label: string, isActive: boolean) => {
      const labelKey = normalizeFilterLabel(label)
      if (!value || !labelKey || seenLabels.has(labelKey)) return
      seenLabels.add(labelKey)
      opts.push({ value, label, badge: isActive ? 'Active' : null, badgeTone: 'emerald' })
    }

    forms.forEach((f: any) => {
      if (!f) return
      if (typeof f === 'string') {
        push(f, f, activeFormSet.names.has(normalizeFilterLabel(f)))
        return
      }
      const label = String(f.name || f.id || '')
      const value = String(f.id || f.name || '')
      push(value, label, activeFormSet.names.has(normalizeFilterLabel(label)))
    })

    uniqueForms.forEach(name => {
      push(name, name, activeFormSet.names.has(normalizeFilterLabel(name)))
    })

    return opts.sort((a, b) => {
      const aActive = Boolean(a.badge)
      const bActive = Boolean(b.badge)
      if (aActive && !bActive) return -1
      if (!aActive && bActive) return 1
      return a.label.localeCompare(b.label)
    })
  }, [forms, uniqueForms, activeFormSet])

  // --- ADVANCED FILTERING ---
  // 1. Leads matching search, campaign, form, agent, date range, and DNP filters
  const leadsMatchingFilters = useMemo(() => {
    return leads.filter(l => {
      // RESTRICT SALES REPS: Only show assigned leads if user is explicitly a sales agent/team_member (not an admin or agency)
      const isRestrictedAgent = ((role as string) === 'agent' || (role as string) === 'team_member') && !['admin', 'agency', 'super_admin'].includes((role as string) || '');
      if (isRestrictedAgent) {
          if (l.assigned_to !== userId && l.user_id !== userId) return false;
      }

      // ASSIGNED AGENT FILTER
      const matchAgent = selectedAgentFilter === 'ALL' || (() => {
        if (selectedAgentFilter === 'UNASSIGNED') {
          return !l.assigned_to
        }
        return l.assigned_to === selectedAgentFilter || (!l.assigned_to && l.user_id === selectedAgentFilter)
      })()

      // DATE CREATED PRESET FILTER (Only applied if NO custom date / range is active)
      const hasCustomDate = !!crmCustomDate || (!!crmStartDate && !!crmEndDate)
      const matchDate = hasCustomDate || selectedDateRange === 'ALL' || (() => {
        const rawDateStr = l.facebook_created_at || l.created_at
        if (!rawDateStr) return false
        const leadDate = new Date(rawDateStr)
        const now = new Date()
        if (isNaN(leadDate.getTime())) return false

        if (selectedDateRange === 'TODAY') {
          return leadDate.getFullYear() === now.getFullYear() &&
                 leadDate.getMonth() === now.getMonth() &&
                 leadDate.getDate() === now.getDate()
        } else if (selectedDateRange === 'YESTERDAY') {
          const yest = new Date(now)
          yest.setDate(now.getDate() - 1)
          return leadDate.getFullYear() === yest.getFullYear() &&
                 leadDate.getMonth() === yest.getMonth() &&
                 leadDate.getDate() === yest.getDate()
        } else if (selectedDateRange === '7D') {
          const limit = new Date(now)
          limit.setDate(now.getDate() - 7)
          return leadDate >= limit
        } else if (selectedDateRange === '30D') {
          const limit = new Date(now)
          limit.setDate(now.getDate() - 30)
          return leadDate >= limit
        }
        return true
      })()

      // CRM CUSTOM DATE / RANGE FILTER
      const matchCustomDate = (() => {
        if (!crmCustomDate && (!crmStartDate || !crmEndDate)) return true
        const leadRawDate = l.facebook_created_at || l.created_at || l.last_call_at
        if (!leadRawDate) return false
        const leadDate = new Date(leadRawDate)
        if (isNaN(leadDate.getTime())) return false

        if (crmCustomDate) {
          const [tY, tM, tD] = crmCustomDate.split('-').map(Number)
          if (!tY || !tM || !tD) return true
          return leadDate.getFullYear() === tY &&
                 (leadDate.getMonth() + 1) === tM &&
                 leadDate.getDate() === tD
        } else if (crmStartDate && crmEndDate) {
          const [sY, sM, sD] = crmStartDate.split('-').map(Number)
          const [eY, eM, eD] = crmEndDate.split('-').map(Number)
          if (!sY || !sM || !sD || !eY || !eM || !eD) return true
          const start = new Date(sY, sM - 1, sD, 0, 0, 0, 0)
          const end = new Date(eY, eM - 1, eD, 23, 59, 59, 999)
          return leadDate >= start && leadDate <= end
        }
        return true
      })()

      if (!matchCustomDate) return false

      // DNP FILTER
      const matchDnp = selectedDnpFilter === 'ALL' || (() => {
        let cf: any = l.custom_fields
        if (typeof cf === 'string') {
          try { cf = JSON.parse(cf) } catch (e) {}
        }
        const count = l.dnp_count || cf?.dnp_count || 0
        if (selectedDnpFilter === 'DNP_ONLY') return count > 0
        if (selectedDnpFilter === 'DNP_1') return count === 1
        if (selectedDnpFilter === 'DNP_2') return count === 2
        if (selectedDnpFilter === 'DNP_3PLUS') return count >= 3
        if (selectedDnpFilter === 'NO_DNP') return count === 0
        return true
      })()

      // NEXT ACTION FILTER
      const matchNextAction = (() => {
        let cf: any = l.custom_fields
        if (typeof cf === 'string') {
          try { cf = JSON.parse(cf) } catch (e) {}
        }
        const actionDateStr = l.next_action_date || l.next_followup || cf?.next_action_date
        const hasDate = !!actionDateStr
        let isPast = false
        let isToday = false
        let isFuture = false

        if (hasDate) {
          const actionDateObj = new Date(actionDateStr)
          if (!isNaN(actionDateObj.getTime())) {
            const now = new Date()
            const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
            const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)

            if (actionDateObj < startOfToday) {
              isPast = true
            } else if (actionDateObj >= startOfToday && actionDateObj <= endOfToday) {
              isToday = true
            } else {
              isFuture = true
            }
          }
        }

        if (selectedNextActionFilter === 'HAS_ACTION' && !hasDate) return false
        if (selectedNextActionFilter === 'TODAY' && (!hasDate || !isToday)) return false
        if (selectedNextActionFilter === 'OVERDUE' && (!hasDate || !isPast)) return false
        if (selectedNextActionFilter === 'UPCOMING' && (!hasDate || !isFuture)) return false
        if (selectedNextActionFilter === 'NO_ACTION' && hasDate) return false

        if (selectedNextActionType !== 'ALL') {
          const actionType = String(l.next_action_type || cf?.next_action_type || l.last_followup_type || 'Call')
          if (actionType.toLowerCase() !== String(selectedNextActionType).toLowerCase()) return false
        }

        return true
      })()

      const matchSearch = !searchQuery || 
                          String(l.name || '').toLowerCase().includes(searchQuery.toLowerCase()) || 
                          String(l.phone || '').includes(searchQuery) || 
                          String(l.email || '').toLowerCase().includes(searchQuery.toLowerCase())
      const matchCampaign = selectedCampaigns.length === 0 || (() => {
        const cleanSelected = selectedCampaigns.map(c => normalizeFilterLabel(c))
        if (l.campaign_id) {
          const camp = campaigns.find(c => String(c.id) === String(l.campaign_id) || String(c.meta_campaign_id) === String(l.campaign_id))
          if (camp && camp.name && typeof camp.name === 'string' && cleanSelected.includes(normalizeFilterLabel(camp.name))) return true
        }
        const leadCamp = getLeadCampaignName(l)
        if (leadCamp && cleanSelected.includes(normalizeFilterLabel(leadCamp))) return true
        const adName = normalizeFilterLabel(l.ad_name)
        const campName = normalizeFilterLabel(l.campaign_name)
        return (adName && cleanSelected.includes(adName)) || 
               (campName && cleanSelected.includes(campName))
      })()
      const matchForm = selectedForm === '' || (() => {
        const cleanSelectedForm = normalizeFilterLabel(selectedForm)
        let cf = l.custom_fields
        if (typeof cf === 'string') {
          try { while (typeof cf === 'string') cf = JSON.parse(cf) } catch (e) { cf = null }
        }
        const f1 = normalizeFilterLabel(l.form_name)
        const f2 = normalizeFilterLabel(l.source)
        const f3 = normalizeFilterLabel(cf?.form_name || cf?.meta_form_name)
        const f4 = normalizeFilterLabel(l.form_id)
        return f1 === cleanSelectedForm || f2 === cleanSelectedForm || f3 === cleanSelectedForm || f4 === cleanSelectedForm
      })()
      // CSV FILE FILTER — which uploaded list this lead came from.
      // A lead can carry several tags, so this matches any one of them.
      const matchCsvAudience =
        !selectedCsvAudience ||
        csvAudienceTags(l).some(
          (tag) => tag.toLowerCase() === selectedCsvAudience.toLowerCase()
        )

      return matchAgent && matchDate && matchDnp && matchNextAction && matchSearch && matchCampaign && matchForm && matchCsvAudience
    })
  }, [leads, campaigns, searchQuery, selectedCampaigns, selectedForm, selectedCsvAudience, selectedAgentFilter, selectedDateRange, crmCustomDate, crmStartDate, crmEndDate, selectedDnpFilter, selectedNextActionFilter, selectedNextActionType, role, userId, parentAdminId])

  const matchLeadToStage = (l: any, stageName: string): boolean => {
    if (!stageName || stageName === 'All Leads' || stageName === 'ALL') return true
    let cf: any = l.custom_fields
    if (typeof cf === 'string') {
      try { while (typeof cf === 'string') cf = JSON.parse(cf) } catch (e) { cf = null }
    }
    const statusLower = (l.status || '').trim().toLowerCase()
    const pipelineLower = (l.pipeline_stage || '').trim().toLowerCase()
    const cfStage = (cf?.pipeline_stage || cf?.status || cf?.lead_status || cf?.client_status || '').trim().toLowerCase()
    const s1 = statusLower || pipelineLower || cfStage || 'new lead'
    const s2 = pipelineLower || statusLower || cfStage || 'new lead'
    const s3 = cfStage || pipelineLower || statusLower || 'new lead'

    const checkMatch = (s: string) => {
      const sNorm = s.replace(/_/g, ' ').trim().toLowerCase()
      const targetNorm = stageName.replace(/_/g, ' ').trim().toLowerCase()

      if (stageName === 'New Lead') {
        return ['new lead', 'new', 'fresh', 'uncontacted', ''].includes(sNorm)
      } else if (stageName === 'Contacted') {
        return ['contacted', 'contact'].includes(sNorm)
      } else if (stageName === 'Requirement Taken') {
        return ['requirement taken', 'requirement', 'qualified'].includes(sNorm)
      } else if (stageName === 'Appointment Booked') {
        return ['appointment booked', 'appointment', 'booked'].includes(sNorm)
      } else if (stageName === 'Visit Planned') {
        return ['visit planned', 'visit plan', 'planned', 'site visit planned'].includes(sNorm)
      } else if (stageName === 'Visit Done') {
        return ['visit done', 'appointment done', 'visited', 'site visit done'].includes(sNorm)
      } else if (stageName === 'Revisit Done') {
        return ['revisit done', 'revisit', 're visited', 're-visited'].includes(sNorm)
      } else if (stageName === 'Meeting Planned') {
        return ['meeting planned', 'meeting plan'].includes(sNorm)
      } else if (stageName === 'Meeting Done') {
        return ['meeting done'].includes(sNorm)
      } else if (stageName === 'Never Picked') {
        return ['never picked', 'dnp', 'not picked'].includes(sNorm)
      } else if (stageName === 'Negotiation') {
        return ['negotiation', 'negotiating', 'offer'].includes(sNorm)
      } else if (stageName === 'Deal/Token') {
        return ['deal/token', 'deal', 'token', 'closed', 'won', 'deal won'].includes(sNorm)
      } else if (stageName === 'Dealer') {
        return ['dealer', 'broker', 'channel partner'].includes(sNorm)
      } else if (stageName === 'Plan Postponed') {
        return ['plan postponed', 'postponed'].includes(sNorm)
      } else if (stageName === 'Already Purchased') {
        return ['already purchased', 'purchased'].includes(sNorm)
      } else if (stageName === 'Lost/NI') {
        return ['lost/ni', 'lost', 'ni', 'unqualified', 'not interested', 'junk'].includes(sNorm)
      } else if (stageName === 'Different Requirement') {
        return ['different requirement', 'different req'].includes(sNorm)
      }
      return sNorm === targetNorm
    }

    return checkMatch(s1) || checkMatch(s2) || checkMatch(s3)
  }

  // 2. 4 Primary Section Counts (All, Fresh, Ongoing, Not Interested)
  const sectionCounts = useMemo(() => {
    const fresh = leadsMatchingFilters.filter(l => categorizeLeadStage(l, customStages) === 'fresh').length
    const ongoing = leadsMatchingFilters.filter(l => categorizeLeadStage(l, customStages) === 'ongoing').length
    const not_interested = leadsMatchingFilters.filter(l => categorizeLeadStage(l, customStages) === 'not_interested').length
    // "All Leads" lists every matching lead (categorizeLeadStage can also return
    // 'trash'), so its badge must be the real total rather than the sum of the three
    // buckets - otherwise the tab advertised fewer leads than it rendered.
    const all = leadsMatchingFilters.length

    return { all, fresh, ongoing, not_interested }
  }, [leadsMatchingFilters, customStages])

  // Backward compatibility for stageCounts
  const stageCounts: Record<string, number> = useMemo(() => {
    const counts: Record<string, number> = {}
    STAGES.forEach(s => {
      counts[s] = leadsMatchingFilters.filter(l => matchLeadToStage(l, s)).length
    })
    return counts
  }, [leadsMatchingFilters])

  // 3. Final filtered list based on Active Section and Specific Stage
  const filteredLeads = useMemo(() => {
    const list = leadsMatchingFilters.filter(l => {

      // 1. Specific Stage Filter (if selected in filter drawer)
      if (selectedSpecificStage && selectedSpecificStage !== 'ALL') {
        if (!matchLeadToStage(l, selectedSpecificStage)) return false
      }

      // 2. Main Section Filter
      // 'dialer' is not a stage bucket - it swaps in the dialer view - so it must not
      // be compared against a lead category (that comparison emptied the list).
      if (activeSection === 'all' || activeSection === 'dialer') {
        return true
      }
      return categorizeLeadStage(l, customStages) === activeSection
    })

    return list.sort((a, b) => {
      if (sortOrder === 'last_attempted') {
        const getAttemptTime = (l: any) => {
          let cf = l.custom_fields
          if (typeof cf === 'string') {
            try { cf = JSON.parse(cf) } catch (e) {}
          }
          const tFollowup = cf?.last_followup_at ? new Date(cf.last_followup_at).getTime() : 0
          const tAction = cf?.last_action_date ? new Date(cf.last_action_date).getTime() : 0
          const tCallInitiated = cf?.last_call_initiated_at ? new Date(cf.last_call_initiated_at).getTime() : 0
          const tLastCall = l.last_call_at ? new Date(l.last_call_at).getTime() : 0
          
          const lastAttempt = Math.max(tFollowup, tAction, tCallInitiated, tLastCall)
          if (lastAttempt > 0) return lastAttempt

          return new Date(l.facebook_created_at || l.created_at || 0).getTime()
        }
        return getAttemptTime(b) - getAttemptTime(a)
      }

      if (sortOrder === 'crm_newest') {
        const crmTimeA = new Date(a.created_at || 0).getTime()
        const crmTimeB = new Date(b.created_at || 0).getTime()
        return crmTimeB - crmTimeA
      }

      if (sortOrder === 'score_highest') {
        const scoreA = typeof a.lead_score === 'number' ? a.lead_score : 0
        const scoreB = typeof b.lead_score === 'number' ? b.lead_score : 0
        return scoreB - scoreA
      }

      // Default: sort by Lead Reception / Arrival Date
      const receivedTimeA = new Date(a.facebook_created_at || a.created_at || 0).getTime()
      const receivedTimeB = new Date(b.facebook_created_at || b.created_at || 0).getTime()

      if (sortOrder === 'received_oldest' || sortOrder === 'oldest') {
        return receivedTimeA - receivedTimeB
      }

      // 'received_newest' or 'newest'
      return receivedTimeB - receivedTimeA
    })
  }, [leadsMatchingFilters, activeSection, selectedSpecificStage, customStages, searchQuery, sortOrder])

  const totalFilteredCount = filteredLeads.length
  const totalPages = Math.max(1, Math.ceil(totalFilteredCount / leadsPerPage))

  // Auto-clamp currentPage if filtered leads count decreases
  useEffect(() => {
    if (currentPage > totalPages && totalPages > 0) {
      setCurrentPage(totalPages)
    }
  }, [currentPage, totalPages])

  const currentLeads = useMemo(() => {
    const start = (currentPage - 1) * leadsPerPage
    return filteredLeads.slice(start, start + leadsPerPage)
  }, [filteredLeads, currentPage, leadsPerPage])

  const renderPagination = (position: 'top' | 'bottom') => {
    if (totalPages <= 1) return null
    return (
        <div className={`flex flex-col sm:flex-row justify-center items-center gap-4 ${position === 'top' ? 'mb-6' : 'mt-8'}`}>
            <div className="flex items-center gap-3">
                <button 
                    onClick={() => {
                        const newPage = Math.max(1, currentPage - 1)
                        setCurrentPage(newPage)
                        window.scrollTo({ top: 0, behavior: 'smooth' })
                    }}
                    disabled={currentPage === 1}
                    type="button"
                    className="px-5 py-2.5 rounded-2xl bg-white border border-slate-200 font-bold text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                >
                    Previous
                </button>
                <span className="text-sm font-bold text-slate-500">
                    Page {currentPage} of {totalPages}
                </span>
                <button 
                    type="button"
                    onClick={() => {
                        const newPage = Math.min(totalPages, currentPage + 1)
                        setCurrentPage(newPage)
                        window.scrollTo({ top: 0, behavior: 'smooth' })
                    }}
                    disabled={currentPage === totalPages}
                    className="px-5 py-2.5 rounded-2xl bg-white border border-slate-200 font-bold text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                >
                    Next
                </button>
            </div>
            <div className="flex items-center gap-2">
                <span className="text-xs font-bold text-slate-500">Go to page:</span>
                <input 
                    type="number"
                    min={1}
                    max={totalPages}
                    value={pageInputVal}
                    onChange={(e) => setPageInputVal(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                            const val = parseInt(pageInputVal, 10)
                            if (val >= 1 && val <= totalPages) {
                                setCurrentPage(val)
                                window.scrollTo({ top: 0, behavior: 'smooth' })
                            } else {
                                alert(`Please enter a page between 1 and ${totalPages}`)
                            }
                        }
                    }}
                    className="w-16 px-2.5 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-bold text-slate-700 text-center outline-none focus:border-blue-400 transition-all shadow-sm"
                />
                <button
                    type="button"
                    onClick={() => {
                        const val = parseInt(pageInputVal, 10)
                        if (val >= 1 && val <= totalPages) {
                            setCurrentPage(val)
                            window.scrollTo({ top: 0, behavior: 'smooth' })
                        } else {
                            alert(`Please enter a page between 1 and ${totalPages}`)
                        }
                    }}
                    className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-bold transition-all shadow-sm"
                >
                    Go
                </button>
            </div>

            <div className="flex items-center gap-1.5 bg-slate-50 px-3 py-1 rounded-xl border border-slate-200/80">
                <span className="text-xs font-extrabold text-slate-500">Leads per page:</span>
                <select
                    value={leadsPerPage}
                    onChange={(e) => setLeadsPerPage(parseInt(e.target.value, 10))}
                    className="bg-white border border-slate-200 text-slate-800 text-xs font-extrabold rounded-lg py-1 px-2 outline-none cursor-pointer hover:border-blue-400"
                >
                    <option value="10">10</option>
                    <option value="25">25</option>
                    <option value="50">50</option>
                    <option value="100">100</option>
                    <option value="200">200</option>
                    <option value="500">500</option>
                </select>
            </div>
        </div>
    )
  }

  return (
    <div className="min-h-screen bg-[#F8FAFC] pb-32 pt-16 relative">
      
      {/* FIXED REFRESH BUTTON */}
      <button 
          onClick={() => fetchLeads(true)}
          className="fixed top-4 right-4 z-[60] bg-white/90 backdrop-blur-md p-2.5 rounded-full shadow-md border border-slate-200 text-slate-500 hover:text-blue-600 transition-all active:scale-95"
          title="Refresh Leads"
      >
          <RefreshCw size={18} className={isRefreshing ? "animate-spin text-blue-600" : ""} />
      </button>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8">
        
        {/* HEADER */}
        <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 mb-6">
            <div>
                <h1 className="text-2xl sm:text-4xl font-extrabold text-slate-900 tracking-tight ml-1">CRM Pipeline</h1>
                <div className="flex items-center gap-3 mt-1.5 ml-1">
                    <p className="text-slate-500 text-xs sm:text-sm font-medium">Manage and distribute your leads</p>
                    {!isPushEnabled ? (
                        <button onClick={enablePushNotifications} className="text-[10px] text-blue-600 font-bold flex items-center gap-1.5 bg-blue-100/50 px-2.5 py-1 rounded-lg hover:bg-blue-100 transition-colors">
                            <Bell size={12} /> Enable Alerts
                        </button>
                    ) : <TestNotificationBtn />}
                </div>
            </div>
            
            {/* MOBILE COLLAPSIBLE ACTIONS TOGGLE BUTTON */}
            <div className="w-full md:hidden">
              <button
                type="button"
                onClick={() => setShowMobileCrmActions(!showMobileCrmActions)}
                className="w-full py-2.5 px-4 bg-white border border-slate-200 rounded-2xl text-xs font-black text-slate-700 flex items-center justify-between shadow-xs transition-all active:scale-98"
              >
                <span className="flex items-center gap-2">
                  <Tag size={14} className="text-blue-600" />
                  <span>CRM Actions & Controls</span>
                </span>
                <ChevronDown size={16} className={`transition-transform duration-200 text-slate-500 ${showMobileCrmActions ? 'rotate-180' : ''}`} />
              </button>
            </div>

            <div className={`gap-2 flex-wrap w-full md:w-auto ${showMobileCrmActions ? 'flex' : 'hidden md:flex'}`}>
                {isAdminLike && role !== 'agent' && (
                    <>
                        <button onClick={() => setIsGroupDistributionModalOpen(true)} className="flex-1 md:flex-none p-3 rounded-2xl shadow-sm border border-blue-200 bg-gradient-to-r from-blue-600 to-indigo-600 text-white hover:from-blue-500 hover:to-indigo-500 active:scale-95 transition-all flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 cursor-pointer shadow-md shadow-blue-600/20">
                            <SlidersHorizontal size={16} />
                            <span className="font-bold text-[10px] sm:text-sm">Group Lead Distribution</span>
                        </button>
                        <button onClick={() => setIsFilteredBulkTransferModalOpen(true)} className="flex-1 md:flex-none p-3 rounded-2xl shadow-sm border border-purple-200 bg-gradient-to-r from-purple-600 to-indigo-600 text-white hover:from-purple-500 hover:to-indigo-500 active:scale-95 transition-all flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 cursor-pointer shadow-md shadow-purple-600/20">
                            <ArrowRightLeft size={16} />
                            <span className="font-bold text-[10px] sm:text-sm">Bulk Transfer / Reassign</span>
                        </button>
                        <button onClick={() => { 
                            setIsSyncModalOpen(true); 
                            const urlParams = new URLSearchParams(window.location.search);
                            const impersonateId = urlParams.get('impersonate');
                            fetch(`/api/facebook/forms${impersonateId ? `?impersonate=${impersonateId}` : ''}`).then(r=>r.json()).then(d=>setForms(d.forms||[])) 
                        }} className="flex-1 md:flex-none p-3 rounded-2xl shadow-sm border border-emerald-200 bg-emerald-50 text-emerald-600 hover:bg-emerald-100 active:scale-95 transition-all flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2">
                            <Download size={16} />
                            <span className="font-bold text-[10px] sm:text-sm">Sync Meta</span>
                        </button>
                        <button 
                            onClick={async () => {
                                setIsSyncingCalls(true)
                                try {
                                    const res = await syncAndroidCallLogs()
                                    if (res.success) {
                                        toast.success(`Synced ${res.syncedCount} calls and matched ${res.matchedLeadsCount} leads!`)
                                        fetchLeads(true)
                                    } else {
                                        toast.error(res.error || 'Failed to sync call logs')
                                    }
                                } catch (e: any) {
                                    toast.error('Sync error: ' + e.message)
                                } finally {
                                    setIsSyncingCalls(false)
                                }
                            }}
                            disabled={isSyncingCalls}
                            className="flex-1 md:flex-none p-3 rounded-2xl shadow-sm border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 active:scale-95 transition-all flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 disabled:opacity-50"
                        >
                            <Phone size={16} className={isSyncingCalls ? 'animate-spin text-blue-600' : 'text-blue-600'} />
                            <span className="font-bold text-[10px] sm:text-sm">{isSyncingCalls ? 'Syncing...' : 'Sync Calls'}</span>
                        </button>
                        <button 
                            onClick={() => setIsDownloadLeadsModalOpen(true)} 
                            className="flex-1 md:flex-none p-3 rounded-2xl shadow-sm border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 active:scale-95 transition-all flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 cursor-pointer font-bold"
                            title="Download Leads to CSV based on custom filters & selected fields"
                        >
                            <FileSpreadsheet size={16} className="text-emerald-700" />
                            <span className="font-bold text-[10px] sm:text-sm">Download Leads</span>
                        </button>
                        <button onClick={downloadAllVCard} className="flex-1 md:flex-none p-3 rounded-2xl shadow-sm border border-slate-200/60 bg-white hover:bg-slate-50 active:scale-95 transition-all flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2" title="Export All Contacts to Phone">
                            <Download size={16} className="text-slate-600" />
                            <span className="font-bold text-[10px] sm:text-sm text-slate-600">Export VCF</span>
                        </button>
                        <div className="flex items-center gap-1">
                            <button onClick={() => fileInputRef.current?.click()} className="flex-1 md:flex-none p-3 rounded-2xl shadow-sm border border-slate-200/60 bg-white hover:bg-slate-50 active:scale-95 transition-all flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2">
                                <Upload size={16} className="text-slate-600" />
                                <span className="font-bold text-[10px] sm:text-sm text-slate-600">Import CSV</span>
                            </button>
                            <div className="relative group">
                                <button type="button" className="p-1 text-slate-400 hover:text-slate-600 transition-colors focus:outline-none" title="CSV Format Guide">
                                    <HelpCircle size={16} />
                                </button>
                                <div className="absolute right-0 top-full mt-2 w-80 p-4 bg-slate-950 text-white text-xs rounded-2xl shadow-xl border border-slate-800 opacity-0 scale-95 pointer-events-none group-hover:opacity-100 group-hover:scale-100 transition-all duration-200 z-50">
                                    <p className="font-bold text-slate-200 mb-1.5 flex items-center gap-1.5">
                                        <Sparkles size={13} className="text-amber-400" /> Smart CSV Column Mapping
                                    </p>
                                    <p className="text-slate-400 leading-relaxed mb-2 font-medium">
                                        Upload any CSV file. Map Name, Phone, Email, City, Budget, and all survey/questionnaire columns with instant live preview before importing!
                                    </p>
                                    <div className="bg-slate-900 p-2.5 rounded-lg border border-slate-800 font-mono text-[10px] text-emerald-400 space-y-1">
                                        <div>full_name, phone_number, email, ...</div>
                                        <div>John Doe, +919876543210, ...</div>
                                    </div>
                                    <p className="text-[10px] text-slate-400 mt-2 font-semibold leading-normal">
                                        Cleanly strips prefixes like <code className="text-amber-300">p:+91</code> and preserves all custom questionnaire data.
                                    </p>
                                </div>
                            </div>
                        </div>
                        <input type="file" ref={fileInputRef} onChange={handleFileUpload} accept=".csv" className="hidden" />
                    </>
                )}
                
                <button onClick={() => setIsAddModalOpen(true)} className="flex-1 md:flex-none bg-slate-900 text-white p-3 rounded-2xl shadow-md shadow-slate-900/20 active:scale-95 transition-all flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 font-bold">
                    <Plus size={16} strokeWidth={3} /> 
                    <span className="text-[10px] sm:text-sm">Add Lead</span>
                </button>
            </div>
        </div>

        {/* SEARCH, VIEW SWITCHER & FILTERS BAR */}
        <div className="bg-white p-4 sm:p-5 rounded-[1.5rem] xs:rounded-[2rem] shadow-sm border border-slate-200/60 mb-8 space-y-4">
            
            <div className="flex flex-col md:flex-row items-center gap-3">
                {/* Search Input */}
                <div className="relative flex-1 w-full">
                    <Search className="absolute left-5 top-1/2 -translate-y-1/2 text-slate-400" size={18} />
                    <input 
                        type="text" 
                        placeholder="Search by name, phone, or email..." 
                        value={searchQuery} 
                        onChange={(e) => setSearchQuery(e.target.value)} 
                        className="w-full bg-slate-50 hover:bg-slate-100/50 focus:bg-white pl-12 pr-5 py-3.5 rounded-2xl text-sm font-medium border border-slate-200/60 focus:border-blue-400 focus:ring-4 focus:ring-blue-500/20 outline-none transition-all" 
                    />
                </div>

                {/* Mobile Toggle Button for View & Filter Controls */}
                <button 
                  type="button" 
                  onClick={() => setIsMobileControlsCollapsed(!isMobileControlsCollapsed)}
                  className="sm:hidden flex items-center justify-between w-full bg-slate-100/90 hover:bg-slate-200/80 border border-slate-200/80 rounded-2xl px-4 py-2.5 transition-all text-left font-extrabold text-xs text-slate-700 active:scale-98 cursor-pointer shrink-0"
                >
                  <div className="flex items-center gap-2">
                    <SlidersHorizontal size={14} className="text-blue-600" />
                    <span>View & Filter Controls</span>
                    {(selectedCampaigns.length > 0 || selectedForm || selectedAgentFilter !== 'ALL' || selectedDateRange !== 'ALL' || selectedDnpFilter !== 'ALL' || selectedNextActionFilter !== 'ALL' || selectedNextActionType !== 'ALL') && (
                      <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse"></span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-slate-400 font-bold text-[10px] uppercase tracking-wider">
                    <span>{isMobileControlsCollapsed ? 'Show' : 'Hide'}</span>
                    {isMobileControlsCollapsed ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
                  </div>
                </button>

                {/* View Mode Switcher (Cards vs Table List) - Collapsible on Mobile */}
                <div className={`${isMobileControlsCollapsed ? 'hidden sm:flex' : 'flex'} flex-col sm:flex-row items-center gap-3 w-full md:w-auto`}>
                    <div className="bg-slate-100 p-1.5 rounded-2xl flex items-center gap-1 border border-slate-200/80 shrink-0 self-stretch sm:self-auto justify-center w-full sm:w-auto">
                        <button
                            type="button"
                            onClick={() => setViewModeState('cards')}
                            className={`px-3.5 py-2 rounded-xl text-xs font-extrabold flex items-center justify-center gap-1.5 transition-all flex-1 sm:flex-initial ${
                                viewMode === 'cards'
                                    ? 'bg-white text-slate-900 shadow-sm border border-slate-200/50'
                                    : 'text-slate-500 hover:text-slate-800'
                            }`}
                            title="Cards View"
                        >
                            <LayoutGrid size={15} /> Grid Cards
                        </button>
                        <button
                            type="button"
                            onClick={() => setViewModeState('table')}
                            className={`px-3.5 py-2 rounded-xl text-xs font-extrabold flex items-center justify-center gap-1.5 transition-all flex-1 sm:flex-initial ${
                                viewMode === 'table'
                                    ? 'bg-white text-slate-900 shadow-sm border border-slate-200/50'
                                    : 'text-slate-500 hover:text-slate-800'
                            }`}
                            title="Table List View"
                        >
                            <List size={15} /> List Table
                        </button>
                    </div>

                    <select
                        value={sortOrder}
                        onChange={(e) => setSortOrder(e.target.value as any)}
                        className="bg-white border border-slate-200/80 text-slate-800 font-extrabold text-xs rounded-2xl px-3.5 py-3.5 shadow-xs focus:outline-none focus:border-blue-500 cursor-pointer shrink-0"
                    >
                        <option value="received_newest">📥 Sort: Lead Received (Newest)</option>
                        <option value="received_oldest">📥 Sort: Lead Received (Oldest)</option>
                        <option value="crm_newest">🆕 Sort: Added to CRM (Newest)</option>
                        <option value="last_attempted">⚡ Sort: Recently Attempted</option>
                        <option value="score_highest">⭐ Sort: Highest Score</option>
                    </select>

                    {/* Prominent Visible Stage Filter Outside Filter Button */}
                    <div className="relative shrink-0 min-w-[150px] sm:min-w-[190px]">
                        <select 
                            value={selectedSpecificStage} 
                            onChange={(e) => {
                                setSelectedSpecificStage(e.target.value)
                                setCurrentPage(1)
                            }} 
                            className={`w-full appearance-none font-extrabold text-xs rounded-2xl pl-3.5 pr-8 py-3.5 shadow-xs focus:outline-none cursor-pointer truncate transition-all border ${
                                selectedSpecificStage !== 'ALL' 
                                    ? 'bg-indigo-600 text-white border-indigo-600 focus:ring-4 focus:ring-indigo-500/20' 
                                    : 'bg-white text-slate-800 border-slate-200/80 hover:bg-slate-50 focus:border-indigo-500'
                            }`}
                        >
                            <option value="ALL" className="text-slate-800 bg-white">🏷️ All Stages ({activeSection === 'ongoing' ? 'Ongoing' : activeSection === 'not_interested' ? 'Not Interested' : activeSection === 'fresh' ? 'Fresh' : 'All'})</option>
                            {availableStagesForSection.map(s => (
                                <option key={s.id} value={s.name} className="text-slate-800 bg-white">📍 {s.name}</option>
                            ))}
                        </select>
                        <ChevronDown size={14} className={`absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none ${selectedSpecificStage !== 'ALL' ? 'text-white' : 'text-slate-400'}`} />
                    </div>

                    {(() => {
                        const activeFiltersCount = [
                            selectedCampaigns.length > 0,
                            Boolean(selectedForm),
                            selectedAgentFilter !== 'ALL',
                            selectedDateRange !== 'ALL' || Boolean(crmCustomDate) || Boolean(crmStartDate && crmEndDate),
                            selectedDnpFilter !== 'ALL',
                            selectedNextActionFilter !== 'ALL',
                            selectedNextActionType !== 'ALL',
                            selectedSpecificStage !== 'ALL',
                        ].filter(Boolean).length;

                        return (
                            <button 
                                type="button"
                                onClick={() => setShowFilters(true)}
                                className={`px-5 py-3.5 rounded-2xl text-sm font-bold transition-all border flex items-center justify-center gap-2 shrink-0 w-full sm:w-auto cursor-pointer ${
                                    activeFiltersCount > 0 
                                        ? 'bg-slate-900 text-white border-slate-900 shadow-sm hover:bg-slate-800' 
                                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                                }`}
                            >
                                <Filter size={18} />
                                <span>Filters</span>
                                {activeFiltersCount > 0 && (
                                    <span className="px-2 py-0.5 rounded-full bg-blue-600 text-white text-[11px] font-black leading-none">
                                        {activeFiltersCount}
                                    </span>
                                )}
                            </button>
                        );
                    })()}
                </div>
            </div>

            {/* ACTIVE FILTERS CHIPS BAR */}
            {(() => {
                const activeCount = [
                    selectedCampaigns.length > 0,
                    Boolean(selectedForm),
                    Boolean(selectedCsvAudience),
                    selectedAgentFilter !== 'ALL',
                    selectedDateRange !== 'ALL' || Boolean(crmCustomDate) || Boolean(crmStartDate && crmEndDate),
                    selectedDnpFilter !== 'ALL',
                    selectedNextActionFilter !== 'ALL',
                    selectedNextActionType !== 'ALL',
                    selectedSpecificStage !== 'ALL',
                ].filter(Boolean).length;

                const clearAll = () => {
                    setSelectedCampaigns([]);
                    setSelectedForm('');
                    setSelectedCsvAudience('');
                    setSelectedAgentFilter('ALL');
                    setSelectedDateRange('ALL');
                    setCrmCustomDate('');
                    setCrmStartDate('');
                    setCrmEndDate('');
                    setSelectedDnpFilter('ALL');
                    setSelectedNextActionFilter('ALL');
                    setSelectedNextActionType('ALL');
                    setSelectedSpecificStage('ALL');
                    setCurrentPage(1);
                };

                if (activeCount === 0) return null;

                return (
                    <div className="flex items-center gap-2 flex-wrap pt-2 animate-in fade-in duration-200">
                        <span className="text-[10px] font-black uppercase text-slate-400 tracking-wider flex items-center gap-1">
                            <Filter size={11} /> Active Filters ({activeCount}):
                        </span>
                        {selectedCampaigns.length > 0 && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-blue-50 text-blue-700 border border-blue-200 text-xs font-bold shadow-2xs">
                                <span>Campaigns ({selectedCampaigns.length})</span>
                                <button type="button" onClick={() => setSelectedCampaigns([])} className="hover:text-blue-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        {selectedForm && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-purple-50 text-purple-700 border border-purple-200 text-xs font-bold shadow-2xs">
                                <span className="max-w-[150px] truncate">Form: {selectedForm}</span>
                                <button type="button" onClick={() => setSelectedForm('')} className="hover:text-purple-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        {selectedCsvAudience && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-teal-50 text-teal-800 border border-teal-200 text-xs font-bold shadow-2xs">
                                <span className="max-w-[200px] truncate">CSV: {selectedCsvAudience}</span>
                                <button type="button" onClick={() => setSelectedCsvAudience('')} className="hover:text-teal-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        {selectedAgentFilter !== 'ALL' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-slate-100 text-slate-700 border border-slate-200 text-xs font-bold shadow-2xs">
                                <span>Agent: {selectedAgentFilter === 'UNASSIGNED' ? 'Unassigned' : (team.find(m => m.id === selectedAgentFilter)?.business_name || 'Selected')}</span>
                                <button type="button" onClick={() => setSelectedAgentFilter('ALL')} className="hover:text-slate-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        {selectedSpecificStage !== 'ALL' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs font-bold shadow-2xs">
                                <span>Stage: {selectedSpecificStage}</span>
                                <button type="button" onClick={() => setSelectedSpecificStage('ALL')} className="hover:text-indigo-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        {selectedDnpFilter !== 'ALL' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 text-xs font-bold shadow-2xs">
                                <span>DNP: {selectedDnpFilter}</span>
                                <button type="button" onClick={() => setSelectedDnpFilter('ALL')} className="hover:text-rose-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        {selectedNextActionFilter !== 'ALL' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-purple-50 text-purple-700 border border-purple-200 text-xs font-bold shadow-2xs">
                                <span>Action: {selectedNextActionFilter}</span>
                                <button type="button" onClick={() => setSelectedNextActionFilter('ALL')} className="hover:text-purple-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        {selectedNextActionType !== 'ALL' && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-purple-50 text-purple-700 border border-purple-200 text-xs font-bold shadow-2xs">
                                <span>Type: {selectedNextActionType}</span>
                                <button type="button" onClick={() => setSelectedNextActionType('ALL')} className="hover:text-purple-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        {(selectedDateRange !== 'ALL' || crmCustomDate || (crmStartDate && crmEndDate)) && (
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold shadow-2xs">
                                <span>Date: {crmCustomDate ? crmCustomDate : (crmStartDate && crmEndDate) ? `${crmStartDate} → ${crmEndDate}` : selectedDateRange}</span>
                                <button type="button" onClick={() => { setSelectedDateRange('ALL'); setCrmCustomDate(''); setCrmStartDate(''); setCrmEndDate(''); }} className="hover:text-emerald-900 cursor-pointer"><X size={12} /></button>
                            </span>
                        )}
                        <button
                            type="button"
                            onClick={clearAll}
                            className="text-xs font-black text-rose-600 hover:text-rose-800 hover:underline px-2 py-0.5 cursor-pointer ml-1"
                        >
                            Reset All
                        </button>
                    </div>
                );
            })()}

            {/* CRM ALL FILTERS MODAL */}
            {showFilters && (
                <div 
                    className="fixed inset-0 z-[120] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 animate-in fade-in duration-200"
                    onClick={() => setShowFilters(false)}
                >
                    <div 
                        className="bg-white w-full max-w-4xl rounded-[2rem] shadow-2xl flex flex-col max-h-[90vh] overflow-hidden border border-slate-100 animate-in zoom-in-95 duration-200"
                        onClick={(e) => e.stopPropagation()}
                    >
                        {/* Modal Header */}
                        <div className="p-5 sm:p-6 border-b border-slate-100 flex items-center justify-between bg-white flex-shrink-0">
                            <div>
                                <div className="flex items-center gap-2.5">
                                    <div className="p-2 bg-blue-50 text-blue-600 rounded-xl">
                                        <Filter size={20} />
                                    </div>
                                    <h3 className="text-base sm:text-lg font-black text-slate-900">CRM Filters</h3>
                                    {(() => {
                                        const count = [
                                            selectedCampaigns.length > 0,
                                            Boolean(selectedForm),
                                            selectedAgentFilter !== 'ALL',
                                            selectedDateRange !== 'ALL' || Boolean(crmCustomDate) || Boolean(crmStartDate && crmEndDate),
                                            selectedDnpFilter !== 'ALL',
                                            selectedNextActionFilter !== 'ALL',
                                            selectedNextActionType !== 'ALL',
                                            selectedSpecificStage !== 'ALL',
                                        ].filter(Boolean).length;
                                        if (count === 0) return null;
                                        return (
                                            <span className="bg-blue-600 text-white text-[11px] font-black px-2.5 py-0.5 rounded-full">
                                                {count} Active
                                            </span>
                                        );
                                    })()}
                                </div>
                                <p className="text-xs text-slate-500 font-medium mt-1">
                                    Filter and segment leads by marketing campaigns, assigned team members, pipeline stages, follow-up actions, and dates.
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowFilters(false)}
                                className="bg-slate-50 hover:bg-slate-100 p-2 rounded-full text-slate-400 hover:text-slate-600 transition-all cursor-pointer"
                            >
                                <X size={18} />
                            </button>
                        </div>

                        {/* Modal Body */}
                        <div className="p-5 sm:p-6 overflow-y-auto custom-scrollbar space-y-5 bg-slate-50/50">
                            {/* Section 1: Date Created & Timeline */}
                            <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-xs space-y-4">
                                <h4 className="text-xs font-black uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                                    <Calendar size={14} className="text-emerald-600" /> Date Created & Timeline
                                </h4>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                    {/* Date Range Preset */}
                                    <div className="relative flex-1">
                                        <label className="block text-[10px] font-black text-slate-500 uppercase mb-1.5">Date Created Preset</label>
                                        <select value={selectedDateRange} onChange={(e) => setSelectedDateRange(e.target.value)} className="w-full appearance-none bg-slate-50 hover:bg-slate-100/80 border border-slate-200 text-slate-700 text-xs font-bold rounded-xl py-3 pl-3 pr-8 outline-none focus:ring-4 focus:ring-blue-500/20 transition-all cursor-pointer truncate">
                                            <option value="ALL">All Time</option>
                                            <option value="TODAY">Today</option>
                                            <option value="YESTERDAY">Yesterday</option>
                                            <option value="7D">Last 7 Days</option>
                                            <option value="30D">Last 30 Days</option>
                                        </select>
                                        <ChevronDown size={14} className="absolute right-3 bottom-3 text-slate-400 pointer-events-none" />
                                    </div>

                                    {/* Custom Date Pickers */}
                                    <div className="space-y-2">
                                        <div className="flex items-center justify-between">
                                            <label className="block text-[10px] font-black text-blue-600 uppercase">Custom Specific Date / Range</label>
                                            <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg text-[10px] font-bold">
                                                <button
                                                    type="button"
                                                    onClick={() => { setCrmDateFilterMode('single'); setCrmStartDate(''); setCrmEndDate(''); }}
                                                    className={`px-2 py-0.5 rounded-md transition-all cursor-pointer ${crmDateFilterMode === 'single' ? 'bg-white text-blue-700 shadow-2xs' : 'text-slate-500'}`}
                                                >
                                                    Single
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => { setCrmDateFilterMode('range'); setCrmCustomDate(''); }}
                                                    className={`px-2 py-0.5 rounded-md transition-all cursor-pointer ${crmDateFilterMode === 'range' ? 'bg-white text-blue-700 shadow-2xs' : 'text-slate-500'}`}
                                                >
                                                    Range
                                                </button>
                                            </div>
                                        </div>

                                        {crmDateFilterMode === 'single' ? (
                                            <input
                                                type="date"
                                                value={crmCustomDate}
                                                onChange={(e) => {
                                                    setCrmCustomDate(e.target.value)
                                                    setCrmStartDate('')
                                                    setCrmEndDate('')
                                                }}
                                                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-800 outline-none focus:border-blue-500"
                                            />
                                        ) : (
                                            <div className="grid grid-cols-2 gap-2">
                                                <input
                                                    type="date"
                                                    value={crmStartDate}
                                                    placeholder="Start Date"
                                                    onChange={(e) => {
                                                        setCrmStartDate(e.target.value)
                                                        setCrmCustomDate('')
                                                    }}
                                                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-800 outline-none focus:border-blue-500"
                                                />
                                                <input
                                                    type="date"
                                                    value={crmEndDate}
                                                    placeholder="End Date"
                                                    onChange={(e) => {
                                                        setCrmEndDate(e.target.value)
                                                        setCrmCustomDate('')
                                                    }}
                                                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-800 outline-none focus:border-blue-500"
                                                />
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* Section 2: Marketing Source & Campaigns */}
                            <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-xs space-y-4">
                                <h4 className="text-xs font-black uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                                    <Target size={14} className="text-blue-600" /> Marketing Source & Campaigns
                                </h4>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                    {/* Searchable Campaign Filter (Multi-Select) */}
                                    <div className="relative flex-1" ref={campaignFilterRef}>
                                        <label className="block text-[10px] font-black text-slate-500 uppercase mb-1.5">
                                            Meta Campaigns {selectedCampaigns.length > 0 && `(${selectedCampaigns.length} selected)`}
                                        </label>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setIsCampaignFilterOpen(!isCampaignFilterOpen)
                                                if (!isCampaignFilterOpen) setCampaignFilterSearch('')
                                            }}
                                            className={`w-full bg-slate-50 hover:bg-slate-100/80 border ${
                                                selectedCampaigns.length > 0 ? 'border-blue-500 bg-blue-50/40 text-blue-900' : 'border-slate-200 text-slate-700'
                                            } text-xs font-bold rounded-xl py-3 pl-3 pr-3 text-left outline-none focus:ring-4 focus:ring-blue-500/20 transition-all cursor-pointer flex items-center justify-between shadow-xs`}
                                            title={selectedCampaigns.length === 0 ? 'All Campaigns' : selectedCampaigns.join(', ')}
                                        >
                                            <span className="truncate flex-1 flex items-center gap-1.5">
                                                <span className="truncate">
                                                    {selectedCampaigns.length === 0
                                                        ? 'All Campaigns'
                                                        : selectedCampaigns.length === 1
                                                            ? selectedCampaigns[0]
                                                            : `${selectedCampaigns.length} Campaigns Selected`}
                                                </span>
                                                {selectedCampaigns.length > 1 && (
                                                    <span className="bg-blue-600 text-white text-[9px] font-black px-1.5 py-0.5 rounded-md shrink-0">
                                                        {selectedCampaigns.length}
                                                    </span>
                                                )}
                                            </span>
                                            {selectedCampaigns.length > 0 ? (
                                                <span
                                                    onClick={(e) => {
                                                        e.stopPropagation()
                                                        setSelectedCampaigns([])
                                                        setCurrentPage(1)
                                                    }}
                                                    className="p-0.5 hover:bg-blue-200/60 rounded-md text-blue-600 ml-1 transition-colors shrink-0 cursor-pointer"
                                                    title="Clear Campaign Filter"
                                                >
                                                    <X size={13} />
                                                </span>
                                            ) : (
                                                <ChevronDown size={14} className={`text-slate-400 shrink-0 transition-transform ${isCampaignFilterOpen ? 'rotate-180' : ''}`} />
                                            )}
                                        </button>

                                        {isCampaignFilterOpen && (
                                            <div className="mt-2 bg-white border border-slate-200 rounded-2xl shadow-lg p-3 space-y-2.5 animate-in fade-in zoom-in-95 duration-150">
                                                {/* Search input */}
                                                <div className="relative">
                                                    <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                                                    <input
                                                        type="text"
                                                        autoFocus
                                                        placeholder="Search campaigns..."
                                                        value={campaignFilterSearch}
                                                        onChange={(e) => setCampaignFilterSearch(e.target.value)}
                                                        className="w-full pl-8 pr-7 py-2 bg-slate-50 hover:bg-slate-100/60 focus:bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-800 placeholder:text-slate-400 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 transition-all"
                                                    />
                                                    {campaignFilterSearch && (
                                                        <button
                                                            type="button"
                                                            onClick={() => setCampaignFilterSearch('')}
                                                            className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5 cursor-pointer"
                                                        >
                                                            <X size={12} />
                                                        </button>
                                                    )}
                                                </div>

                                                {/* Multi-select quick action header */}
                                                <div className="flex items-center justify-between px-1 text-[11px] font-bold text-slate-500">
                                                    <span>
                                                        {selectedCampaigns.length > 0
                                                            ? `${selectedCampaigns.length} of ${uniqueCampaigns.length} selected`
                                                            : 'Select one or more campaigns'}
                                                    </span>
                                                    <div className="flex items-center gap-2">
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                const filtered = uniqueCampaigns.filter(camp => !campaignFilterSearch.trim() || camp.toLowerCase().includes(campaignFilterSearch.toLowerCase().trim()))
                                                                setSelectedCampaigns(Array.from(new Set([...selectedCampaigns, ...filtered])))
                                                                setCurrentPage(1)
                                                            }}
                                                            className="text-blue-600 hover:underline cursor-pointer"
                                                        >
                                                            Select All
                                                        </button>
                                                        <span className="text-slate-300">•</span>
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                setSelectedCampaigns([])
                                                                setCurrentPage(1)
                                                            }}
                                                            className="text-slate-400 hover:text-red-500 hover:underline cursor-pointer"
                                                        >
                                                            Clear
                                                        </button>
                                                    </div>
                                                </div>

                                                {/* Options List */}
                                                <div className="max-h-52 overflow-y-auto space-y-1 custom-scrollbar pr-0.5">
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            setSelectedCampaigns([])
                                                            setCurrentPage(1)
                                                        }}
                                                        className={`w-full text-left px-3 py-2 rounded-xl text-xs font-extrabold flex items-center justify-between transition-all cursor-pointer ${
                                                            selectedCampaigns.length === 0 ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-700 hover:bg-slate-100'
                                                        }`}
                                                    >
                                                        <span>All Campaigns</span>
                                                        {selectedCampaigns.length === 0 && <CheckCircle2 size={13} />}
                                                    </button>

                                                    {uniqueCampaigns
                                                        .filter(camp => !campaignFilterSearch.trim() || camp.toLowerCase().includes(campaignFilterSearch.toLowerCase().trim()))
                                                        .map((camp, idx) => {
                                                            const isSelected = selectedCampaigns.includes(camp)
                                                            const isCampActive = activeCampaignSet.names.has(normalizeFilterLabel(camp))
                                                            return (
                                                                <div
                                                                    key={idx}
                                                                    onClick={() => {
                                                                        setSelectedCampaigns(prev =>
                                                                            prev.includes(camp) ? prev.filter(c => c !== camp) : [...prev, camp]
                                                                        )
                                                                        setCurrentPage(1)
                                                                    }}
                                                                    title={camp}
                                                                    className={`w-full text-left px-3 py-2 rounded-xl text-xs font-bold flex items-center justify-between gap-2.5 transition-all cursor-pointer select-none border ${
                                                                        isSelected
                                                                            ? 'bg-blue-50/80 text-blue-900 border-blue-200/80 shadow-xs font-black'
                                                                            : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900 border-transparent'
                                                                    }`}
                                                                >
                                                                    <div className="flex items-center gap-2.5 flex-1 min-w-0">
                                                                        <input
                                                                            type="checkbox"
                                                                            checked={isSelected}
                                                                            onChange={() => {}}
                                                                            className="rounded text-blue-600 focus:ring-blue-500 w-3.5 h-3.5 cursor-pointer shrink-0 pointer-events-none"
                                                                        />
                                                                        <span className="whitespace-normal break-words leading-relaxed text-left flex-1">{camp}</span>
                                                                        {isCampActive && (
                                                                            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider shrink-0 shadow-2xs ${
                                                                                isSelected ? 'bg-emerald-100 text-emerald-800 border border-emerald-300' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                                                            }`}>
                                                                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                                                                <span>Active</span>
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                            )
                                                        })}

                                                    {uniqueCampaigns.filter(camp => !campaignFilterSearch.trim() || camp.toLowerCase().includes(campaignFilterSearch.toLowerCase().trim())).length === 0 && (
                                                        <div className="py-4 text-center text-xs font-semibold text-slate-400">
                                                            No matching campaigns found
                                                        </div>
                                                    )}
                                                </div>

                                                <div className="pt-2 border-t border-slate-100 flex items-center justify-end">
                                                    <button
                                                        type="button"
                                                        onClick={() => setIsCampaignFilterOpen(false)}
                                                        className="px-3.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold transition-all cursor-pointer shadow-xs"
                                                    >
                                                        Done
                                                    </button>
                                                </div>
                                            </div>
                                        )}
                                    </div>

                                    {/* Searchable Lead Form / Source Filter */}
                                    <div className="relative flex-1" ref={formFilterRef}>
                                        <label className="block text-[10px] font-black text-slate-500 uppercase mb-1.5">Lead Form / Source</label>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setIsFormFilterOpen(!isFormFilterOpen)
                                                if (!isFormFilterOpen) setFormFilterSearch('')
                                            }}
                                            className={`w-full bg-slate-50 hover:bg-slate-100/80 border ${
                                                selectedForm ? 'border-purple-500 bg-purple-50/40 text-purple-900' : 'border-slate-200 text-slate-700'
                                            } text-xs font-bold rounded-xl py-3 pl-3 pr-3 text-left outline-none focus:ring-4 focus:ring-purple-500/20 transition-all cursor-pointer flex items-center justify-between shadow-xs`}
                                            title={selectedForm || 'All Lead Forms'}
                                        >
                                            <span className="truncate flex-1 flex items-center gap-1.5">
                                                <span className="truncate">{selectedForm ? selectedForm : 'All Lead Forms'}</span>
                                                {selectedForm && activeFormSet.names.has(normalizeFilterLabel(selectedForm)) && (
                                                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[9px] font-black uppercase tracking-wider bg-emerald-100 text-emerald-800 border border-emerald-300 shrink-0">
                                                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                                        <span>Active</span>
                                                    </span>
                                                )}
                                            </span>
                                            {selectedForm ? (
                                                <span
                                                    onClick={(e) => {
                                                        e.stopPropagation()
                                                        setSelectedForm('')
                                                        setCurrentPage(1)
                                                    }}
                                                    className="p-0.5 hover:bg-purple-200/60 rounded-md text-purple-600 ml-1 transition-colors shrink-0"
                                                    title="Clear Form Filter"
                                                >
                                                    <X size={13} />
                                                </span>
                                            ) : (
                                                <ChevronDown size={14} className={`text-slate-400 shrink-0 transition-transform ${isFormFilterOpen ? 'rotate-180' : ''}`} />
                                            )}
                                        </button>

                                        {isFormFilterOpen && (
                                            <div className="mt-2 bg-white border border-slate-200 rounded-2xl shadow-lg p-3 space-y-2 animate-in fade-in zoom-in-95 duration-150">
                                                {/* Search input */}
                                                <div className="relative">
                                                    <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                                                    <input
                                                        type="text"
                                                        autoFocus
                                                        placeholder="Search lead forms..."
                                                        value={formFilterSearch}
                                                        onChange={(e) => setFormFilterSearch(e.target.value)}
                                                        className="w-full pl-8 pr-7 py-2 bg-slate-50 hover:bg-slate-100/60 focus:bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-800 placeholder:text-slate-400 outline-none focus:border-purple-500 focus:ring-2 focus:ring-purple-500/20 transition-all"
                                                    />
                                                    {formFilterSearch && (
                                                        <button
                                                            type="button"
                                                            onClick={() => setFormFilterSearch('')}
                                                            className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5"
                                                        >
                                                            <X size={12} />
                                                        </button>
                                                    )}
                                                </div>

                                                {/* Options List */}
                                                <div className="max-h-52 overflow-y-auto space-y-1 custom-scrollbar pr-0.5">
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            setSelectedForm('')
                                                            setCurrentPage(1)
                                                            setIsFormFilterOpen(false)
                                                        }}
                                                        className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-extrabold flex items-center justify-between transition-all cursor-pointer ${
                                                            !selectedForm ? 'bg-purple-600 text-white shadow-xs' : 'text-slate-700 hover:bg-slate-100'
                                                        }`}
                                                    >
                                                        <span>All Lead Forms</span>
                                                        {!selectedForm && <CheckCircle2 size={13} />}
                                                    </button>

                                                    {uniqueForms
                                                        .filter(form => !formFilterSearch.trim() || form.toLowerCase().includes(formFilterSearch.toLowerCase().trim()))
                                                        .map((form, idx) => {
                                                            const isSelected = selectedForm === form
                                                            const isFormActive = activeFormSet.names.has(normalizeFilterLabel(form))
                                                            return (
                                                                <button
                                                                    key={idx}
                                                                    type="button"
                                                                    onClick={() => {
                                                                        setSelectedForm(form)
                                                                        setCurrentPage(1)
                                                                        setIsFormFilterOpen(false)
                                                                    }}
                                                                    title={form}
                                                                    className={`w-full text-left px-3 py-2.5 rounded-xl text-xs font-bold flex items-center justify-between gap-2.5 transition-all cursor-pointer ${
                                                                        isSelected ? 'bg-purple-600 text-white shadow-xs' : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                                                                    }`}
                                                                >
                                                                    <div className="flex items-center gap-2 flex-1 min-w-0">
                                                                        <span className="whitespace-normal break-words leading-relaxed text-left flex-1">{form}</span>
                                                                        {isFormActive && (
                                                                            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider shrink-0 shadow-2xs ${
                                                                                isSelected ? 'bg-white/20 text-white border border-white/30' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                                                            }`}>
                                                                                <span className={`w-1.5 h-1.5 rounded-full ${isSelected ? 'bg-white' : 'bg-emerald-500'} animate-pulse`}></span>
                                                                                <span>Active</span>
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                    {isSelected && <CheckCircle2 size={14} className="shrink-0 mt-0.5" />}
                                                                </button>
                                                            )
                                                        })}

                                                    {uniqueForms.filter(form => !formFilterSearch.trim() || form.toLowerCase().includes(formFilterSearch.toLowerCase().trim())).length === 0 && (
                                                        <div className="py-4 text-center text-xs font-semibold text-slate-400">
                                                            No matching lead forms found
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        )}
                                    </div>

                                    {/* CSV file / imported-audience filter.
                                        Only rendered when this account actually has CSV-imported
                                        leads — an empty dropdown on every other account is noise. */}
                                    {uniqueCsvAudiences.length > 0 && (
                                        <div className="relative flex-1">
                                            <label className="block text-[10px] font-black text-slate-500 uppercase mb-1.5">
                                                CSV File / Imported List
                                            </label>
                                            <SearchableSelect
                                                value={selectedCsvAudience}
                                                onChange={(next) => { setSelectedCsvAudience(next); setCurrentPage(1) }}
                                                allLabel={`All CSV files (${uniqueCsvAudiences.length})`}
                                                // "" is this filter's "no filter"; the component's default
                                                // reset value is 'ALL', which would be read as a literal file name.
                                                allValue=""
                                                searchPlaceholder="Search CSV files..."
                                                placeholder="All CSV files"
                                                emptyText="No CSV file found"
                                                options={uniqueCsvAudiences.map((aud) => ({
                                                    value: aud.name,
                                                    label: `${aud.name} (${aud.count})`,
                                                }))}
                                                buttonClassName={`bg-slate-50 hover:bg-slate-100/80 border ${
                                                    selectedCsvAudience ? 'border-blue-500 bg-blue-50/40 text-blue-900' : 'border-slate-200 text-slate-700'
                                                }`}
                                            />
                                        </div>
                                    )}
                                </div>
                            </div>

                            {/* Section 3: Ownership & Pipeline Stage */}
                            <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-xs space-y-4">
                                <h4 className="text-xs font-black uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                                    <Users size={14} className="text-indigo-600" /> Ownership & Pipeline Stage
                                </h4>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                    {/* Agent Filter (searchable - teams run to dozens of members) */}
                                    <div className="relative flex-1">
                                        <label className="block text-[10px] font-black text-slate-500 uppercase mb-1.5">Assigned Agent</label>
                                        <SearchableSelect
                                            value={selectedAgentFilter}
                                            onChange={(next) => { setSelectedAgentFilter(next); setCurrentPage(1) }}
                                            allLabel="All Team Members"
                                            searchPlaceholder="Search team members..."
                                            placeholder="All Team Members"
                                            emptyText="No team member found"
                                            options={[
                                                { value: 'UNASSIGNED', label: 'Unassigned Only' },
                                                ...team.map(m => ({
                                                    value: m.id as string,
                                                    label: (m.business_name || m.full_name || m.email || 'Team Member') as string,
                                                })),
                                            ]}
                                            buttonClassName={`bg-slate-50 hover:bg-slate-100/80 border ${
                                                selectedAgentFilter !== 'ALL' ? 'border-blue-500 bg-blue-50/40 text-blue-900' : 'border-slate-200 text-slate-700'
                                            }`}
                                        />
                                    </div>

                                    {/* Specific Pipeline Stage Filter */}
                                    <div className="relative flex-1">
                                        <div className="flex justify-between items-center mb-1.5">
                                            <label className="block text-[10px] font-black text-indigo-600 uppercase">
                                                {activeSection === 'ongoing' ? 'Filter Ongoing Stage' : activeSection === 'not_interested' ? 'Filter Not Interested Stage' : 'Specific Stage Filter'}
                                            </label>
                                            {isAdminLike && (
                                                <button
                                                    type="button"
                                                    onClick={() => router.push(`/dashboard/profile/stages${impersonateId ? `?impersonate=${impersonateId}` : ''}`)}
                                                    className="text-[9px] font-bold text-indigo-600 hover:text-indigo-800 hover:underline cursor-pointer"
                                                >
                                                    ⚙️ Edit Stages
                                                </button>
                                            )}
                                        </div>
                                        <SearchableSelect
                                            value={selectedSpecificStage}
                                            onChange={(next) => { setSelectedSpecificStage(next); setCurrentPage(1) }}
                                            allLabel={`All Stages in ${activeSection === 'ongoing' ? 'Ongoing' : activeSection === 'not_interested' ? 'Not Interested' : activeSection === 'fresh' ? 'Fresh' : 'View'}`}
                                            searchPlaceholder="Search stages..."
                                            placeholder="All Stages"
                                            emptyText="No stage found"
                                            options={availableStagesForSection.map(s => ({ value: s.name, label: s.name }))}
                                            buttonClassName={`bg-indigo-50/60 hover:bg-indigo-100/60 border ${
                                                selectedSpecificStage !== 'ALL' ? 'border-indigo-500 bg-indigo-50 text-indigo-900' : 'border-indigo-200/80 text-indigo-950'
                                            }`}
                                        />
                                    </div>
                                </div>
                            </div>

                            {/* Section 4: Follow-Up & Call Status */}
                            <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-xs space-y-4">
                                <h4 className="text-xs font-black uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                                    <Clock size={14} className="text-purple-600" /> Actions & Call Status
                                </h4>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                                    {/* Next Action Timing Filter */}
                                    <div className="relative flex-1">
                                        <label className="block text-[10px] font-black text-purple-600 uppercase mb-1.5">Next Action Schedule</label>
                                        <select value={selectedNextActionFilter} onChange={(e) => setSelectedNextActionFilter(e.target.value as any)} className="w-full appearance-none bg-purple-50/60 hover:bg-purple-100/60 border border-purple-200/80 text-purple-950 text-xs font-bold rounded-xl py-3 pl-3 pr-8 outline-none focus:ring-4 focus:ring-purple-500/20 transition-all cursor-pointer truncate">
                                            <option value="ALL">All Next Actions</option>
                                            <option value="TODAY">📅 Due Today</option>
                                            <option value="OVERDUE">⚠️ Overdue Actions</option>
                                            <option value="UPCOMING">⚡ Upcoming / Future</option>
                                            <option value="HAS_ACTION">🔔 Any Scheduled Action</option>
                                            <option value="NO_ACTION">❌ No Action Scheduled</option>
                                        </select>
                                        <ChevronDown size={14} className="absolute right-3 bottom-3 text-purple-400 pointer-events-none" />
                                    </div>

                                    {/* Next Action Type Filter */}
                                    <div className="relative flex-1">
                                        <label className="block text-[10px] font-black text-purple-600 uppercase mb-1.5">Action Type</label>
                                        <select value={selectedNextActionType} onChange={(e) => setSelectedNextActionType(e.target.value)} className="w-full appearance-none bg-purple-50/60 hover:bg-purple-100/60 border border-purple-200/80 text-purple-950 text-xs font-bold rounded-xl py-3 pl-3 pr-8 outline-none focus:ring-4 focus:ring-purple-500/20 transition-all cursor-pointer truncate">
                                            <option value="ALL">All Action Types</option>
                                            <option value="Call">📞 Call</option>
                                            <option value="Visit">🏠 Visit</option>
                                            <option value="Revisit">🔄 Revisit</option>
                                            <option value="Closing Meeting">💼 Closing Meeting</option>
                                            <option value="Home Meeting">🏡 Home Meeting</option>
                                            <option value="WhatsApp">💬 WhatsApp</option>
                                            <option value="Email">✉️ Email</option>
                                        </select>
                                        <ChevronDown size={14} className="absolute right-3 bottom-3 text-purple-400 pointer-events-none" />
                                    </div>

                                    {/* DNP Filter Dropdown */}
                                    <div className="relative flex-1">
                                        <label className="block text-[10px] font-black text-rose-500 uppercase mb-1.5">DNP Status</label>
                                        <select value={selectedDnpFilter} onChange={(e) => setSelectedDnpFilter(e.target.value as any)} className="w-full appearance-none bg-rose-50/60 hover:bg-rose-100/60 border border-rose-200/80 text-rose-950 text-xs font-bold rounded-xl py-3 pl-3 pr-8 outline-none focus:ring-4 focus:ring-rose-500/20 transition-all cursor-pointer truncate">
                                            <option value="ALL">All Leads (No DNP Filter)</option>
                                            <option value="DNP_ONLY">🔥 DNP Only</option>
                                            <option value="DNP_1">DNP 1</option>
                                            <option value="DNP_2">DNP 2</option>
                                            <option value="DNP_3PLUS">DNP 3+ (Retry Queue)</option>
                                            <option value="NO_DNP">No DNP</option>
                                        </select>
                                        <ChevronDown size={14} className="absolute right-3 bottom-3 text-rose-400 pointer-events-none" />
                                    </div>
                                </div>
                            </div>

                        </div>

                        {/* Modal Footer */}
                        <div className="p-4 sm:p-5 bg-white border-t border-slate-100 flex items-center justify-between gap-3 flex-shrink-0">
                            <button
                                type="button"
                                onClick={() => {
                                    setSelectedCampaigns([]);
                                    setSelectedForm('');
                                    setSelectedAgentFilter('ALL');
                                    setSelectedDateRange('ALL');
                                    setCrmCustomDate('');
                                    setCrmStartDate('');
                                    setCrmEndDate('');
                                    setSelectedDnpFilter('ALL');
                                    setSelectedNextActionFilter('ALL');
                                    setSelectedNextActionType('ALL');
                                    setSelectedSpecificStage('ALL');
                                    setCurrentPage(1);
                                }}
                                className="text-xs font-bold text-rose-600 hover:text-rose-800 hover:bg-rose-50 px-3.5 py-2 rounded-xl transition-all cursor-pointer"
                            >
                                Reset All Filters
                            </button>

                            <div className="flex items-center gap-3">
                                <span className="text-xs font-bold text-slate-500 hidden sm:inline">
                                    Showing <strong className="text-slate-900 font-black">{filteredLeads.length}</strong> matching leads
                                </span>
                                <button
                                    type="button"
                                    onClick={() => setShowFilters(false)}
                                    className="bg-slate-900 hover:bg-slate-800 text-white text-xs font-black px-6 py-2.5 rounded-xl shadow-xs transition-all cursor-pointer"
                                >
                                    Apply & View Results
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* 5 PRIMARY SECTION TABS */}
            <div className="flex items-center gap-1 sm:gap-2 overflow-x-auto pb-1 scrollbar-hide pt-1 border-b border-slate-100">
                {[
                    { id: 'all', label: 'All Leads', count: sectionCounts.all, activeBorder: 'border-slate-900', activeText: 'text-slate-900', badgeActive: 'bg-slate-900 text-white' },
                    { id: 'fresh', label: 'Fresh Leads', count: sectionCounts.fresh, activeBorder: 'border-blue-600', activeText: 'text-blue-600', badgeActive: 'bg-blue-600 text-white' },
                    { id: 'ongoing', label: 'Ongoing', count: sectionCounts.ongoing, activeBorder: 'border-indigo-600', activeText: 'text-indigo-600', badgeActive: 'bg-indigo-600 text-white' },
                    { id: 'not_interested', label: 'Not Interested', count: sectionCounts.not_interested, activeBorder: 'border-amber-600', activeText: 'text-amber-700', badgeActive: 'bg-amber-600 text-white' },
                    { id: 'dialer', label: '📞 VoIP Dialer', count: null, activeBorder: 'border-emerald-600', activeText: 'text-emerald-600', badgeActive: 'bg-emerald-600 text-white' }
                ].map(sec => {
                    const isActive = activeSection === sec.id
                    return (
                        <button 
                            key={sec.id} 
                            type="button"
                            onClick={() => {
                                setActiveSection(sec.id as any)
                                setSelectedSpecificStage('ALL')
                                setCurrentPage(1)
                            }} 
                            className={`px-4 sm:px-6 py-3 border-b-2 text-xs sm:text-sm transition-all whitespace-nowrap flex items-center gap-2 cursor-pointer ${
                                isActive 
                                    ? `${sec.activeBorder} ${sec.activeText} font-black bg-slate-50/70` 
                                    : 'border-transparent text-slate-500 hover:text-slate-900 hover:border-slate-300 font-bold'
                            }`}
                        >
                            <span>{sec.label}</span>
                            {sec.count !== null && (
                                <span className={`px-2 py-0.5 rounded-full text-xs font-black transition-colors ${isActive ? sec.badgeActive : 'bg-slate-100 text-slate-600'}`}>
                                    {sec.count}
                                </span>
                            )}
                        </button>
                    )
                })}
            </div>
        </div>

        {/* LEADS GRID OR DIALER */}
        {activeSection === 'dialer' ? (
            <CrmDialerTab
                onInitiateCall={(phone, name, id) => handleOpenVoipCallingModal(phone, name, id)}
                impersonateId={impersonateId}
            />
        ) : loading ? (
            <div className="flex flex-col items-center justify-center py-20 text-slate-400 gap-4">
                <Loader2 size={32} className="animate-spin text-slate-300" />
                <p className="text-sm font-medium animate-pulse">Loading Pipeline...</p>
            </div>
        ) : filteredLeads.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-24 text-slate-400 bg-white rounded-[2.5rem] border border-slate-200/60 border-dashed px-6 text-center">
                <Users size={48} className="text-slate-200 mb-4" />
                <p className="text-base font-bold text-slate-600">
                    {leads.length > 0 ? "No leads match current filters." : "No leads found."}
                </p>
                <p className="text-sm mt-1 max-w-md text-slate-400">
                    {leads.length > 0
                        ? `This workspace has ${leads.length} leads loaded, but active filters (campaign, agent, date range, or pipeline stage) are hiding them.`
                        : "Adjust filters or wait for new leads to sync."}
                </p>
                {(leads.length > 0 || selectedCampaigns.length > 0 || selectedForm || selectedAgentFilter !== 'ALL' || selectedDateRange !== 'ALL' || crmCustomDate || (crmStartDate && crmEndDate) || selectedSpecificStage !== 'ALL') && (
                    <button
                        onClick={() => {
                            setSelectedCampaigns([])
                            setSelectedForm('')
                            setSelectedAgentFilter('ALL')
                            setSelectedDateRange('ALL')
                            setCrmCustomDate('')
                            setCrmStartDate('')
                            setCrmEndDate('')
                            setSelectedDnpFilter('ALL')
                            setSelectedNextActionFilter('ALL')
                            setSelectedNextActionType('ALL')
                            setSelectedSpecificStage('ALL')
                            setSearchQuery('')
                        }}
                        className="mt-4 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-sm transition-all cursor-pointer"
                    >
                        Clear All Filters
                    </button>
                )}
            </div>
        ) : (
            <>
            {/* SELECT ALL & SELECTION ACTIONS INFO BAR (Admin only) */}
            {isAdminLike && role !== 'agent' && (
            <div className="flex justify-between items-center bg-white border border-slate-200/60 py-3 px-5 rounded-2xl mb-6 shadow-sm">
                <div className="flex items-center gap-3">
                    <input 
                        type="checkbox"
                        checked={currentLeads.length > 0 && currentLeads.every(l => selectedLeadIds.includes(l.id))}
                        onChange={(e) => {
                            const currentIds = currentLeads.map(l => l.id);
                            const allSelected = currentIds.every(id => selectedLeadIds.includes(id));
                            if (allSelected) {
                                setSelectedLeadIds(prev => prev.filter(id => !currentIds.includes(id)));
                            } else {
                                setSelectedLeadIds(prev => Array.from(new Set([...prev, ...currentIds])));
                            }
                        }}
                        className="rounded text-blue-600 focus:ring-blue-500/20 w-4 h-4 cursor-pointer"
                    />
                    <span className="text-xs font-bold text-slate-700">Select All {currentLeads.length} leads on this page</span>
                </div>
                {selectedLeadIds.length > 0 && (
                    <div className="flex items-center gap-2 bg-blue-50/80 px-3 py-1 rounded-xl border border-blue-200">
                        <span className="text-xs font-bold text-slate-700">You have selected <strong className="text-blue-600 font-black">{selectedLeadIds.length}</strong> record(s)</span>
                        <button 
                            type="button"
                            onClick={() => setIsBulkActionsModalOpen(true)}
                            className="px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-black text-xs transition-all shadow-xs"
                        >
                            Action
                        </button>
                        <span className="text-slate-300 font-bold">|</span>
                        <button 
                            type="button"
                            onClick={() => setSelectedLeadIds([])}
                            className="text-xs font-extrabold text-rose-600 hover:underline"
                        >
                            Reset
                        </button>
                    </div>
                )}
            </div>
            )}

            {renderPagination('top')}

            {/*
              Progress, not a chore.

              This was an amber panel with a "Load the other 13,415 of 16,415 leads" button — the owner
              had to press it to see the rest of his own book. The remaining pages now load on their own
              (batches of four, merged by page index), so this line simply says how far it has got and
              disappears when it is done. No tap, no "filters only see what is here".
            */}
            {loadProgressLabel(loadedLeadCount, totalLeadsCount) && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200/70 bg-white px-4 py-2">
                <p className="text-[11px] font-bold text-slate-600">
                  {loadProgressLabel(loadedLeadCount, totalLeadsCount)}
                </p>
                <div className="h-1.5 w-32 overflow-hidden rounded-full bg-slate-100">
                  <div
                    className="h-full rounded-full bg-slate-900 transition-all"
                    style={{
                      width: `${Math.min(100, Math.round((loadedLeadCount / Math.max(1, totalLeadsCount)) * 100))}%`,
                    }}
                  />
                </div>
              </div>
            )}

            <CRMErrorBoundary fallbackTitle="Lead View Interruption Prevented">
            {viewMode === 'table' ? (
                <div className="bg-white rounded-[2rem] border border-slate-200/60 shadow-sm overflow-hidden mb-6">
                    <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse">
                            <thead>
                                <tr className="bg-slate-50/80 border-b border-slate-200/60 text-[10px] font-black text-slate-400 uppercase tracking-wider">
                                    {isAdminLike && role !== 'agent' && (
                                    <th className="p-4 w-10 text-center">
                                        <input 
                                            type="checkbox"
                                            checked={currentLeads.length > 0 && currentLeads.every(l => selectedLeadIds.includes(l.id))}
                                            onChange={(e) => {
                                                const currentIds = currentLeads.map(l => l.id);
                                                const allSelected = currentIds.every(id => selectedLeadIds.includes(id));
                                                if (allSelected) {
                                                    setSelectedLeadIds(prev => prev.filter(id => !currentIds.includes(id)));
                                                } else {
                                                    setSelectedLeadIds(prev => Array.from(new Set([...prev, ...currentIds])));
                                                }
                                            }}
                                            className="rounded text-blue-600 focus:ring-blue-500/20 w-4 h-4 cursor-pointer"
                                        />
                                    </th>
                                    )}
                                    <th className="p-4">Lead Name & Phone</th>
                                    <th className="p-4">Stage</th>
                                    <th className="p-4">Last Remark</th>
                                    <th className="p-4">Assigned Agent</th>
                                    <th className="p-4">DNP Status</th>
                                    <th className="p-4">Campaign / Source</th>
                                    <th className="p-4">Date</th>
                                    <th className="p-4 text-right">Quick Actions</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                                {currentLeads.map(lead => {
                                    const displayPhone = lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || '';
                                    const dnpCount = lead.dnp_count || lead.custom_fields?.dnp_count || 0;
                                    return (
                                        <tr key={lead.id} onClick={() => handleLeadClick(lead)} className="hover:bg-slate-50/70 transition-colors cursor-pointer group">
                                            {isAdminLike && role !== 'agent' && (
                                            <td className="p-4 text-center" onClick={e => e.stopPropagation()}>
                                                <input 
                                                    type="checkbox"
                                                    checked={selectedLeadIds.includes(lead.id)}
                                                    onClick={(e) => e.stopPropagation()}
                                                    onChange={(e) => {
                                                        e.stopPropagation();
                                                        if (selectedLeadIds.includes(lead.id)) {
                                                            setSelectedLeadIds(prev => prev.filter(id => id !== lead.id))
                                                        } else {
                                                            setSelectedLeadIds(prev => [...prev, lead.id])
                                                        }
                                                    }}
                                                    className="rounded text-blue-600 focus:ring-blue-500/20 w-4 h-4 cursor-pointer"
                                                />
                                            </td>
                                            )}
                                            <td className="p-4 max-w-[280px]">
                                                <div className="flex flex-col min-w-[160px] max-w-[280px]">
                                                    <div className="flex items-center gap-1.5 flex-wrap">
                                                        <span className="font-extrabold text-slate-900 text-sm group-hover:text-blue-600 transition-colors truncate max-w-[200px] block" title={lead.name || 'Unknown Lead'}>{lead.name || 'Unknown Lead'}</span>
                                                        <LeadScoreBadge lead={lead} size="sm" showDetails />
                                                        {isLeadLastStatusDnp(lead) && (
                                                            <span 
                                                                className="px-2 py-0.5 text-[9px] font-black rounded-md bg-rose-100 text-rose-800 border border-rose-300 shrink-0 inline-flex items-center gap-1 shadow-2xs"
                                                                title="Last call attempt was DNP (Did Not Pick)"
                                                            >
                                                                <PhoneOff size={10} /> DNP
                                                            </span>
                                                        )}
                                                        {hasLeadVisited(lead) && (
                                                            <span 
                                                                className="px-2 py-0.5 text-[10px] font-black rounded-md bg-emerald-100 text-emerald-800 border border-emerald-300 shrink-0 inline-flex items-center gap-1 shadow-xs"
                                                                title="Prospect has visited / visit done"
                                                            >
                                                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                                                Visited
                                                            </span>
                                                        )}
                                                        {getLeadFollowupCount(lead) > 0 && (
                                                            <span 
                                                                className="px-1.5 py-0.5 text-[10px] font-bold rounded-md bg-indigo-50 text-indigo-700 border border-indigo-200 shrink-0 inline-flex items-center gap-1 shadow-xs"
                                                                title={`${getLeadFollowupCount(lead)} followups recorded`}
                                                            >
                                                                💬 {getLeadFollowupCount(lead)} {getLeadFollowupCount(lead) === 1 ? 'followup' : 'followups'}
                                                            </span>
                                                        )}
                                                        {getLeadReopenCount(lead) > 0 && (
                                                            <span 
                                                                onClick={(e) => { e.stopPropagation(); setHistoryLead(lead); }}
                                                                className="px-1.5 py-0.5 text-[10px] font-bold rounded-md bg-purple-100 text-purple-800 border border-purple-300 shrink-0 inline-flex items-center gap-1 cursor-pointer hover:bg-purple-200 shadow-xs"
                                                                title={`Lead reopened ${getLeadReopenCount(lead)} time(s) - click to view history`}
                                                            >
                                                                🔄 Reopened{getLeadReopenCount(lead) > 1 ? ` (${getLeadReopenCount(lead)}x)` : ''}
                                                            </span>
                                                        )}
                                                    </div>
                                                    <span className="text-xs font-semibold text-slate-500 truncate max-w-[220px] block" title={displayPhone}>{displayPhone || '--'}</span>
                                                </div>
                                            </td>
                                            <td className="p-4" onClick={e => e.stopPropagation()}>
                                                <select
                                                    value={lead.pipeline_stage || 'New Lead'}
                                                    onChange={(e) => updateStage(lead.id, e.target.value, e)}
                                                    className="appearance-none bg-blue-50 text-blue-700 text-xs font-bold rounded-xl py-1.5 px-2.5 border border-blue-200/80 outline-none cursor-pointer hover:bg-blue-100 transition-all"
                                                >
                                                    {customStages.map(s => <option key={s.id} value={s.name}>{s.name}</option>)}
                                                </select>
                                                {(() => {
                                                    const cf = parseCustomFields(lead.custom_fields);
                                                    const rawNextDate = lead.next_followup || cf.next_action_date;
                                                    if (!rawNextDate) return null;
                                                    const parsedDate = new Date(rawNextDate);
                                                    if (isNaN(parsedDate.getTime())) return null;
                                                    const nextActionRemark = getLeadNextActionRemark(lead);
                                                    return (
                                                        <div className="mt-1.5 flex flex-col gap-1">
                                                            <span className="text-[10px] font-bold text-indigo-700 bg-indigo-50 border border-indigo-200/80 px-1.5 py-0.5 rounded flex items-center gap-1 w-fit whitespace-nowrap">
                                                                ⏰ {cf.next_action_type || 'Followup'}: {parsedDate.toLocaleDateString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})}
                                                            </span>
                                                            {nextActionRemark && (
                                                                <div className="bg-indigo-50/90 border border-indigo-200/90 px-2 py-0.5 rounded-lg text-[10px] text-indigo-950 font-semibold leading-tight max-w-[190px] shadow-2xs" title={nextActionRemark}>
                                                                    <div className="flex items-center gap-1 text-[9px] font-black uppercase text-indigo-700 tracking-wider">
                                                                        <span>💬 Remark</span>
                                                                    </div>
                                                                    <span className="italic line-clamp-2">{nextActionRemark}</span>
                                                                </div>
                                                            )}
                                                        </div>
                                                    );
                                                })()}
                                            </td>
                                            <td className="p-4 max-w-[240px]" onClick={e => e.stopPropagation()}>
                                                 {(() => {
                                                     const remark = getLeadLastRemark(lead, role);
                                                     if (!remark) return <span className="text-xs text-slate-400 font-medium italic">No remark</span>;
                                                     return (
                                                         <div className="flex items-center gap-1.5">
                                                             <span className="text-[11px] font-semibold text-slate-700 truncate max-w-[160px] leading-tight" title={remark}>
                                                                 📝 {remark}
                                                             </span>
                                                             <button
                                                                 type="button"
                                                                 onClick={(e) => {
                                                                     e.stopPropagation();
                                                                     setFullRemarkModal({ 
                                                                         leadName: lead.name || 'Lead', 
                                                                         remark,
                                                                         attemptDate: getLeadLastAttemptDate(lead)
                                                                     });
                                                                 }}
                                                                 className="px-2 py-0.5 bg-blue-50 hover:bg-blue-600 text-blue-600 hover:text-white rounded-lg text-[10px] font-extrabold transition-all border border-blue-200 shrink-0 cursor-pointer flex items-center gap-1 shadow-2xs"
                                                                 title="Tap to see full last remark"
                                                             >
                                                                 <Eye size={11} />
                                                                 <span>View</span>
                                                             </button>
                                                         </div>
                                                     );
                                                 })()}
                                             </td>
                                            <td className="p-4" onClick={e => e.stopPropagation()}>
                                                {isAdminLike ? (
                                                    <select value={lead.assigned_to || ''} onChange={(e) => assignLead(lead.id, e.target.value, e)} className="appearance-none bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-bold rounded-lg py-1.5 px-2.5 outline-none transition-all cursor-pointer border border-slate-200/60 max-w-[140px] truncate">
                                                        <option value="">Unassigned</option>
                                                        {team.map(member => <option key={member.id} value={member.id}>{member.business_name || 'Agent'}</option>)}
                                                    </select>
                                                ) : (
                                                    <span className="text-xs font-bold text-slate-700">{team.find(t => t.id === lead.assigned_to)?.business_name || 'Unassigned'}</span>
                                                )}
                                            </td>
                                            <td className="p-4">
                                                {dnpCount > 0 ? (
                                                    <span className="px-2.5 py-1 text-[10px] font-black rounded-lg bg-rose-500/10 text-rose-600 border border-rose-500/20 inline-flex items-center gap-1">
                                                        <PhoneOff size={11} /> DNP x{dnpCount}
                                                    </span>
                                                ) : (
                                                    <span className="text-xs text-slate-400 font-medium">No DNP</span>
                                                )}
                                            </td>
                                            <td className="p-4" onClick={e => e.stopPropagation()}>
                                                <div className="flex flex-col max-w-[160px]">
                                                    <span className="text-xs font-bold text-slate-700 truncate">{lead.source || 'Direct'}</span>
                                                    {(() => {
                                                        const campName = getLeadCampaignName(lead) || lead.ad_name;
                                                        if (!campName) return <span className="text-[10px] font-semibold text-slate-400">--</span>;
                                                        return (
                                                            <button
                                                                type="button"
                                                                onClick={() => setAdPreviewLead(lead)}
                                                                className="text-[10px] font-semibold text-slate-500 hover:text-indigo-600 hover:underline truncate text-left cursor-pointer transition-colors"
                                                                title={`${campName} (Tap to view ad creative)`}
                                                            >
                                                                {campName}
                                                            </button>
                                                        );
                                                    })()}
                                                </div>
                                            </td>
                                            <td className="p-4 whitespace-nowrap">
                                                <span className="text-xs text-slate-500 font-bold block">
                                                    {(() => {
                                                        const d = new Date(lead.facebook_created_at || lead.created_at);
                                                        return !isNaN(d.getTime()) ? d.toLocaleDateString([], {day: '2-digit', month: 'short', year: 'numeric'}) : '';
                                                    })()}
                                                </span>
                                            </td>
                                            <td className="p-4 text-right" onClick={e => e.stopPropagation()}>
                                                <div className="flex items-center justify-end gap-1.5 shrink-0">
                                                    <button 
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setHistoryLead(lead);
                                                        }}
                                                        className="px-2.5 py-1.5 bg-purple-50 text-purple-700 hover:bg-purple-600 hover:text-white rounded-xl text-xs font-bold transition-all border border-purple-200 flex items-center gap-1 shrink-0"
                                                        title="View Lead History Timeline"
                                                    >
                                                        <History size={13} /> History
                                                    </button>
                                                    <button 
                                                        type="button"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setUpdateFollowupLead(lead);
                                                        }}
                                                        className="px-2.5 py-1.5 bg-blue-50 text-blue-600 hover:bg-blue-600 hover:text-white rounded-xl text-xs font-bold transition-all border border-blue-200 flex items-center gap-1 shrink-0"
                                                        title="Update Followup & Log Outcome"
                                                    >
                                                        <PhoneCall size={13} /> Followup
                                                    </button>
                                                    {displayPhone && (
                                                        <button 
                                                            type="button"
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                handleOpenVoipCallingModal(lead);
                                                            }}
                                                            className="px-2.5 py-1.5 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white rounded-xl text-xs font-bold transition-all shadow-xs flex items-center gap-1.5 shrink-0 cursor-pointer active:scale-95"
                                                            title="In-App VoIP Call via Vobiz (Recorded & Transcribed)"
                                                        >
                                                            <Phone size={12} className="fill-current text-white" />
                                                            <span>VoIP</span>
                                                        </button>
                                                    )}
                                                    {displayPhone && (
                                                        <>
                                                            <button 
                                                                type="button"
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    openPhoneDialer(displayPhone);
                                                                    setUpdateFollowupLead(lead);
                                                                }} 
                                                                className="p-2 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-600 hover:text-white rounded-xl transition-all border border-emerald-500/20"
                                                                title="Call Lead & Log Outcome"
                                                            >
                                                                <Phone size={14} />
                                                            </button>
                                                            <button 
                                                                type="button"
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    const rawPhone = displayPhone || lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || '';
                                                                    let cleanPhone = rawPhone.replace(/\D/g, '');
                                                                    if (cleanPhone) {
                                                                        if (cleanPhone.length === 10) cleanPhone = '91' + cleanPhone;
                                                                        window.open(`https://wa.me/${cleanPhone}`, '_blank');
                                                                    }
                                                                }}
                                                                className="p-2 bg-emerald-50 text-emerald-600 hover:bg-[#25D366] hover:text-white rounded-xl transition-all border border-emerald-200 cursor-pointer shadow-xs"
                                                                title="Open WhatsApp Direct Chat"
                                                            >
                                                                <MessageCircle size={14} />
                                                            </button>
                                                        </>
                                                    )}
                                                    <button 
                                                        onClick={(e) => handleDeleteLead(lead.id, e)} 
                                                        className="p-2 bg-slate-50 text-slate-400 hover:bg-red-500 hover:text-white rounded-xl transition-colors border border-slate-200/60"
                                                        title="Delete Lead"
                                                    >
                                                        <Trash2 size={14} />
                                                    </button>
                                                </div>
                                            </td>
                                        </tr>
                                    )
                                })}
                            </tbody>
                        </table>
                    </div>
                </div>
            ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
                    {currentLeads.map(lead => {
                        const displayPhone = lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || '';
                        const dnpCount = lead.dnp_count || lead.custom_fields?.dnp_count || 0;
                        return (
                        <div key={lead.id} onClick={() => handleLeadClick(lead)} className="bg-white p-5 rounded-[2rem] shadow-sm border border-slate-200/60 cursor-pointer hover:border-blue-300 hover:shadow-md active:scale-[0.98] transition-all duration-300 flex flex-col h-full group">
                            
                            {/* ROW 1: Lead Name, Checkbox, Phone & Reopened Badge */}
                            <div className="flex items-start gap-2.5 mb-2 pb-2 border-b border-slate-100">
                                {isAdminLike && role !== 'agent' && (
                                <div onClick={(e) => e.stopPropagation()} className="shrink-0 p-0.5">
                                    <input 
                                        type="checkbox"
                                        checked={selectedLeadIds.includes(lead.id)}
                                        onClick={(e) => e.stopPropagation()}
                                        onChange={(e) => {
                                            e.stopPropagation();
                                            if (selectedLeadIds.includes(lead.id)) {
                                                setSelectedLeadIds(prev => prev.filter(id => id !== lead.id))
                                            } else {
                                                setSelectedLeadIds(prev => [...prev, lead.id])
                                            }
                                        }}
                                        className="mt-1 rounded text-blue-600 focus:ring-blue-500/20 w-4 h-4 cursor-pointer shrink-0"
                                    />
                                </div>
                                )}
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                        <h3 className="font-extrabold text-slate-900 text-base sm:text-lg leading-snug group-hover:text-blue-600 break-words" title={lead.name || 'Unknown Lead'}>
                                            {lead.name || 'Unknown Lead'}
                                        </h3>
                                        <LeadScoreBadge lead={lead} size="sm" showDetails />
                                        {hasLeadVisited(lead) && (
                                            <span 
                                                className="px-2 py-0.5 text-[10px] font-black rounded-md bg-emerald-100 text-emerald-800 border border-emerald-300 shrink-0 inline-flex items-center gap-1 shadow-xs"
                                                title="Prospect has visited / visit done"
                                            >
                                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                                Visited
                                            </span>
                                        )}
                                        {getLeadFollowupCount(lead) > 0 && (
                                            <span 
                                                className="px-1.5 py-0.5 text-[10px] font-bold rounded-md bg-indigo-50 text-indigo-700 border border-indigo-200 shrink-0 inline-flex items-center gap-1 shadow-xs"
                                                title={`${getLeadFollowupCount(lead)} followups recorded`}
                                            >
                                                💬 {getLeadFollowupCount(lead)} {getLeadFollowupCount(lead) === 1 ? 'followup' : 'followups'}
                                            </span>
                                        )}
                                        {getLeadReopenCount(lead) > 0 && (
                                            <span 
                                                onClick={(e) => { e.stopPropagation(); setHistoryLead(lead); }}
                                                className="px-1.5 py-0.5 text-[10px] font-bold rounded-md bg-purple-100 text-purple-800 border border-purple-300 shrink-0 inline-flex items-center gap-1 cursor-pointer hover:bg-purple-200 transition-all shadow-xs" 
                                                title={`Lead reopened ${getLeadReopenCount(lead)} time(s) - click to view history`}
                                            >
                                                🔄 Reopened{getLeadReopenCount(lead) > 1 ? ` (${getLeadReopenCount(lead)}x)` : ''}
                                            </span>
                                        )}
                                    </div>
                                    <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                                        <span className="text-[11px] font-bold text-slate-500">{displayPhone || 'No phone number'}</span>
                                        {isLeadLastStatusDnp(lead) ? (
                                            <span className="px-2 py-0.5 text-[9px] font-black rounded-md bg-rose-100 text-rose-800 border border-rose-300 shrink-0 flex items-center gap-1 shadow-2xs" title="Last call attempt was DNP (Did Not Pick)">
                                                <PhoneOff size={10} /> Last Call: DNP {dnpCount > 1 ? `(${dnpCount}x)` : ''}
                                            </span>
                                        ) : dnpCount > 0 ? (
                                            <span className="px-1.5 py-0.5 text-[9px] font-black rounded bg-rose-50 text-rose-600 border border-rose-200 shrink-0 flex items-center gap-1">
                                                <PhoneOff size={10} /> DNP x{dnpCount}
                                            </span>
                                        ) : null}
                                    </div>
                                </div>
                            </div>

                            {/* ROW 2: Dedicated Quick Action Button Row */}
                            <div className="flex items-center justify-between gap-1.5 mb-3 pt-0.5 flex-wrap" onClick={e => e.stopPropagation()}>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                    <button
                                        type="button"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setHistoryLead(lead);
                                        }}
                                        className="px-2.5 py-1.5 bg-purple-50 text-purple-700 hover:bg-purple-600 hover:text-white rounded-xl text-xs font-bold transition-all border border-purple-200 flex items-center gap-1 shadow-xs"
                                        title="View Lead History Timeline"
                                    >
                                        <History size={13} /> History
                                    </button>
                                    <button
                                        type="button"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setUpdateFollowupLead(lead);
                                        }}
                                        className="px-2.5 py-1.5 bg-blue-50 hover:bg-blue-600 text-blue-600 hover:text-white rounded-xl text-xs font-bold transition-all border border-blue-200 flex items-center gap-1 shadow-xs"
                                        title="Update Followup & Log Outcome"
                                    >
                                        <PhoneCall size={13} /> Followup
                                    </button>
                                </div>
                                {displayPhone && (
                                    <div className="flex items-center gap-1.5">
                                        <button 
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                const vcfName = lead.name || 'Lead';
                                                const vcfPhone = displayPhone || '';
                                                const vcard = `BEGIN:VCARD\nVERSION:3.0\nFN:${vcfName}\nTEL;TYPE=CELL:${vcfPhone}\nEMAIL:${lead.email || ''}\nEND:VCARD`;
                                                const blob = new Blob([vcard], { type: 'text/vcard' });
                                                const url = window.URL.createObjectURL(blob);
                                                const link = document.createElement('a');
                                                link.href = url;
                                                link.setAttribute('download', `${vcfName.replace(/\s+/g, '_')}.vcf`);
                                                document.body.appendChild(link);
                                                link.click();
                                                document.body.removeChild(link);
                                                window.URL.revokeObjectURL(url);
                                            }} 
                                            className="p-2 bg-slate-50 text-slate-600 hover:bg-blue-500 hover:text-white rounded-xl transition-colors border border-slate-200/60 shadow-xs"
                                            title="Save to Contacts"
                                        >
                                            <UserPlus size={14} />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                const rawPhone = displayPhone || lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || '';
                                                let cleanPhone = rawPhone.replace(/\D/g, '');
                                                if (cleanPhone) {
                                                    if (cleanPhone.length === 10) cleanPhone = '91' + cleanPhone;
                                                    window.open(`https://wa.me/${cleanPhone}`, '_blank');
                                                }
                                            }}
                                            className="p-2 bg-emerald-50 text-emerald-600 hover:bg-[#25D366] hover:text-white rounded-xl transition-all border border-emerald-200 shadow-xs cursor-pointer"
                                            title="Open WhatsApp Direct Chat"
                                        >
                                            <MessageCircle size={14} />
                                        </button>
                                        {displayPhone && (
                                            <button
                                                type="button"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    handleOpenVoipCallingModal(lead);
                                                }}
                                                className="p-2 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white rounded-xl transition-all shadow-xs flex items-center justify-center cursor-pointer active:scale-95"
                                                title="In-App VoIP Call via Vobiz (Recorded & Transcribed)"
                                            >
                                                <div className="flex items-center gap-1 px-1">
                                                    <Phone size={11} className="fill-current text-white" />
                                                    <span className="text-[11px] font-black tracking-tight">VoIP</span>
                                                </div>
                                            </button>
                                        )}
                                         <button 
                                             type="button"
                                             onClick={e => { 
                                                 e.stopPropagation();
                                                 openPhoneDialer(displayPhone);
                                                 const nowIso = new Date().toISOString();
                                                 let cf = lead.custom_fields || {};
                                                 if (typeof cf === 'string') { try { cf = JSON.parse(cf) } catch (err) {} }
                                                 cf.last_followup_at = nowIso;
                                                 cf.last_call_initiated_at = nowIso;
                                                 const updated = { ...lead, custom_fields: cf };
                                                 setLeads(prev => prev.map(item => item.id === lead.id ? updated : item));

                                                 fetch('/api/crm/followup', {
                                                     method: 'POST',
                                                     headers: { 'Content-Type': 'application/json' },
                                                     body: JSON.stringify({ action: 'log_call', leadId: lead.id })
                                                 }).catch(() => {});

                                                 setUpdateFollowupLead(lead);
                                             }} 
                                             className="p-2.5 bg-emerald-600 text-white hover:bg-emerald-700 rounded-xl transition-colors shadow-xs flex items-center justify-center cursor-pointer"
                                             title="Call Lead & Log Outcome"
                                         >
                                             <Phone size={18} />
                                         </button>
                                        {userRole !== 'agent' && (
                                            <button 
                                                onClick={(e) => handleDeleteLead(lead.id, e)} 
                                                className="p-2 bg-slate-50 text-slate-400 hover:bg-red-500 hover:text-white rounded-xl transition-colors border border-slate-200/60 shadow-xs"
                                                title="Delete Lead"
                                            >
                                                <Trash2 size={14} />
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* Campaign Badge - Interactive, Tap to View Ad */}
                            {(() => {
                                const campName = getLeadCampaignName(lead) || lead.ad_name || lead.campaign_name;
                                if (!campName) return null;
                                return (
                                    <div className="mb-2 flex items-center">
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                setAdPreviewLead(lead);
                                            }}
                                            className="text-[10px] font-bold text-slate-700 bg-slate-100 hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-300 border border-slate-200 px-2 py-0.5 rounded-md truncate max-w-full inline-flex items-center gap-1.5 cursor-pointer transition-all active:scale-95 shadow-2xs group"
                                            title={`Campaign: ${campName} (Tap to view Ad creative & copy)`}
                                        >
                                            <span className="shrink-0 text-slate-500 group-hover:text-indigo-600">📢</span>
                                            <span className="truncate">{campName}</span>
                                            <Eye size={10} className="text-slate-400 group-hover:text-indigo-600 shrink-0 ml-0.5 transition-colors" />
                                        </button>
                                    </div>
                                );
                            })()}

                        {/* ROW 2: Status Dropdown & Date */}
                        <div className="flex justify-between items-center mb-4 pb-4 border-b border-slate-100 border-dashed gap-2">
                            <div className="flex flex-col gap-1 items-start">
                                <div onClick={e => e.stopPropagation()} className="relative">
                                    <select
                                        value={lead.pipeline_stage || 'New Lead'}
                                        onChange={(e) => updateStage(lead.id, e.target.value, e)}
                                        className="appearance-none bg-blue-50 text-blue-700 text-xs font-bold rounded-xl py-1 px-3 pr-7 border border-blue-200 outline-none cursor-pointer hover:bg-blue-100 transition-all"
                                    >
                                        {customStages.map(s => <option key={s.id} value={s.name}>{s.name}</option>)}
                                    </select>
                                    <ChevronDown size={12} className="absolute right-2 top-1/2 -translate-y-1/2 text-blue-500 pointer-events-none" />
                                </div>
                                {(() => {
                                    const cf = parseCustomFields(lead.custom_fields);
                                    const rawNextDate = lead.next_followup || cf.next_action_date;
                                    if (!rawNextDate) return null;
                                    const parsedDate = new Date(rawNextDate);
                                    if (isNaN(parsedDate.getTime())) return null;
                                    const nextActionRemark = getLeadNextActionRemark(lead);
                                    return (
                                        <div className="flex flex-col gap-1 mt-1 max-w-full">
                                            <span className="text-xs font-black bg-indigo-50 text-indigo-700 px-2.5 py-1 rounded-lg border border-indigo-200/80 flex items-center gap-1.5 shadow-sm shrink-0">
                                                ⏰ Next Action: {cf.next_action_type || 'Followup'} on {parsedDate.toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})}
                                            </span>
                                            {nextActionRemark && (
                                                <div className="text-[11px] font-semibold text-indigo-950 bg-indigo-50/80 border border-indigo-200/80 px-2.5 py-1 rounded-lg flex items-start gap-1.5 leading-snug shadow-2xs">
                                                    <span className="text-indigo-700 font-bold shrink-0">💬 Remark:</span>
                                                    <span className="italic line-clamp-2">{nextActionRemark}</span>
                                                </div>
                                            )}
                                        </div>
                                    );
                                })()}
                            </div>
                            <span className="text-[11px] font-bold text-slate-400 shrink-0">
                                {(() => {
                                    const d = new Date(lead.facebook_created_at || lead.created_at);
                                    return !isNaN(d.getTime()) ? d.toLocaleString([], {day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute:'2-digit'}) : '';
                                })()}
                            </span>
                        </div>

                        {/* Last Remarks Box */}
                        {(() => {
                            const lastRemark = getLeadLastRemark(lead, role);
                            if (!lastRemark) return null;
                            return (
                                <div className="mb-4 text-[11px] font-medium text-slate-700">
                                    <div className="flex items-start gap-2 bg-slate-50 border border-slate-200/80 p-2.5 rounded-2xl shadow-xs justify-between">
                                        <div className="flex items-start gap-2 min-w-0 flex-1">
                                            <span className="text-slate-500 font-bold shrink-0 mt-0.5">📝</span>
                                            <div className="min-w-0 flex-1">
                                                <span className="font-extrabold text-slate-900">Last Remarks :- </span>
                                                <p className="text-slate-600 text-[11px] leading-snug line-clamp-3 mt-0.5 font-medium">{formatIsoDatesInText(lastRemark)}</p>
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                setFullRemarkModal({ 
                                                    leadName: lead.name || 'Lead', 
                                                    remark: lastRemark,
                                                    attemptDate: getLeadLastAttemptDate(lead)
                                                });
                                            }}
                                            className="px-2 py-1 bg-blue-50 hover:bg-blue-600 text-blue-600 hover:text-white rounded-lg text-[10px] font-extrabold transition-all border border-blue-200 shrink-0 cursor-pointer flex items-center gap-1 shadow-2xs mt-0.5"
                                            title="Tap to see full last remark"
                                        >
                                            <Eye size={11} />
                                            <span>View</span>
                                        </button>
                                    </div>
                                </div>
                            );
                        })()}

                        {/* ROW 3: Data Grid (Clean & Compact) */}
                        <div className={`grid ${['super_admin', 'agency', 'admin'].includes(userRole) ? 'grid-cols-2' : 'grid-cols-1'} gap-y-3 gap-x-2 mt-3 pt-3 border-t border-slate-100`}>
                            {/* Left Column - Lead Manager (Only visible to Admins) */}
                            {['super_admin', 'agency', 'admin'].includes(userRole) && (
                                <div className="flex flex-col gap-1">
                                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Lead Manager</span>
                                    <div onClick={e => e.stopPropagation()} className="relative">
                                        <select value={lead.assigned_to || ''} onChange={(e) => assignLead(lead.id, e.target.value, e)} className="w-full appearance-none bg-slate-50 hover:bg-slate-100/80 text-slate-700 text-xs font-bold rounded-lg py-1.5 pl-2 pr-6 outline-none transition-all cursor-pointer truncate border border-slate-200/60">
                                            <option value="">Unassigned</option>
                                            {team.map(member => <option key={member.id} value={member.id}>{member.business_name || 'Agent'}</option>)}
                                        </select>
                                        <ChevronDown size={12} className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                                    </div>
                                </div>
                            )}
                            
                            {/* Right Column - Lead Source & Source Details */}
                            <div className="flex flex-col gap-0.5 justify-center min-w-0">
                                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Lead Source</span>
                                <span className="text-xs font-extrabold text-slate-800 truncate block" title={lead.source || '--'}>{lead.source || '--'}</span>
                                {(() => {
                                    const dynamicCamp = getLeadCampaignName(lead);
                                    const adVariation = getLeadAdVariationName(lead);
                                    const displayLabel = dynamicCamp ? (adVariation ? `${dynamicCamp} • ${adVariation}` : dynamicCamp) : (lead.ad_name || lead.form_name);
                                    if (!displayLabel) return null;
                                    return (
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                setAdPreviewLead(lead);
                                            }}
                                            className="text-[10px] font-semibold text-slate-600 hover:text-indigo-700 bg-slate-100/90 hover:bg-indigo-50/90 px-1.5 py-0.5 rounded border border-slate-200/70 hover:border-indigo-200/80 truncate block mt-0.5 text-left transition-all active:scale-95 cursor-pointer shadow-2xs group"
                                            title={`${displayLabel} (Tap to view Ad creative & copy)`}
                                        >
                                            <span className="truncate block">🎯 {displayLabel}</span>
                                        </button>
                                    );
                                })()}
                            </div>
                        </div>

                        <div className="flex-grow"></div>
                    </div>
                    )
                })}
            </div>
            )}
            </CRMErrorBoundary>

            {renderPagination('bottom')}
            </>
        )}

      {/* ADD MODAL */}
      {isAddModalOpen && (
        <div className="fixed inset-0 z-[100] bg-slate-900/40 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300">
            <div className="bg-white w-full max-w-md rounded-t-[1.75rem] xs:rounded-t-[2rem] sm:rounded-[2.5rem] shadow-2xl animate-in slide-in-from-bottom-10 sm:zoom-in-95 duration-300 flex flex-col overflow-hidden">
                <div className="flex justify-between items-center p-6 border-b border-slate-100 bg-white">
                    <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
                        <UserPlus size={22} className="text-blue-600" /> Manual Entry
                    </h2>
                    <button onClick={() => setIsAddModalOpen(false)} className="bg-slate-100 p-2.5 rounded-full text-slate-500 hover:bg-slate-200 transition-colors"><X size={18} /></button>
                </div>
                
                <div className="p-6 space-y-5 overflow-y-auto max-h-[80vh] custom-scrollbar">
                    <div>
                        <label className="text-[10px] font-bold text-slate-500 ml-2 block mb-1.5 uppercase tracking-wider">Full Name <span className="text-red-400">*</span></label>
                        <input type="text" value={newLead.name} onChange={e => setNewLead({...newLead, name: e.target.value})} className="w-full bg-slate-50 hover:bg-slate-100/50 py-3.5 px-4 rounded-2xl text-sm font-medium border border-slate-200/60 focus:ring-4 focus:ring-blue-500/20 focus:border-blue-400 outline-none transition-all" placeholder="John Doe" />
                    </div>
                    <div>
                        <label className="text-[10px] font-bold text-slate-500 ml-2 block mb-1.5 uppercase tracking-wider">Phone Number <span className="text-red-400">*</span></label>
                        <input type="tel" value={newLead.phone} onChange={e => setNewLead({...newLead, phone: e.target.value})} className="w-full bg-slate-50 hover:bg-slate-100/50 py-3.5 px-4 rounded-2xl text-sm font-medium border border-slate-200/60 focus:ring-4 focus:ring-blue-500/20 focus:border-blue-400 outline-none transition-all" placeholder="+91 98765 43210" />
                    </div>
                    <div>
                        <label className="text-[10px] font-bold text-slate-500 ml-2 block mb-1.5 uppercase tracking-wider">Email Address</label>
                        <input type="email" value={newLead.email} onChange={e => setNewLead({...newLead, email: e.target.value})} className="w-full bg-slate-50 hover:bg-slate-100/50 py-3.5 px-4 rounded-2xl text-sm font-medium border border-slate-200/60 focus:ring-4 focus:ring-blue-500/20 focus:border-blue-400 outline-none transition-all" placeholder="john@example.com" />
                    </div>
                    <div>
                        <label className="text-[10px] font-bold text-slate-500 ml-2 block mb-1.5 uppercase tracking-wider">Internal Notes</label>
                        <textarea value={newLead.notes} onChange={e => setNewLead({...newLead, notes: e.target.value})} className="w-full bg-slate-50 hover:bg-slate-100/50 py-4 px-4 rounded-3xl text-sm font-medium border border-slate-200/60 focus:ring-4 focus:ring-blue-500/20 focus:border-blue-400 outline-none resize-none transition-all" rows={3} placeholder="Met at the property expo..." />
                    </div>

                    <button onClick={handleAddLead} disabled={isAdding || !newLead.name || !newLead.phone} className="w-full bg-slate-900 hover:bg-slate-800 text-white py-4 rounded-[1.5rem] text-sm font-bold flex items-center justify-center gap-2 active:scale-95 transition-all shadow-lg shadow-slate-900/20 disabled:opacity-50 disabled:scale-100 mt-2">
                        {isAdding ? <Loader2 size={18} className="animate-spin" /> : <Plus size={18} strokeWidth={3} />} Save Lead
                    </button>
                </div>
            </div>
        </div>
      )}

      {/* SYNC MODAL */}
      {isAdminLike && isSyncModalOpen && (
        <div className="fixed inset-0 z-[100] bg-slate-900/40 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300">
            <div className="bg-white w-full max-w-md rounded-t-[1.75rem] xs:rounded-t-[2rem] sm:rounded-[2.5rem] shadow-2xl animate-in slide-in-from-bottom-10 sm:zoom-in-95 duration-300 flex flex-col overflow-hidden">
                <div className="flex justify-between items-center p-6 border-b border-slate-100 bg-white">
                    <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2"><Download size={22} className="text-emerald-500"/> Sync Meta Leads</h2>
                    <button onClick={() => setIsSyncModalOpen(false)} className="bg-slate-100 p-2.5 rounded-full text-slate-500 hover:bg-slate-200 transition-colors"><X size={18} /></button>
                </div>
                
                <div className="p-6 space-y-5">
                    {isLoadingForms ? (
                        <div className="py-16 flex flex-col items-center gap-4 text-slate-500">
                            <Loader2 className="animate-spin text-emerald-500" size={32} />
                            <p className="text-sm font-bold">Fetching Ad Forms...</p>
                        </div>
                    ) : (
                        <>
                            <div className="max-h-72 overflow-y-auto space-y-3 custom-scrollbar pr-2">
                                <button onClick={() => setSelectedFormId('')} className={`w-full p-4 rounded-2xl text-left text-sm font-bold border-2 flex justify-between items-center transition-all ${selectedFormId === '' ? 'border-emerald-500 bg-emerald-50 text-emerald-700 shadow-sm' : 'border-slate-100 bg-white hover:border-slate-200 text-slate-600'}`}>
                                    <span>Sync All Active Forms</span>
                                    {selectedFormId === '' && <CheckCircle2 size={20} className="text-emerald-600" />}
                                </button>
                                {forms.map(form => (
                                    <button key={form.id} onClick={() => setSelectedFormId(form.id)} className={`w-full p-4 rounded-2xl text-left text-sm font-bold border-2 flex justify-between items-center transition-all ${selectedFormId === form.id ? 'border-emerald-500 bg-emerald-50 text-emerald-700 shadow-sm' : 'border-slate-100 bg-white hover:border-slate-200 text-slate-600'}`}>
                                        <div className="min-w-0 pr-3 flex flex-col gap-1">
                                            <p className="truncate w-full">{form.name}</p>
                                            <p className="text-[10px] font-medium opacity-70 truncate">ID: {form.id}</p>
                                        </div>
                                        {selectedFormId === form.id && <CheckCircle2 size={20} className="shrink-0 text-emerald-600" />}
                                    </button>
                                ))}
                            </div>
                            <button onClick={handleSync} disabled={isSyncing} className="w-full bg-slate-900 hover:bg-slate-800 text-white py-4 rounded-[1.5rem] text-sm font-bold flex items-center justify-center gap-2 active:scale-95 transition-all shadow-lg shadow-slate-900/20 disabled:opacity-50 disabled:scale-100 mt-2">
                                {isSyncing ? <Loader2 className="animate-spin" size={18} /> : <Download size={18} />} 
                                {isSyncing ? 'Importing Leads...' : 'Start Import'}
                            </button>
                        </>
                    )}
                </div>
            </div>
        </div>
      )}

      {/* CAMPAIGN ASSIGN MODAL */}
      {isCampaignAssignModalOpen && (
          <div className="fixed inset-0 z-[100] bg-slate-900/40 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-6 animate-in fade-in duration-300">
              <div className="bg-white w-full max-w-md rounded-t-[1.75rem] xs:rounded-t-[2rem] sm:rounded-[2.5rem] shadow-2xl animate-in slide-in-from-bottom-10 sm:zoom-in-95 duration-300 flex flex-col overflow-hidden">
                  <div className="flex justify-between items-center p-6 border-b border-slate-100 bg-white">
                      <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
                        <Tag className="text-orange-600" size={20} />
                        Campaign Assignment
                      </h2>
                      <button onClick={() => setIsCampaignAssignModalOpen(false)} className="bg-slate-100 p-2.5 rounded-full text-slate-500 hover:bg-slate-200 transition-colors"><X size={20} /></button>
                  </div>

                  <div className="p-6 space-y-6 overflow-y-auto max-h-[80vh] custom-scrollbar">
                      <div>
                          <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-3 ml-1">Step 1: Select Campaign</label>
                          <div className="relative">
                              <select 
                                  value={batchCampaign} 
                                  onChange={(e) => setBatchCampaign(e.target.value)}
                                  className="w-full appearance-none bg-slate-50 border border-slate-100 py-4 px-6 rounded-2xl text-sm font-bold text-slate-900 focus:ring-4 focus:ring-orange-500/10 focus:border-orange-400 outline-none transition-all cursor-pointer"
                              >
                                  <option value="">Choose Campaign or Form...</option>
                                  {Array.from(new Set([
                                    ...uniqueCampaigns,
                                    ...campaigns.map((c: any) => typeof c === 'string' ? c : c?.name).filter(Boolean),
                                    ...forms.map((f: any) => typeof f === 'string' ? f : f?.name).filter(Boolean)
                                  ])).sort().map((camp, i) => <option key={i} value={camp}>{camp}</option>)}
                              </select>
                              <ChevronDown size={18} className="absolute right-5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                          </div>
                      </div>

                      <div>
                          <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-3 ml-1">Step 2: Assign To Agents (Round-Robin)</label>
                          <div className="space-y-2 max-h-40 overflow-y-auto custom-scrollbar pr-2">
                              {team.map(member => (
                                  <label key={member.id} className={`flex items-center gap-3 p-3 rounded-2xl border-2 transition-all cursor-pointer ${batchAgentIds.includes(member.id) ? 'border-orange-500 bg-orange-50' : 'border-slate-100 bg-white hover:border-slate-200'}`}>
                                      <input 
                                          type="checkbox" 
                                          checked={batchAgentIds.includes(member.id)}
                                          onChange={(e) => {
                                              if (e.target.checked) setBatchAgentIds([...batchAgentIds, member.id]);
                                              else setBatchAgentIds(batchAgentIds.filter(id => id !== member.id));
                                          }}
                                          className="w-4 h-4 rounded text-orange-600 focus:ring-orange-500 cursor-pointer"
                                      />
                                      <span className="text-sm font-bold text-slate-700">{member.business_name || 'Agent'}</span>
                                  </label>
                              ))}
                          </div>
                      </div>

                      <div className="bg-orange-50 p-5 rounded-3xl border border-orange-100 mb-2 space-y-4">
                          <label className="flex items-center gap-3 cursor-pointer">
                              <input type="checkbox" checked={autoAssignFuture} onChange={e => setAutoAssignFuture(e.target.checked)} className="w-4 h-4 rounded text-orange-600 focus:ring-orange-500" />
                              <span className="text-sm font-bold text-orange-800">Auto-assign future leads</span>
                          </label>
                          <p className="text-xs font-bold text-orange-700 leading-relaxed opacity-80">
                              This will assign all unassigned existing leads and optionally route new leads from this campaign to the selected agents automatically via round-robin.
                          </p>
                      </div>

                      <button 
                          onClick={handleCampaignAssign}
                          disabled={isAssigning || !batchCampaign || batchAgentIds.length === 0}
                          className="w-full bg-slate-900 hover:bg-slate-800 text-white py-5 rounded-[2rem] text-sm font-bold shadow-xl shadow-slate-900/20 transition-all active:scale-[0.98] flex items-center justify-center gap-2 disabled:opacity-50"
                      >
                          {isAssigning ? <Loader2 className="animate-spin" size={20} /> : <><CheckCircle2 size={18} /> Confirm Bulk Assignment</>}
                      </button>
                  </div>
              </div>
          </div>
      )}
       {/* FLOATING ACTION OVERLAY PANEL */}
      {isAdminLike && role !== 'agent' && selectedLeadIds.length > 0 && (
          <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[90] bg-slate-950/95 backdrop-blur-md px-6 py-4 rounded-full shadow-2xl border border-slate-800 text-white flex items-center gap-6 animate-in slide-in-from-bottom-5 duration-300">
              <span className="text-xs font-black tracking-wider text-slate-300 uppercase">
                  {selectedLeadIds.length} Leads Selected
              </span>
              <div className="w-[1px] h-6 bg-slate-800" />
              <div className="flex gap-2">
                  <button 
                      onClick={() => setIsSendTemplateModalOpen(true)}
                      className="px-4 py-2.5 bg-blue-600 hover:bg-blue-500 rounded-full text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow-md"
                  >
                      <MessageCircle size={14} /> Send WhatsApp Template
                  </button>
                  <button 
                      onClick={handleBulkVoiceCampaign}
                      disabled={isCallingCampaign}
                      className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 rounded-full text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow-md"
                  >
                      {isCallingCampaign ? <Loader2 size={12} className="animate-spin text-white" /> : <Phone size={12} />} Run Voice Campaign
                  </button>
                  {role === 'super_admin' && (
                      <button 
                          onClick={handleBulkBluesquareVoipCampaign}
                          disabled={isCallingCampaign}
                          className="px-4 py-2.5 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 disabled:opacity-50 rounded-full text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow-md"
                          title="Trigger VoIP Campaign via Bluesquare DID (+91 79 6548 0905)"
                      >
                          {isCallingCampaign ? <Loader2 size={12} className="animate-spin text-white" /> : <Sparkles size={12} className="text-amber-300" />} BS VoIP Bulk
                      </button>
                  )}
                  <button 
                      onClick={() => setSelectedLeadIds([])}
                      className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 rounded-full text-xs font-bold transition-all text-slate-400 hover:text-white cursor-pointer"
                  >
                      Cancel
                  </button>
              </div>
          </div>
      )}

      {/* SEND WHATSAPP TEMPLATE MODAL */}
      {isSendTemplateModalOpen && (
          <div className="fixed inset-0 z-[100] bg-slate-900/40 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300">
              <div className="bg-white w-full max-w-md rounded-t-[1.75rem] xs:rounded-t-[2rem] sm:rounded-[2.5rem] shadow-2xl animate-in slide-in-from-bottom-10 sm:zoom-in-95 duration-300 flex flex-col overflow-hidden">
                  <div className="flex justify-between items-center p-6 border-b border-slate-100 bg-white">
                      <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
                          <MessageCircle size={22} className="text-blue-600" />
                          Send Template Blast
                      </h2>
                      <button onClick={() => setIsSendTemplateModalOpen(false)} className="bg-slate-100 p-2.5 rounded-full text-slate-500 hover:bg-slate-200 transition-colors"><X size={18} /></button>
                  </div>
                  
                  <div className="p-6 space-y-4">
                      <div className="space-y-1.5">
                          <label className="text-[10px] font-black text-slate-400 uppercase tracking-wider block ml-1">Select WhatsApp Template</label>
                          <div className="relative">
                              <select 
                                  value={selectedTemplateName} 
                                  onChange={(e) => {
                                      const name = e.target.value;
                                      setSelectedTemplateName(name);
                                      const t = approvedTemplates.find(x => x.name === name);
                                      setSelectedTemplateBody(t?.components?.find((c: any) => c.type === 'BODY' || c.type === 'body')?.text || '');
                                      setSelectedTemplateLanguage(t?.language || 'en_US');
                                      const headerComp = t?.components?.find((c: any) => c.type === 'HEADER' || c.type === 'header');
                                      const fmt = headerComp?.format || headerComp?.type;
                                      if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(fmt)) {
                                          setSelectedHeaderFormat(fmt);
                                      } else {
                                          setSelectedHeaderFormat(null);
                                      }
                                      setSelectedHeaderMediaUrl('');
                                  }}
                                  className="w-full appearance-none bg-slate-50 border border-slate-100 py-3.5 px-5 rounded-2xl text-sm font-bold text-slate-900 focus:ring-4 focus:ring-blue-500/10 outline-none cursor-pointer"
                              >
                                  <option value="">Choose template...</option>
                                  {approvedTemplates.map(t => (
                                      <option key={t.name} value={t.name}>{t.name} ({t.status})</option>
                                  ))}
                              </select>
                              <ChevronDown size={18} className="absolute right-5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                          </div>
                      </div>

                      {selectedTemplateBody && (() => {
                          const detectedVars = getDetectedTemplateVars(selectedTemplateBody);
                          return (
                              <div className="space-y-3">
                                  <div className="space-y-1">
                                      <label className="text-[10px] font-black text-slate-400 uppercase block ml-1">Template Content</label>
                                      <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200/50 text-xs text-slate-600 leading-relaxed font-semibold font-sans whitespace-pre-wrap">
                                          {selectedTemplateBody}
                                      </div>
                                  </div>

                                  {selectedHeaderFormat && (
                                      <WhatsAppTemplateMediaPicker
                                          headerType={selectedHeaderFormat}
                                          mediaUrl={selectedHeaderMediaUrl}
                                          onMediaSelect={(url: string) => setSelectedHeaderMediaUrl(url)}
                                      />
                                  )}

                                  {detectedVars.length > 0 ? (
                                      <div className="bg-blue-50/60 border border-blue-100 p-4 rounded-2xl space-y-3">
                                          <div className="flex justify-between items-center">
                                              <span className="text-xs font-black text-blue-900 uppercase tracking-wider">⚡ Assign Variables ({detectedVars.length} detected)</span>
                                              <span className="text-[9px] font-bold text-blue-600">Manual Field Mapping</span>
                                          </div>

                                          <div className="space-y-2.5">
                                              {detectedVars.map(vNum => {
                                                  const current = templateVarMappings[vNum.toString()] || { 
                                                      field: vNum === 1 ? 'name' : vNum === 2 ? 'property_title' : 'business_name', 
                                                      customVal: '' 
                                                  };
                                                  return (
                                                      <div key={vNum} className="bg-white p-3 rounded-xl border border-slate-200/80 space-y-2">
                                                          <div className="flex items-center justify-between">
                                                              <label className="text-[10px] font-black text-blue-600 uppercase">Variable {"{{" + vNum + "}}"} value:</label>
                                                          </div>

                                                          <div className="grid grid-cols-1 gap-2">
                                                              <select
                                                                  value={current.field}
                                                                  onChange={(e) => {
                                                                      const fieldVal = e.target.value;
                                                                      setTemplateVarMappings(prev => ({
                                                                          ...prev,
                                                                          [vNum.toString()]: { ...current, field: fieldVal }
                                                                      }))
                                                                  }}
                                                                  className="w-full bg-slate-50 border border-slate-200 py-1.5 px-3 rounded-lg text-xs font-bold text-slate-800 outline-none cursor-pointer"
                                                              >
                                                                  <option value="name">Lead Name</option>
                                                                  <option value="property_title">Project / Property Title</option>
                                                                  <option value="business_name">Business Name ({userBusinessName})</option>
                                                                  <option value="phone">Lead Phone</option>
                                                                  <option value="email">Lead Email</option>
                                                                  <option value="custom">Custom Static Text...</option>
                                                              </select>

                                                              {current.field === 'custom' && (
                                                                  <input 
                                                                      type="text"
                                                                      value={current.customVal}
                                                                      onChange={(e) => {
                                                                          const textVal = e.target.value;
                                                                          setTemplateVarMappings(prev => ({
                                                                              ...prev,
                                                                              [vNum.toString()]: { ...current, customVal: textVal }
                                                                          }))
                                                                      }}
                                                                      placeholder={`Enter custom value for {{${vNum}}}...`}
                                                                      className="w-full bg-slate-50 border border-slate-200 py-1.5 px-3 rounded-lg text-xs font-bold text-slate-800 outline-none focus:border-blue-400"
                                                                  />
                                                              )}
                                                          </div>
                                                      </div>
                                                  )
                                              })}
                                          </div>
                                      </div>
                                  ) : (
                                      <div className="bg-slate-50 border border-slate-100 p-3.5 rounded-2xl text-[10px] text-slate-500 leading-normal font-bold">
                                          ℹ️ Standard template with 0 variables.
                                      </div>
                                  )}
                              </div>
                          )
                      })()}


                      <button 
                          onClick={handleBulkSendTemplate} 
                          disabled={isSendingTemplates || !selectedTemplateName} 
                          className="w-full bg-slate-900 hover:bg-slate-800 text-white py-4 rounded-[1.5rem] text-sm font-bold flex items-center justify-center gap-2 active:scale-95 transition-all shadow-lg shadow-slate-900/20 disabled:opacity-50 disabled:scale-100 mt-2"
                      >
                          {isSendingTemplates ? <Loader2 className="animate-spin" size={18} /> : <Send size={18} />} 
                          {isSendingTemplates ? `Sending to ${selectedLeadIds.length} Leads...` : `Send Message to ${selectedLeadIds.length} Leads`}
                      </button>
                  </div>
              </div>
          </div>
       )}

       {/* Enlargeable Ad Creative & Product Lightbox Modal */}
       {activeMediaModal && (
         <div className="fixed inset-0 bg-black/80 backdrop-blur-md z-[9999] flex items-center justify-center p-4">
           <div className="bg-slate-900 border border-slate-800 text-white rounded-3xl max-w-2xl w-full p-6 shadow-2xl relative space-y-4 max-h-[92vh] overflow-y-auto">
             {/* Modal Header */}
             <div className="flex justify-between items-center border-b border-slate-800 pb-3.5">
               <div className="flex items-center gap-2.5">
                 <span className="p-2 bg-indigo-600 rounded-xl text-sm font-black text-white shadow-md">🎯</span>
                 <div>
                   <h3 className="font-extrabold text-base text-white">Meta Ad Creative & Product Mapping</h3>
                   <p className="text-[11px] text-slate-400">View enlarged media or open live Meta ad post</p>
                 </div>
               </div>
               <div className="flex items-center gap-2">
                 {activeMediaModal.liveAdUrl && (
                   <a 
                     href={activeMediaModal.liveAdUrl} 
                     target="_blank" 
                     rel="noreferrer" 
                     className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-black flex items-center gap-1.5 transition-all shadow-md active:scale-95"
                   >
                     🔗 Open Live Ad on Meta
                   </a>
                 )}
                 <button 
                   onClick={() => setActiveMediaModal(null)} 
                   className="w-9 h-9 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center text-base font-extrabold transition-colors"
                 >
                   ✕
                 </button>
               </div>
             </div>

             {/* Media Player / Photo */}
             <div className="bg-black rounded-2xl overflow-hidden border border-slate-800 flex items-center justify-center min-h-[260px] max-h-[62vh] shadow-inner">
               {activeMediaModal.origin?.video_url ? (
                 <video 
                   src={activeMediaModal.origin.video_url} 
                   controls 
                   autoPlay 
                   className="w-full max-h-[60vh] object-contain rounded-xl"
                 />
               ) : activeMediaModal.origin?.image_url ? (
                 <img 
                   src={activeMediaModal.origin.image_url} 
                   alt="Enlarged Creative" 
                   className="w-full max-h-[60vh] object-contain rounded-xl"
                 />
               ) : (
                 <div className="text-slate-500 text-xs py-10 font-semibold">No visual media creative thumbnail available</div>
               )}
             </div>

             {/* Complete Ad Copy & Info Card */}
             <div className="space-y-3 bg-slate-800/80 p-4 rounded-2xl border border-slate-700/80">
               <div>
                 <span className="text-[9px] font-black uppercase text-indigo-400 tracking-wider block">Ad Headline</span>
                 <h4 className="font-extrabold text-sm text-white">{activeMediaModal.origin?.headline || activeMediaModal.origin?.ad_name}</h4>
               </div>
               {activeMediaModal.origin?.body && (
                 <div>
                   <span className="text-[9px] font-black uppercase text-slate-400 tracking-wider block">Ad Copy (Primary Text)</span>
                   <p className="text-xs text-slate-200 whitespace-pre-wrap leading-relaxed mt-1">{activeMediaModal.origin.body}</p>
                 </div>
               )}
               <div className="grid grid-cols-3 gap-2 pt-2.5 border-t border-slate-700/80 text-[10px]">
                 <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Ad Name</span><span className="font-bold text-slate-200 truncate block">{activeMediaModal.origin?.ad_name || 'N/A'}</span></div>
                 <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Ad Set</span><span className="font-bold text-slate-200 truncate block">{activeMediaModal.origin?.adset_name || 'N/A'}</span></div>
                 <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Campaign</span><span className="font-bold text-slate-200 truncate block">{activeMediaModal.origin?.campaign_name || 'N/A'}</span></div>
               </div>
             </div>
           </div>
         </div>
       )}

        {/* LEAD AD PREVIEW MODAL */}
        <LeadAdPreviewModal 
          isOpen={!!adPreviewLead} 
          lead={adPreviewLead} 
          campaignName={getLeadCampaignName(adPreviewLead)}
          onClose={() => setAdPreviewLead(null)} 
          onUpdateLead={(updatedLead) => {
            setLeads(prev => prev.map(l => l.id === updatedLead.id ? updatedLead : l))
            setAdPreviewLead(updatedLead)
          }}
        />

       {/* CALL FEEDBACK MODAL */}
       <CallFeedbackModal 
         isOpen={!!callFeedbackLead} 
         lead={callFeedbackLead} 
         onClose={() => setCallFeedbackLead(null)} 
         onSuccess={() => fetchLeads(true, true)} 
         currentUserId={userId} 
       />

       {/* UPDATE FOLLOWUP MODAL */}
       <UpdateFollowupModal
          isOpen={!!updateFollowupLead}
          lead={updateFollowupLead}
          onClose={() => setUpdateFollowupLead(null)}
          onSuccess={(updatedFields) => {
            setUpdateFollowupLead(null);
            setTimeout(() => {
              handleUpdateFollowupSuccess(updatedFields);
            }, 30);
          }}
          properties={properties}
          teamMembers={team}
        />

       {/* LEAD HISTORY TIMELINE MODAL */}
       <LeadHistoryModal
         isOpen={!!historyLead}
         lead={historyLead}
         onClose={() => setHistoryLead(null)}
         viewerRole={role}
         teamMembers={team}
       />

       {/* GROUP LEAD DISTRIBUTION MODAL */}
       <GroupLeadDistributionModal
         isOpen={isGroupDistributionModalOpen}
         onClose={() => setIsGroupDistributionModalOpen(false)}
         team={team}
         campaigns={campaigns}
         forms={forms}
         leads={leads}
         targetUserId={targetUserId || userId || ''}
         impersonateId={impersonateId}
         onLeadsUpdated={() => fetchLeads(true, true)}
       />

       {/* BULK ACTIONS & TRANSFER OWNERSHIP MODAL */}
       {isBulkActionsModalOpen && (
         <div className="fixed inset-0 z-[99999] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6 animate-in fade-in duration-150">
           <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
             
             {/* Modal Header */}
             <div className="p-4 sm:p-5 border-b border-slate-200 flex items-center justify-between bg-slate-50/80">
               <div className="flex items-center gap-3">
                 <div className="w-10 h-10 rounded-2xl bg-blue-100 text-blue-600 flex items-center justify-center border border-blue-200 shrink-0">
                   <ArrowRightLeft size={20} />
                 </div>
                 <div>
                   <div className="flex items-center gap-2">
                     <h3 className="text-lg font-black text-slate-900">Bulk actions</h3>
                     <span className="px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-700 font-extrabold text-xs">
                       {selectedLeadIds.length} selected
                     </span>
                   </div>
                   <p className="text-xs text-slate-500 font-medium mt-0.5">
                     {selectedLeadIds.length} records selected · {activeBulkTab === 'transfer' ? 'Transfer' : 'Delete permanently'}
                   </p>
                 </div>
               </div>

               <button
                 onClick={() => setIsBulkActionsModalOpen(false)}
                 className="p-2 rounded-xl bg-slate-200/60 text-slate-600 hover:bg-slate-200 transition-colors"
               >
                 <X size={18} />
               </button>
             </div>

             {/* Modal Body (Sidebar + Content) */}
             <div className="flex-1 grid grid-cols-1 md:grid-cols-12 min-h-0 overflow-hidden">
               
               {/* Left Sidebar */}
               <div className="md:col-span-4 border-r border-slate-200 bg-slate-50/50 p-4 space-y-6 overflow-y-auto">
                 <div>
                   <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block mb-2 px-2">Ownership</span>
                   <div className="space-y-1">
                     <button
                       onClick={() => setActiveBulkTab('transfer')}
                       className={`w-full text-left p-3 rounded-2xl transition-all border ${
                         activeBulkTab === 'transfer' 
                           ? 'bg-blue-50 border-blue-200 text-blue-900 shadow-xs' 
                           : 'border-transparent text-slate-700 hover:bg-slate-100'
                       }`}
                     >
                       <div className="flex items-center gap-2.5 font-extrabold text-xs">
                         <ArrowRightLeft size={16} className={activeBulkTab === 'transfer' ? 'text-blue-600' : 'text-slate-400'} />
                         <span>Transfer</span>
                       </div>
                       <p className="text-[11px] text-slate-500 font-medium mt-1 ml-6">Reassign ownership to another teammate</p>
                     </button>

                     {isAdminLike && (
                       <button
                         onClick={() => setActiveBulkTab('trash')}
                         className={`w-full text-left p-3 rounded-2xl transition-all border ${
                           activeBulkTab === 'trash' 
                             ? 'bg-rose-50 border-rose-200 text-rose-900 shadow-xs' 
                             : 'border-transparent text-slate-700 hover:bg-slate-100'
                         }`}
                       >
                         <div className="flex items-center gap-2.5 font-extrabold text-xs">
                           <Trash2 size={16} className={activeBulkTab === 'trash' ? 'text-rose-600' : 'text-slate-400'} />
                           <span>Delete permanently</span>
                         </div>
                         <p className="text-[11px] text-slate-500 font-medium mt-1 ml-6">Delete selected records permanently (this cannot be undone)</p>
                       </button>
                     )}
                   </div>
                 </div>

                 <div>
                   <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block mb-2 px-2">Messaging</span>
                   <div className="space-y-1">
                     <button
                       onClick={() => {
                         setIsBulkActionsModalOpen(false);
                         setIsSendTemplateModalOpen(true);
                       }}
                       className="w-full text-left p-3 rounded-2xl border border-transparent text-slate-700 hover:bg-slate-100 transition-all"
                     >
                       <div className="flex items-center gap-2.5 font-extrabold text-xs">
                         <MessageCircle size={16} className="text-emerald-600" />
                         <span>WhatsApp</span>
                       </div>
                       <p className="text-[11px] text-slate-500 font-medium mt-1 ml-6">Send WhatsApp from a template</p>
                     </button>
                   </div>
                 </div>
               </div>

               {/* Main Content Area */}
               <div className="md:col-span-8 p-6 overflow-y-auto flex flex-col justify-between">
                 {activeBulkTab === 'transfer' ? (
                   <div className="space-y-5">
                     <div>
                       <h4 className="text-base font-extrabold text-slate-900">Transfer ownership</h4>
                       <p className="text-xs text-slate-500 font-medium mt-0.5">Move selected records from current owners to a teammate.</p>
                     </div>

                     <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                       {/* FROM Column */}
                       <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200/80 space-y-3">
                         <span className="text-xs font-black text-slate-700 block">From</span>
                         <p className="text-[11px] text-slate-400 font-medium">Owners represented in your selection</p>
                         
                         <div className="relative">
                           <input
                             type="text"
                             placeholder="Search owners"
                             value={searchOwnerQuery}
                             onChange={e => setSearchOwnerQuery(e.target.value)}
                             className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-200 rounded-xl text-xs outline-none focus:border-blue-400 font-medium text-slate-800"
                           />
                           <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                         </div>

                         <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                          {selectedLeadsOwnerBreakdown
                            .filter(o => o.name.toLowerCase().includes(searchOwnerQuery.toLowerCase()))
                            .map((o, idx) => {
                              const isChecked = selectedFromOwnerIds.includes(o.id);
                              return (
                                <label key={idx} className={`flex items-center justify-between text-xs py-1.5 px-2 bg-white rounded-xl border font-extrabold cursor-pointer transition-all ${
                                  isChecked ? 'border-blue-300 text-blue-900 bg-blue-50/40' : 'border-slate-200/60 text-slate-500'
                                }`}>
                                  <div className="flex items-center gap-2 min-w-0">
                                    <input
                                      type="checkbox"
                                      checked={isChecked}
                                      onChange={(e) => {
                                        if (!o.id) return;
                                        if (e.target.checked) {
                                          setSelectedFromOwnerIds(prev => Array.from(new Set([...prev, o.id])));
                                        } else {
                                          setSelectedFromOwnerIds(prev => prev.filter(id => id !== o.id));
                                        }
                                      }}
                                      className="rounded text-blue-600 focus:ring-blue-500 w-3.5 h-3.5 cursor-pointer"
                                    />
                                    <span className="truncate">{o.name}</span>
                                  </div>
                                  <span className="px-2 py-0.5 bg-slate-100 rounded-md text-[10px] text-slate-500 font-black">{o.count}</span>
                                </label>
                              );
                            })}
                        </div>
                       </div>

                       {/* TO Column */}
                       <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200/80 space-y-3">
                         <span className="text-xs font-black text-slate-700 block">To</span>
                         <p className="text-[11px] text-slate-400 font-medium">Select the user who should own these records</p>

                         <div className="relative">
                           <input
                             type="text"
                             placeholder="Search teammates"
                             value={searchTeammateQuery}
                             onChange={e => setSearchTeammateQuery(e.target.value)}
                             className="w-full pl-8 pr-3 py-1.5 bg-white border border-slate-200 rounded-xl text-xs outline-none focus:border-blue-400 font-medium text-slate-800"
                           />
                           <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                         </div>

                         <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                           {team
                             .filter(m => (m.business_name || m.full_name || 'Teammate').toLowerCase().includes(searchTeammateQuery.toLowerCase()))
                             .map(member => (
                               <label key={member.id} className={`flex items-center gap-2 text-xs py-2 px-2.5 rounded-xl border cursor-pointer transition-all ${
                                 targetTransferAgentId === member.id 
                                   ? 'bg-blue-50 border-blue-300 text-blue-900 font-extrabold shadow-xs' 
                                   : 'bg-white border-slate-200/60 text-slate-700 font-bold hover:bg-slate-100'
                               }`}>
                                 <input
                                   type="radio"
                                   name="targetTeammate"
                                   value={member.id}
                                   checked={targetTransferAgentId === member.id}
                                   onChange={() => setTargetTransferAgentId(member.id)}
                                   className="text-blue-600 focus:ring-blue-500"
                                 />
                                 <span className="truncate">{member.business_name || member.full_name || 'Teammate'}</span>
                               </label>
                             ))}
                         </div>

                         {/* Options Checkboxes */}
                         <div className="pt-3 border-t border-slate-200/80 space-y-2 text-xs font-bold text-slate-700">
                           <label className="flex items-center gap-2 cursor-pointer hover:text-slate-900">
                             <input
                               type="checkbox"
                               checked={deleteHistoryOnTransfer}
                               onChange={e => setDeleteHistoryOnTransfer(e.target.checked)}
                               className="rounded text-blue-600 focus:ring-blue-500 w-4 h-4 cursor-pointer"
                             />
                             <span>
                                Hide earlier history from the teammate
                                <span className="block font-medium text-[11px] text-slate-500 leading-snug mt-0.5">
                                  Nothing is deleted. You and other admins keep the full history, and the lead&apos;s source stays visible to everyone.
                                </span>
                              </span>
                           </label>
                           <label className="flex items-center gap-2 cursor-pointer hover:text-slate-900">
                             <input
                               type="checkbox"
                               checked={transferWithScheduledActions}
                               onChange={e => setTransferWithScheduledActions(e.target.checked)}
                               className="rounded text-blue-600 focus:ring-blue-500 w-4 h-4 cursor-pointer"
                             />
                             <span>
                                Transfer pending actions to the teammate
                                <span className="block font-medium text-[11px] text-slate-500 leading-snug mt-0.5">
                                  Uncheck to keep scheduled follow-ups visible to admins only. They are never deleted.
                                </span>
                              </span>
                           </label>
                         </div>

                       </div>
                     </div>
                   </div>
                 ) : (
                   <div className="space-y-4">
                     <h4 className="text-base font-extrabold text-slate-900 text-rose-600">Delete Selected Leads Permanently</h4>
                     <p className="text-xs text-slate-500 font-medium">Are you sure you want to delete {selectedLeadIds.length} selected lead(s)? This action cannot be undone.</p>
                   </div>
                 )}
               </div>

             </div>

             {/* Modal Footer */}
             <div className="p-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
               <button
                 onClick={() => setIsBulkActionsModalOpen(false)}
                 className="px-4 py-2 bg-white border border-slate-200 text-slate-700 rounded-xl text-xs font-extrabold hover:bg-slate-100 transition-colors"
               >
                 Cancel
               </button>

               {activeBulkTab === 'transfer' ? (
                 <button
                   disabled={!targetTransferAgentId || isTransferring}
                   onClick={handleExecuteBulkTransfer}
                   className="px-6 py-2 bg-blue-600 text-white rounded-xl text-xs font-black hover:bg-blue-700 transition-colors disabled:opacity-50 flex items-center gap-2 shadow-md shadow-blue-600/20"
                 >
                   {isTransferring ? (
                     <>
                       <Loader2 size={14} className="animate-spin" />
                       <span>Transferring...</span>
                     </>
                   ) : (
                     <span>Proceed</span>
                   )}
                 </button>
               ) : (
                 <button
                   onClick={async () => {
                     if (confirm(`Delete ${selectedLeadIds.length} lead(s)?`)) {
                       await handleDeleteSelectedLeads();
                       setIsBulkActionsModalOpen(false);
                     }
                   }}
                   className="px-6 py-2 bg-rose-600 text-white rounded-xl text-xs font-black hover:bg-rose-700 transition-colors shadow-md shadow-rose-600/20"
                 >
                   Delete {selectedLeadIds.length} Leads
                 </button>
               )}
             </div>

           </div>
         </div>
       )}
        {/* FILTERED BULK TRANSFER MODAL */}
        {isFilteredBulkTransferModalOpen && (
          <div className="fixed inset-0 z-[999999] bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-200" onClick={() => setIsFilteredBulkTransferModalOpen(false)}>
            <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-3xl overflow-hidden animate-in zoom-in-95 duration-200 flex flex-col max-h-[90vh]" onClick={e => e.stopPropagation()}>
              
              {/* Header */}
              <div className="p-5 border-b border-slate-100 bg-gradient-to-r from-slate-900 via-indigo-950 to-purple-950 text-white flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-2xl bg-white/10 text-purple-300 backdrop-blur-xs border border-white/10">
                    <ArrowRightLeft size={22} />
                  </div>
                  <div>
                    <h3 className="text-base sm:text-lg font-black tracking-tight flex items-center gap-2">
                      Filtered Bulk Lead Transfer
                    </h3>
                    <p className="text-xs text-slate-300 font-medium">Reassign leads in bulk based on owner, stage, DNP status, date, campaign & form</p>
                  </div>
                </div>
                <button onClick={() => setIsFilteredBulkTransferModalOpen(false)} className="p-2 rounded-xl bg-white/10 text-slate-300 hover:text-white hover:bg-white/20 transition-colors">
                  <X size={18} />
                </button>
              </div>

              {/* Body */}
              <div className="p-6 overflow-y-auto space-y-6 flex-1">
                
                {/* Step 1: Filter Criteria */}
                <div>
                  <h4 className="text-xs font-black uppercase text-indigo-600 tracking-wider mb-3 flex items-center gap-1.5">
                    <Filter size={14} /> 1. Select Filter Criteria (Source Leads)
                  </h4>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                    
                    {/* From Agent Filter (searchable, MULTI-select) */}
                    <div>
                      <label className="block text-[11px] font-extrabold text-slate-700 mb-1">From Owner / Agent</label>
                      <SearchableSelect
                        multiple
                        multiValue={filteredTransferFromIds.filter((id) => id && id !== 'ALL')}
                        onMultiChange={(ids) => {
                          // An empty selection means "every source", which is what the All row means;
                          // storing ['ALL'] keeps the request payload identical to before.
                          setFilteredTransferFromIds(ids.length ? ids : ['ALL'])
                        }}
                        value={'ALL'}
                        onChange={() => {}}
                        allLabel="🌐 All Team Members"
                        searchPlaceholder="Search team members..."
                        placeholder="All Team Members"
                        emptyText="No team member found"
                        options={[
                          { value: 'UNASSIGNED', label: '👤 Unassigned Only' },
                          ...team.map(m => ({
                            value: m.id as string,
                            label: `👤 ${m.business_name || m.full_name || m.email || 'Team Member'}`,
                          })),
                        ]}
                        buttonClassName="bg-slate-50 border border-slate-200 text-slate-800 hover:bg-slate-100/70 focus:ring-4 focus:ring-indigo-500/20"
                      />
                      {filteredTransferFromIds.filter((id) => id && id !== 'ALL').length > 1 && (
                        <p className="text-[10px] font-bold text-indigo-600 mt-1">
                          {filteredTransferFromIds.filter((id) => id && id !== 'ALL').length} sources selected
                        </p>
                      )}
                    </div>

                    {/* Pipeline Stage Filter (searchable, MULTI-select) */}
                    <div>
                      <label className="block text-[11px] font-extrabold text-slate-700 mb-1">Pipeline Stage</label>
                      <SearchableSelect
                        multiple
                        multiValue={filteredTransferStage}
                        onMultiChange={(stages) => setFilteredTransferStage(stages)}
                        value={'ALL'}
                        onChange={() => {}}
                        allLabel="ALL Stages"
                        searchPlaceholder="Search stages..."
                        placeholder="ALL Stages"
                        emptyText="No stage found"
                        options={STAGES.filter(s => s !== 'All Leads').map(stage => ({ value: stage, label: stage }))}
                        buttonClassName="bg-slate-50 border border-slate-200 text-slate-800 hover:bg-slate-100/70 focus:ring-4 focus:ring-indigo-500/20"
                      />
                      {filteredTransferStage.length > 1 && (
                        <p className="text-[10px] font-bold text-indigo-600 mt-1">
                          {filteredTransferStage.length} stages selected
                        </p>
                      )}
                    </div>

                    {/* DNP / Call Status Filter */}
                    <div>
                      <label className="block text-[11px] font-extrabold text-slate-700 mb-1">DNP / Call Status</label>
                      <select
                        value={filteredTransferDnp}
                        onChange={(e) => setFilteredTransferDnp(e.target.value)}
                        className="w-full bg-slate-50 border border-slate-200 text-slate-800 text-xs font-bold rounded-xl py-2.5 px-3 outline-none focus:border-indigo-500"
                      >
                        <option value="ALL">All Leads (No DNP Filter)</option>
                        <option value="DNP_ONLY">⚠️ DNP Leads Only</option>
                        <option value="NO_DNP">✅ Clean Leads (No DNP)</option>
                        <option value="NO_CALLS">📞 No Calls Attempted Yet</option>
                      </select>
                    </div>

                    {/* Date Range Filter */}
                    <div>
                      <label className="block text-[11px] font-extrabold text-slate-700 mb-1">Date Created</label>
                      <select
                        value={filteredTransferDateRange}
                        onChange={(e) => setFilteredTransferDateRange(e.target.value)}
                        className="w-full bg-slate-50 border border-slate-200 text-slate-800 text-xs font-bold rounded-xl py-2.5 px-3 outline-none focus:border-indigo-500"
                      >
                        <option value="ALL">All Time</option>
                        <option value="TODAY">📅 Created Today</option>
                        <option value="LAST_7_DAYS">⚡ Last 7 Days</option>
                        <option value="LAST_30_DAYS">🗓️ Last 30 Days</option>
                      </select>
                    </div>

                    {/* Campaign Filter (searchable, MULTI-select) */}
                    <div>
                      <label className="block text-[11px] font-extrabold text-slate-700 mb-1">Campaign</label>
                      <SearchableSelect
                        multiple
                        multiValue={filteredTransferCampaign}
                        onMultiChange={(campaigns) => setFilteredTransferCampaign(campaigns)}
                        value={'ALL'}
                        onChange={() => {}}
                        allLabel={`All Campaigns (${transferCampaignOptions.length})`}
                        searchPlaceholder="Search campaigns..."
                        placeholder="All Campaigns"
                        emptyText="No campaign found"
                        options={transferCampaignOptions}
                        buttonClassName="bg-slate-50 border border-slate-200 text-slate-800 hover:bg-slate-100/70 focus:ring-4 focus:ring-indigo-500/20"
                      />
                      {filteredTransferCampaign.length > 1 && (
                        <p className="text-[10px] font-bold text-indigo-600 mt-1">
                          {filteredTransferCampaign.length} campaigns selected
                        </p>
                      )}
                    </div>

                    {/* Form Filter (searchable, MULTI-select) */}
                    <div>
                      <label className="block text-[11px] font-extrabold text-slate-700 mb-1">Lead Form</label>
                      <SearchableSelect
                        multiple
                        multiValue={filteredTransferForm}
                        onMultiChange={(forms) => setFilteredTransferForm(forms)}
                        value={'ALL'}
                        onChange={() => {}}
                        allLabel={`All Forms (${transferFormOptions.length})`}
                        searchPlaceholder="Search lead forms..."
                        placeholder="All Forms"
                        emptyText="No lead form found"
                        options={transferFormOptions}
                        buttonClassName="bg-slate-50 border border-slate-200 text-slate-800 hover:bg-slate-100/70 focus:ring-4 focus:ring-indigo-500/20"
                      />
                      {filteredTransferForm.length > 1 && (
                        <p className="text-[10px] font-bold text-indigo-600 mt-1">
                          {filteredTransferForm.length} forms selected
                        </p>
                      )}
                    </div>

                  </div>
                </div>

                {/* Step 2: Target Assignee */}
                <div className="pt-4 border-t border-slate-100">
                  <h4 className="text-xs font-black uppercase text-indigo-600 tracking-wider mb-3 flex items-center gap-1.5">
                    <UserPlus size={14} /> 2. Select Target Team Member (Assign To)
                  </h4>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-[11px] font-extrabold text-slate-700 mb-1">Assign Leads To</label>
                      <SearchableSelect
                        value={filteredTransferTargetAgentId}
                        onChange={setFilteredTransferTargetAgentId}
                        placeholder="-- Choose Target Team Member --"
                        searchPlaceholder="Search team members..."
                        emptyText="No team member found"
                        options={team.map(m => ({
                          value: m.id as string,
                          label: `👤 ${m.business_name || m.full_name || m.email || 'Team Member'}`,
                        }))}
                        buttonClassName="bg-indigo-50/60 border border-indigo-200 text-indigo-950 hover:bg-indigo-100/60 focus:ring-4 focus:ring-indigo-500/20 font-extrabold"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-extrabold text-slate-700 mb-1">Max Count / Limit (Optional)</label>
                      <input
                        type="number"
                        placeholder="Leave blank for ALL matching leads"
                        value={filteredTransferMaxLimit}
                        onChange={(e) => setFilteredTransferMaxLimit(e.target.value)}
                        className="w-full bg-slate-50 border border-slate-200 text-slate-800 text-xs font-bold rounded-xl py-2.5 px-3 outline-none focus:border-indigo-500"
                      />
                    </div>
                  </div>

                  {/* Additional Transfer Options */}
                  <div className="mt-4 flex flex-wrap items-center gap-4 text-xs font-bold text-slate-700 bg-slate-50 p-3 rounded-2xl border border-slate-200/80">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={filteredTransferKeepActions}
                        onChange={(e) => setFilteredTransferKeepActions(e.target.checked)}
                        className="rounded text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer"
                      />
                      <span>Keep scheduled next actions / followups intact</span>
                    </label>

                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={filteredTransferDeleteHistory}
                        onChange={(e) => setFilteredTransferDeleteHistory(e.target.checked)}
                        className="rounded text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer"
                      />
                      <span>Reset lead history & start the lead fresh</span>
                    </label>

                    {/* Flexibility the transfer modal was missing: where the lead lands, and whether the receiving
                        agent inherits someone else'''s spent call budget. Both only apply when the history is reset. */}
                    {filteredTransferDeleteHistory && (
                      <>
                        <label className="flex items-center gap-2">
                          <span className="text-slate-500">Land in stage</span>
                          <select
                            value={filteredTransferTargetStage}
                            onChange={(e) => setFilteredTransferTargetStage(e.target.value)}
                            className="bg-white border border-slate-300 rounded-xl px-2.5 py-1.5 text-xs font-bold text-slate-800 focus:ring-2 focus:ring-indigo-500 outline-none cursor-pointer"
                          >
                            {STAGES.map((stage: string) => (
                              <option key={stage} value={stage}>{stage}</option>
                            ))}
                          </select>
                        </label>

                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={filteredTransferResetAttempts}
                            onChange={(e) => setFilteredTransferResetAttempts(e.target.checked)}
                            className="rounded text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer"
                          />
                          <span>Also reset call attempts & follow-up counters</span>
                        </label>
                      </>
                    )}
                  </div>
                </div>

                {/* Real-time Summary Box */}
                <div className="bg-gradient-to-r from-indigo-50 via-purple-50 to-blue-50 border border-indigo-200/90 p-4 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-xs">
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-[10px] font-black text-indigo-600 uppercase tracking-wider block">Transfer Action Summary</span>
                      {isLoadingPreview ? (
                        <span className="inline-flex items-center gap-1 text-[10px] font-extrabold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full animate-pulse">
                          <Loader2 size={10} className="animate-spin" /> Calculating count...
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[10px] font-black text-emerald-800 bg-emerald-100 px-2.5 py-0.5 rounded-full border border-emerald-200 shadow-2xs">
                          ⚡ {previewCount !== null ? previewCount.toLocaleString() : 0} Matching Leads Found
                        </span>
                      )}
                    </div>
                    <p className="text-xs font-bold text-slate-800 leading-relaxed">
                      Reassigning <span className="font-extrabold text-emerald-700 bg-emerald-100/80 px-1.5 py-0.5 rounded">{previewCount !== null ? previewCount.toLocaleString() : 0} leads</span> from <span className="font-extrabold text-indigo-700">
                        {(() => {
                          // The source side is a selection now, so the sentence has to say which
                          // one(s) — naming only the first would be wrong the moment two are picked.
                          const picked = filteredTransferFromIds.filter((id) => id && id !== 'ALL');
                          if (picked.length === 0) return 'All Team Members';
                          if (picked.length === 1) {
                            return picked[0] === 'UNASSIGNED'
                              ? 'Unassigned Only'
                              : team.find((t) => t.id === picked[0])?.business_name || 'Selected Agent';
                          }
                          const names = picked
                            .slice(0, 2)
                            .map((id) => (id === 'UNASSIGNED' ? 'Unassigned' : team.find((t) => t.id === id)?.business_name || 'Agent'))
                            .join(', ');
                          return `${picked.length} sources (${names}${picked.length > 2 ? '…' : ''})`;
                        })()}
                      </span> to <span className="font-extrabold text-purple-700">
                        {team.find(t=>t.id===filteredTransferTargetAgentId)?.business_name || 'Target Agent'}
                      </span>
                    </p>
                  </div>
                  <div className="shrink-0 self-end sm:self-center">
                    <div className="bg-indigo-600 text-white px-3.5 py-1.5 rounded-xl text-xs font-black shadow-sm flex items-center gap-1.5">
                      <Users size={13} />
                      <span>{previewCount !== null ? previewCount.toLocaleString() : 0} Leads</span>
                    </div>
                  </div>
                </div>

              </div>

              {/* Footer */}
              <div className="p-4 border-t border-slate-100 bg-slate-50 flex items-center justify-between">
                <button
                  onClick={() => setIsFilteredBulkTransferModalOpen(false)}
                  className="px-5 py-2.5 bg-white border border-slate-200 text-slate-700 rounded-xl text-xs font-extrabold hover:bg-slate-100 transition-colors"
                >
                  Cancel
                </button>

                <button
                  disabled={!filteredTransferTargetAgentId || isExecutingFilteredTransfer || isLoadingPreview || previewCount === 0}
                  onClick={handleExecuteFilteredBulkTransfer}
                  className="px-7 py-2.5 bg-gradient-to-r from-indigo-600 to-purple-600 text-white rounded-xl text-xs font-black hover:from-indigo-700 hover:to-purple-700 transition-all disabled:opacity-50 flex items-center gap-2 shadow-lg shadow-indigo-600/20 cursor-pointer"
                >
                  {isExecutingFilteredTransfer ? (
                    <>
                      <Loader2 size={15} className="animate-spin" />
                      <span>Transferring Leads...</span>
                    </>
                  ) : (
                    <>
                      <ArrowRightLeft size={15} />
                      <span>Execute Bulk Transfer ({previewCount !== null ? previewCount.toLocaleString() : 0} Leads)</span>
                    </>
                  )}
                </button>
              </div>

            </div>
          </div>
        )}

        {/* FULL LAST REMARK MODAL */}
        {fullRemarkModal && (
            <div className="fixed inset-0 z-[999999] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150" onClick={() => setFullRemarkModal(null)}>
                <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-lg overflow-hidden animate-in zoom-in-95 duration-200" onClick={e => e.stopPropagation()}>
                    <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50/80">
                        <div className="flex items-center gap-3">
                            <span className="p-2.5 rounded-2xl bg-blue-100 text-blue-700 font-bold text-lg">📝</span>
                            <div>
                                <h3 className="text-base font-extrabold text-slate-900">{fullRemarkModal.leadName}</h3>
                                {fullRemarkModal.attemptDate ? (
                                    <p className="text-xs font-bold text-blue-600 flex items-center gap-1 mt-0.5">
                                        <Clock size={13} />
                                        <span>Last Attempt: {fullRemarkModal.attemptDate.toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })}</span>
                                    </p>
                                ) : (
                                    <p className="text-xs font-semibold text-slate-400 mt-0.5">Last Remark Details</p>
                                )}
                            </div>
                        </div>
                        <button
                            onClick={() => setFullRemarkModal(null)}
                            className="p-2 rounded-xl bg-slate-200/60 text-slate-600 hover:bg-slate-200 transition-colors cursor-pointer"
                        >
                            <X size={16} />
                        </button>
                    </div>
                    <div className="p-6 max-h-[60vh] overflow-y-auto">
                        <div className="bg-slate-50 border border-slate-200/80 p-4 rounded-2xl">
                            <span className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider block mb-1">Full Remark Text</span>
                            <p className="text-sm font-semibold text-slate-800 leading-relaxed whitespace-pre-wrap">
                                {formatIsoDatesInText(fullRemarkModal.remark)}
                            </p>
                        </div>
                    </div>
                    <div className="p-4 border-t border-slate-100 bg-slate-50/50 flex justify-end">
                        <button
                            onClick={() => setFullRemarkModal(null)}
                            className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl transition-all shadow-sm cursor-pointer"
                        >
                            Close
                        </button>
                    </div>
                </div>
            </div>
        )}

        {/* DOWNLOAD LEADS MODAL */}
        <DownloadLeadsModal
          isOpen={isDownloadLeadsModalOpen}
          onClose={() => setIsDownloadLeadsModalOpen(false)}
          leads={leads}
          team={team}
          campaigns={campaigns}
          customStages={customStages}
          getLeadCampaignName={getLeadCampaignName}
          initialFilters={{
            searchQuery,
            selectedSpecificStage,
            selectedAgentFilter,
            selectedDateRange,
            crmCustomDate,
            crmStartDate,
            crmEndDate,
            selectedCampaign: selectedCampaigns,
            selectedForm,
            selectedDnpFilter,
            selectedNextActionFilter,
            selectedNextActionType
          }}
          // The exporter filters its own copy of the data, so "same filter as the
          // CRM" was never actually true. Handing it the already-filtered rows is
          // the only way the download matches what is on screen.
          currentViewLeads={filteredLeads}
        />

        {/* ROBUST CSV IMPORT MAPPING MODAL */}
        <CsvImportModal
          isOpen={isCsvImportModalOpen}
          onClose={() => setIsCsvImportModalOpen(false)}
          headers={csvImportHeaders}
          rows={csvImportRows}
          fileName={csvImportFileName}
          effectiveUserId={(targetUserId || userId) || ''}
          existingLeads={leads}
          onSuccess={async () => {
            await fetchLeads(true)
          }}
        />

        {/* IN-APP SOFTPHONE VOIP CALLING MODAL */}
        <VoipCallingModal
          isOpen={!!voipModalData?.isOpen}
          recipientPhone={voipModalData?.phone || ''}
          recipientName={voipModalData?.name}
          leadId={voipModalData?.leadId}
          profileId={userId || undefined}
          onClose={() => setVoipModalData(null)}
          onCallFinished={() => fetchLeads()}
        />

        {/* LEAD DETAIL, AS A MODAL.
            This is the SAME component the /dashboard/crm/[id] route renders — 3,800 lines of call
            logging, follow-ups, WhatsApp templates and sibling paging, reused rather than
            reimplemented. The context is the only difference: it supplies the id (the URL has no
            [id] segment here) and turns the workspace's own back/next/prev buttons into modal state
            changes, so paging between leads stays inside the modal and back returns you to the
            pipeline exactly where you left it.
            `key` remounts the workspace per lead, so nothing from the previous lead's state
            survives into the next one. z-[130] creates a stacking context above the app chrome;
            the workspace's own dialogs keep their own layering inside it. */}
        {modalLeadId && (
          <LeadModalProvider
            value={{
              leadId: modalLeadId,
              openLead: (nextId: string) => setModalLeadId(nextId),
              // Refetch on close: everything edited inside the workspace (stage, follow-up, call
              // outcome) has to show in the list behind it, which — unlike a page navigation — was
              // never unmounted and would otherwise still be holding stale rows.
              closeLead: () => {
                setModalLeadId(null)
                fetchLeads()
              },
            }}
          >
            <div className="fixed inset-0 z-[130] bg-[#F8FAFC] overflow-y-auto overscroll-contain">
              {/* An escape hatch that does not depend on the workspace rendering successfully. */}
              <button
                onClick={() => setModalLeadId(null)}
                aria-label="Close lead"
                className="fixed top-3 right-3 z-[140] p-2 rounded-full bg-white/90 backdrop-blur border border-slate-200 text-slate-600 shadow-sm hover:bg-white transition-colors"
              >
                <X size={16} />
              </button>
              <LeadProfilePage key={modalLeadId} />
            </div>
          </LeadModalProvider>
        )}
        </div>
      </div>
    )
  }

export default function CRMPage() {
  return (
    <CRMErrorBoundary fallbackTitle="CRM Pipeline Workspace">
      <CRMPageContent />
    </CRMErrorBoundary>
  )
}
