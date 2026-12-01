'use client'

import { useState, useEffect, useMemo, Suspense } from 'react'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import { ArrowLeft, Clock, MessageCircle, CheckCircle2, RefreshCw, Send, Phone, UserPlus, X, ChevronDown, Loader2, History, ChevronLeft, ChevronRight, Target, Sparkles, Building2, Users, PhoneOff, PhoneCall, Pencil, Check, Edit2, Download } from 'lucide-react'
import { createClient } from '@/utils/supabase/client'
import { toast } from 'sonner'
import WhatsAppTemplateMediaPicker from '@/components/WhatsAppTemplateMediaPicker'
import WhatsAppLivePreview from '@/components/WhatsAppLivePreview'
import CallFeedbackModal from '@/components/CallFeedbackModal'
import UpdateFollowupModal from '@/components/UpdateFollowupModal'
import LeadScoreBadge from '@/components/LeadScoreBadge'
import { useLeadModal } from '../lead-modal'
import { isHistoryRestrictedForViewer, arePendingActionsHiddenFromViewer } from '@/utils/lead-visibility'
import { normalizeQualifyingQuestion, parseCustomFields } from '@/utils/lead-scoring'
import { defaultQualifyingQuestions } from '@/lib/automation/qualifying-questions'
import { getPropertyDisplayLabel } from '@/utils/property-helper'
import { getLeadFollowupCount, getLeadReopenCount } from '@/utils/lead-helpers'
import { openPhoneDialer } from '@/utils/dialer'
import { categorizeLeadStage } from '@/utils/pipeline-stages'
import CRMErrorBoundary from '@/components/CRMErrorBoundary'
import VoipCallingModal from '@/components/VoipCallingModal'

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
  'Appointment Booked'
]

const INTERNAL_SYSTEM_KEYS = new Set([
  // Contact identifiers (already in lead header)
  'full_name', 'name', 'first_name', 'last_name',
  'whatsapp_number', 'phone_number', 'phone', 'mobile', 'contact', 'tel',
  'email', 'email_address',

  // Ad & Campaign attribution metadata
  'meta_ad_origin', 'ad_id', 'ad_name', 'adset_id', 'adset_name',
  'campaign_id', 'campaign_name', 'form_id', 'form_name',
  'is_instant_form', 'all_facebook_lead_ids', 'inbox_url', 'page_id', 'page_name', 'pixel_id',

  // Scoring & AI metadata
  'score_breakdown', 'lead_score', 'lead_tier', 'score_updated_at',
  'awaiting_lead_name', 'qualification_completed', 'is_qualified',
  'voice_campaign_id', 'form_answers', 'history_visible_from',

  // Reopen & DNP tracking
  'dnp_count', 'last_reopened_at', 'last_reopened_source',
  'reopened_count', 'reopened_sources', 'last_call_dnp',

  // Followup & CRM Action metadata
  'last_remark', 'last_followup_remark', 'last_followup_at', 'last_followup_type',
  'next_action_date', 'next_action_type', 'next_action_remarks', 'next_action_remark', 'next_remarks',
  'remind_me', 'has_visited', 'visited', 'allow_after_hours', 'calling_enabled',
  'pipeline_stage', 'status',

  // System & database properties
  'id', 'user_id', 'assigned_to', 'created_at', 'updated_at', 'property_id'
])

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

function cleanTranscript(transcript: any[]) {
    if (!Array.isArray(transcript)) return []
    const merged: any[] = []
    let current: any = null
    for (const item of transcript) {
        if (!item || !item.message) continue
        const msg = item.message.trim()
        const role = item.role
        if (!current) {
            current = { role, message: msg }
        } else if (current.role === role) {
            if (/^[.,!?;:]/.test(msg)) {
                current.message += msg
            } else {
                current.message += ' ' + msg
            }
        } else {
            merged.push(current)
            current = { role, message: msg }
        }
    }
    if (current) merged.push(current)
    return merged
}

function LeadProfilePageContent() {
    // Rendered as a route, the URL has the [id] segment and nothing else changes. Rendered inside
    // the CRM list's modal, the URL is still /dashboard/crm, so the id comes from the modal instead.
    const leadModal = useLeadModal()
    const routeParams = useParams()
    const id = (leadModal?.leadId ?? (routeParams as any)?.id) as string
    const router = useRouter()
    const searchParams = useSearchParams()
    const rawImp = searchParams ? searchParams.get('impersonate') : null
    const impersonateId = rawImp ? rawImp.trim().replace(/\s+/g, '-') : null
    const supabase = useMemo(() => createClient(), [])

    const [lead, setLead] = useState<any>(null)
    const [nextLeadId, setNextLeadId] = useState<string | null>(null)
    const [prevLeadId, setPrevLeadId] = useState<string | null>(null)
    const [isAddingCustomField, setIsAddingCustomField] = useState(false)
    const [newFieldKey, setNewFieldKey] = useState('')
    const [newFieldValue, setNewFieldValue] = useState('')
    const [leadHistory, setLeadHistory] = useState<any[]>([])
    const [currentUserRole, setCurrentUserRole] = useState<string>('admin')
    const [currentUserId, setCurrentUserId] = useState<string | null>(null)
    const [isTeamMember, setIsTeamMember] = useState(false)
    const [loading, setLoading] = useState(true)

    // Flow Questions & Name editing states
    const [flowQuestions, setFlowQuestions] = useState<any[]>([])
    const [linkedFlowName, setLinkedFlowName] = useState<string>('')
    const [isEditingFlowQuestions, setIsEditingFlowQuestions] = useState(false)
    const [isEditingName, setIsEditingName] = useState(false)
    const [nameInput, setNameInput] = useState('')
    const [isSavingName, setIsSavingName] = useState(false)
    // Notes are auto-saved while typing, so a note cannot be lost by navigating away.
    const [notesDraft, setNotesDraft] = useState('')
    const [notesSaveState, setNotesSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
    const [savingQuestionKey, setSavingQuestionKey] = useState<string | null>(null)

    const visibleLeadHistory = useMemo(() => {
        let base = [...leadHistory]
        const hasCallJson = base.some((item: any) => typeof item?.description === 'string' && item.description.startsWith('🎙️ CALL_JSON:'))
        if (!hasCallJson && (lead?.voice_call_summary || lead?.summary)) {
            const sumText = lead.voice_call_summary || lead.summary
            base.unshift({
                id: `synthetic_voice_call_${lead.id}`,
                lead_id: lead.id,
                action_type: 'REMARK',
                actor_name: 'Nobogent AI Voice',
                created_at: lead.voice_call_scheduled_at || lead.created_at || new Date().toISOString(),
                description: `🎙️ CALL_JSON:${JSON.stringify({
                    summary: sumText,
                    recording_url: lead.voice_recording_url || null,
                    transcript: lead.voice_call_transcript || []
                })}`
            })
        }

        const cutoff = lead?.custom_fields?.history_visible_from
        if (cutoff && isHistoryRestrictedForViewer(currentUserRole)) {
            const cutoffDate = new Date(cutoff)
            if (!isNaN(cutoffDate.getTime())) {
                return base.filter(item => {
                    const isSystem = item.action_type === 'REOPENED' || 
                                     item.action_type === 'LEAD_CREATED' || 
                                     item.action_type === 'SYSTEM' || 
                                     (typeof item.description === 'string' && (item.description.includes('Lead Source :') || item.description.includes('Facebook Ad Submission') || item.description.includes('Source Details :')))
                    if (isSystem) return true
                    const itemDate = item.created_at ? new Date(item.created_at) : null
                    return itemDate && !isNaN(itemDate.getTime()) ? itemDate >= cutoffDate : true
                })
            }
        }
        return base
    }, [leadHistory, lead?.custom_fields?.history_visible_from, lead?.voice_call_summary, lead?.summary, lead?.voice_recording_url, lead?.voice_call_transcript, currentUserRole, isTeamMember])
    const [remarkInput, setRemarkInput] = useState('')
    const [reminderDate, setReminderDate] = useState('')
    const [pixels, setPixels] = useState<any[]>([])
    const [isLoadingPixels, setIsLoadingPixels] = useState(false)
    const [isCalling, setIsCalling] = useState(false)
    const [isCallingVoip, setIsCallingVoip] = useState(false)
    const [isVoipModalOpen, setIsVoipModalOpen] = useState(false)
    const [showTranscript, setShowTranscript] = useState(true)

    // Collapsible Section States (Voice & Qualification open by default)
    const [isMetaOriginOpen, setIsMetaOriginOpen] = useState(false)
    const [isVoiceDetailsOpen, setIsVoiceDetailsOpen] = useState(true)
    const [isQualificationOpen, setIsQualificationOpen] = useState(true)

    const effectiveRecordingUrl = useMemo(() => {
        if (lead?.voice_recording_url) return lead.voice_recording_url
        if (leadHistory && leadHistory.length > 0) {
            const item = leadHistory.find((h: any) => typeof h?.description === 'string' && h.description.startsWith('🎙️ CALL_JSON:'))
            if (item) {
                try {
                    const parsed = JSON.parse(item.description.replace('🎙️ CALL_JSON:', '').trim())
                    if (parsed.recording_url) return parsed.recording_url
                } catch (e) {}
            }
        }
        return null
    }, [lead?.voice_recording_url, leadHistory])

    const effectiveTranscript = useMemo(() => {
        if (lead?.voice_call_transcript) {
            if (Array.isArray(lead.voice_call_transcript) && lead.voice_call_transcript.length > 0) {
                return lead.voice_call_transcript
            }
            if (typeof lead.voice_call_transcript === 'string') {
                try {
                    const parsed = JSON.parse(lead.voice_call_transcript)
                    if (Array.isArray(parsed) && parsed.length > 0) return parsed
                } catch (e) {}
            }
        }
        if (leadHistory && leadHistory.length > 0) {
            const item = leadHistory.find((h: any) => typeof h?.description === 'string' && h.description.startsWith('🎙️ CALL_JSON:'))
            if (item) {
                try {
                    const parsed = JSON.parse(item.description.replace('🎙️ CALL_JSON:', '').trim())
                    if (Array.isArray(parsed.transcript) && parsed.transcript.length > 0) {
                        return parsed.transcript
                    }
                } catch (e) {}
            }
        }
        return []
    }, [lead?.voice_call_transcript, leadHistory])

    const effectiveSummary = useMemo(() => {
        if (lead?.voice_call_summary) return lead.voice_call_summary
        if (leadHistory && leadHistory.length > 0) {
            const item = leadHistory.find((h: any) => typeof h?.description === 'string' && h.description.startsWith('🎙️ CALL_JSON:'))
            if (item) {
                try {
                    const parsed = JSON.parse(item.description.replace('🎙️ CALL_JSON:', '').trim())
                    if (parsed.summary) return parsed.summary
                } catch (e) {}
            }
        }
        return null
    }, [lead?.voice_call_summary, leadHistory])

    // Call feedback & history states
    const [isFeedbackOpen, setIsFeedbackOpen] = useState(false)
    const [isUpdateFollowupOpen, setIsUpdateFollowupOpen] = useState(false)
    const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false)
    const [selectedHistoryCall, setSelectedHistoryCall] = useState<any>(null)
    const [isAllHistoryModalOpen, setIsAllHistoryModalOpen] = useState(false)
    const [activeMediaModal, setActiveMediaModal] = useState<any>(null)

    // WhatsApp template states
    const [isSendTemplateOpen, setIsSendTemplateOpen] = useState(false)
    const [approvedTemplates, setApprovedTemplates] = useState<any[]>([])
    const [selectedTemplateName, setSelectedTemplateName] = useState('')
    const [selectedTemplateBody, setSelectedTemplateBody] = useState('')
    const [selectedTemplateLanguage, setSelectedTemplateLanguage] = useState('en_US')
    const [selectedHeaderFormat, setSelectedHeaderFormat] = useState<'IMAGE' | 'VIDEO' | 'DOCUMENT' | null>(null)
    const [selectedHeaderMediaUrl, setSelectedHeaderMediaUrl] = useState('')
    const [isSendingTemplate, setIsSendingTemplate] = useState(false)

    // Full WhatsApp conversation state in CRM
    const [activeSideTab, setActiveSideTab] = useState<'activity' | 'chat'>('activity')
    const [whatsappMessages, setWhatsappMessages] = useState<any[]>([])
    const [whatsappChat, setWhatsappChat] = useState<any>(null)
    const [directMsgText, setDirectMsgText] = useState('')
    const [isSendingDirectMsg, setIsSendingDirectMsg] = useState(false)

    const fixR2Url = (url: string) => {
        if (!url) return ''
        return url.replace('r2.dev/adrolls-storage/', 'r2.dev/')
    }
 
    // Editing schedule states
    const [isEditingBooking, setIsEditingBooking] = useState(false)
    const [tempBookingTime, setTempBookingTime] = useState('')
    const [isEditingCallback, setIsEditingCallback] = useState(false)
    const [tempCallbackTime, setTempCallbackTime] = useState('')
    const [templateVarMappings, setTemplateVarMappings] = useState<Record<string, { field: string; customVal: string }>>({})
    const [userBusinessName, setUserBusinessName] = useState('')
    const [campaignName, setCampaignName] = useState('')

    const getDetectedTemplateVars = (bodyText: string): number[] => {
        const matches = bodyText.match(/\{\{(\d+)\}\}/g) || []
        const parsed = matches.map((m: string) => parseInt(m.replace(/\D/g, '')))
        return Array.from<number>(new Set(parsed)).sort((a, b) => a - b)
    }

    useEffect(() => {
        if (id) {
            fetchLeadData()
        }
        supabase.auth.getUser().then(({ data: { user } }) => {
            if (user) {
                setCurrentUserId(user.id)
                supabase.from('profiles').select('role, parent_id, agency_id, business_name').eq('id', user.id).single().then(({ data }) => {
                    if (data) {
                        if (data.business_name) setUserBusinessName(data.business_name)
                        if (data.role) setCurrentUserRole(data.role)
                        if (data.role === 'agent' || data.role === 'team_member' || data.parent_id || data.agency_id) {
                            setIsTeamMember(true)
                        }
                    }
                })
            }
        })
    }, [id])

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
        if (isSendTemplateOpen) {
            fetchApprovedTemplates()
        }
    }, [isSendTemplateOpen])

    const handleSendTemplate = async () => {
        if (!selectedTemplateName) return alert("Please select a template")
        setIsSendingTemplate(true)

        const displayPhone = lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || '';
        if (!displayPhone) {
            setIsSendingTemplate(false)
            return alert("Lead does not have a phone number")
        }

        try {
            const detectedVars = getDetectedTemplateVars(selectedTemplateBody)
            const parameters = detectedVars.map(vNum => {
                const mapping = templateVarMappings[vNum.toString()] || { 
                    field: vNum === 1 ? 'name' : vNum === 2 ? 'property_title' : 'business_name', 
                    customVal: '' 
                }
                let val = ''
                if (mapping.field === 'custom') val = mapping.customVal || 'Valued Customer'
                else if (mapping.field === 'name') val = lead?.name || 'Valued Customer'
                else if (mapping.field === 'phone') val = lead?.phone || ''
                else if (mapping.field === 'email') val = lead?.email || ''
                else if (mapping.field === 'property_title') val = lead?.custom_fields?.property_title || 'Premium Property'
                else if (mapping.field === 'business_name') val = userBusinessName
                else val = mapping.field || 'Valued Customer'
                
                return { type: 'text', text: val }
            })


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
                // Build rich substituted body text for activity timeline context
                let substitutedBody = selectedTemplateBody
                parameters.forEach((param: any, idx: number) => {
                    substitutedBody = substitutedBody.replace(new RegExp(`\\\\{\\\\{${idx + 1}\\\\\}\\}`, 'g'), param.text || '')
                })

                const descPayload = {
                    template_name: selectedTemplateName,
                    body_text: substitutedBody,
                    header_media_url: selectedHeaderMediaUrl || null,
                    header_format: selectedHeaderFormat || null
                }
                const desc = `💬 WA_TEMPLATE:${JSON.stringify(descPayload)}`

                const newHist = { id: Date.now(), action_type: 'WHATSAPP_CHAT', description: desc, created_at: new Date().toISOString() }
                setLeadHistory([newHist, ...leadHistory])
                updateLocalCRMCacheWithHistory(newHist)

                await fetch('/api/crm/lead-action', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        leadId: id,
                        actionType: 'WHATSAPP_CHAT',
                        description: desc
                    })
                })

                setIsSendTemplateOpen(false)
                setSelectedTemplateName('')
                setSelectedTemplateBody('')
                setSelectedHeaderMediaUrl('')
                toast.success("WhatsApp template sent successfully! 🚀")
            } else {
                let errMsg = "Failed to send WhatsApp template."
                try {
                    const errData = await res.json()
                    if (errData && errData.error) {
                        errMsg = `Failed to send WhatsApp template: ${errData.error}`
                    }
                } catch (e) {}
                alert(errMsg)
            }
        } catch (err) {
            console.error("Error sending template:", err)
            alert("An error occurred while sending the WhatsApp template.")
        } finally {
            setIsSendingTemplate(false)
        }
    }

    useEffect(() => {
        if (lead?.user_id) {
            fetchPixelsForLead(lead.user_id)
        }
    }, [lead?.user_id])

    const fetchPixelsForLead = async (ownerUserId: string) => {
        setIsLoadingPixels(true)
        try {
            const { data: { user } } = await supabase.auth.getUser()
            if (user) {
                const { data: myProf } = await supabase.from('profiles').select('role, parent_id, agency_id').eq('id', user.id).single()
                if (myProf) {
                    setIsTeamMember(!!(myProf.parent_id || myProf.agency_id || myProf.role === 'team_member'))
                }
            }
            const { data: profile } = await supabase.from('profiles').select('ad_account_id').eq('id', ownerUserId).single()
            if (profile?.ad_account_id) {
                const res = await fetch('/api/facebook/pixels', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ adAccountId: profile.ad_account_id, impersonateId })
                })
                const data = await res.json()
                if (data.pixels) {
                    setPixels(data.pixels)
                }
            }
        } catch (e) {
            console.error("Failed to fetch pixels for lead:", e)
        } finally {
            setIsLoadingPixels(false)
        }
    }

    // Realtime subscription to reflect bookings/updates instantly
    useEffect(() => {
        if (!id) return

        const channel = supabase.channel(`lead_detail_${id}`)
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'leads', filter: `id=eq.${id}` }, (payload) => {
                const updatedLead = payload.new;
                updatedLead.custom_fields = parseCustomFields(updatedLead.custom_fields);
                setLead(updatedLead)
                updateLocalCRMCache(updatedLead)
                fetchLeadHistory()
            })
            .subscribe()

        return () => {
            supabase.removeChannel(channel)
        }
    }, [id, supabase])

    // Polling fallback to check status when a call is in progress
    useEffect(() => {
        if (!id || lead?.voice_call_status !== 'calling') return

        const interval = setInterval(async () => {
            const { data } = await supabase
                .from('leads')
                .select('*')
                .eq('id', id)
                .single()

            if (data && data.voice_call_status !== 'calling') {
                data.custom_fields = parseCustomFields(data.custom_fields);
                setLead(data)
                updateLocalCRMCache(data)
                fetchLeadHistory()
            }
        }, 4000)

        return () => clearInterval(interval)
    }, [id, lead?.voice_call_status, supabase])

    const fetchNextLeadId = async (currentLead: any) => {
        try {
            const { data: { user } } = await supabase.auth.getUser()
            if (!user) return

            const { data: profile } = await supabase
                .from('profiles')
                .select('role')
                .eq('id', user.id)
                .single()

            const currentRole = profile?.role || 'admin'

            let agencyIds: string[] = []
            if (currentRole === 'agency') {
                const urlParams = new URLSearchParams(window.location.search)
                const impId = urlParams.get('impersonate')
                if (!impId) {
                    const { data: clientIds } = await supabase.from('profiles').select('id').eq('agency_id', user.id)
                    agencyIds = [user.id, ...(clientIds?.map((c: any) => c.id) || [])]
                }
            }

            const applyFilters = (q: any) => {
                let temp = q.eq('pipeline_stage', currentLead.pipeline_stage)
                if (currentRole === 'super_admin') {
                    return temp.eq('user_id', currentLead.user_id)
                } else if (currentRole === 'agency') {
                    const urlParams = new URLSearchParams(window.location.search)
                    const impId = urlParams.get('impersonate')
                    if (impId) {
                        return temp.eq('user_id', impId)
                    } else {
                        return temp.in('user_id', agencyIds)
                    }
                } else if (currentRole === 'admin' || currentRole === 'client') {
                    return temp.eq('user_id', currentLead.user_id)
                } else {
                    return temp.eq('assigned_to', user.id)
                }
            }

            // 1. Next Lead query (older than currentLead)
            let nextQ = supabase.from('leads').select('id').lt('created_at', currentLead.created_at)
            nextQ = applyFilters(nextQ)
            const { data: nextData } = await nextQ.order('created_at', { ascending: false }).limit(1)

            if (nextData && nextData.length > 0) {
                setNextLeadId(nextData[0].id)
            } else {
                // Wrap around to newest lead
                let wrapNextQ = supabase.from('leads').select('id')
                wrapNextQ = applyFilters(wrapNextQ)
                const { data: wrapNextData } = await wrapNextQ.order('created_at', { ascending: false }).limit(1)
                if (wrapNextData && wrapNextData.length > 0 && wrapNextData[0].id !== currentLead.id) {
                    setNextLeadId(wrapNextData[0].id)
                } else {
                    setNextLeadId(null)
                }
            }

            // 2. Prev Lead query (newer than currentLead)
            let prevQ = supabase.from('leads').select('id').gt('created_at', currentLead.created_at)
            prevQ = applyFilters(prevQ)
            const { data: prevData } = await prevQ.order('created_at', { ascending: true }).limit(1)

            if (prevData && prevData.length > 0) {
                setPrevLeadId(prevData[0].id)
            } else {
                // Wrap around to oldest lead
                let wrapPrevQ = supabase.from('leads').select('id')
                wrapPrevQ = applyFilters(wrapPrevQ)
                const { data: wrapPrevData } = await wrapPrevQ.order('created_at', { ascending: true }).limit(1)
                if (wrapPrevData && wrapPrevData.length > 0 && wrapPrevData[0].id !== currentLead.id) {
                    setPrevLeadId(wrapPrevData[0].id)
                } else {
                    setPrevLeadId(null)
                }
            }
        } catch (e) {
            console.error("Failed to fetch sibling leads:", e)
        }
    }

    const handleNextLead = () => {
        if (!nextLeadId) return
        if (leadModal) {
            leadModal.openLead(nextLeadId)
            return
        }
        router.push(`/dashboard/crm/${nextLeadId}${impersonateId ? `?impersonate=${impersonateId}` : ''}`)
    }

    const handlePrevLead = () => {
        if (!prevLeadId) return
        if (leadModal) {
            leadModal.openLead(prevLeadId)
            return
        }
        router.push(`/dashboard/crm/${prevLeadId}${impersonateId ? `?impersonate=${impersonateId}` : ''}`)
    }

    const updateLocalCRMCache = (updatedLead: any) => {
        // Fast in-memory update - avoiding heavy synchronous localStorage parsing
    }

    const updateLocalCRMCacheWithHistory = (newHistoryItem: any) => {
        // Fast in-memory update - avoiding heavy synchronous localStorage parsing
    }

    const [properties, setProperties] = useState<any[]>([])

    const fetchLeadData = async () => {
        setNextLeadId(null)
        setPrevLeadId(null)
        try {
            const [leadRes, histRes] = await Promise.all([
                supabase.from('leads').select('*').eq('id', id).single(),
                supabase.from('lead_history').select('*').eq('lead_id', id).order('created_at', { ascending: false })
            ])

            if (histRes.data) {
                setLeadHistory(histRes.data)
            }

            const data = leadRes.data
            if (data) {
                // Explicit workspace check. RLS scopes `leads` to the caller's
                // tenant tree, so this is defence-in-depth rather than the only
                // gate — but the page used to render whatever row the URL id
                // resolved to, with no assertion that it was this workspace's.
                const ownerId = (data as any).user_id
                if (ownerId) {
                    const { data: selfProfile } = await supabase
                        .from('profiles')
                        .select('id, role, agency_id, parent_id')
                        .eq('id', (await supabase.auth.getUser()).data.user?.id || '')
                        .maybeSingle()
                    const selfRole = String(selfProfile?.role || '').toLowerCase()
                    const isOwnWorkspace =
                        ownerId === selfProfile?.id ||
                        ownerId === selfProfile?.agency_id ||
                        ownerId === selfProfile?.parent_id
                    if (selfRole !== 'super_admin' && !isOwnWorkspace) {
                        toast.error('This lead is not in your workspace.')
                        router.push('/dashboard/crm')
                        return
                    }
                }

                const parsedCustomFields = parseCustomFields(data.custom_fields)
                data.custom_fields = parsedCustomFields
                setLead(data)

                // Dynamically resolve updated Campaign Name
                const targetCampId = data.campaign_id || parsedCustomFields?.meta_ad_origin?.campaign_id
                if (targetCampId) {
                    supabase.from('campaigns').select('name').or(`id.eq.${targetCampId},meta_campaign_id.eq.${targetCampId}`).maybeSingle()
                        .then(({ data: cData }) => {
                            if (cData?.name) setCampaignName(cData.name)
                        })
                    fetch(`/api/meta-ads/campaigns${impersonateId ? `?impersonate=${impersonateId}` : ''}`)
                        .then(res => res.json())
                        .then(resData => {
                            const found = resData?.campaigns?.find((c: any) => String(c.id) === String(targetCampId) || String(c.meta_campaign_id) === String(targetCampId))
                            if (found?.name) setCampaignName(found.name)
                        })
                        .catch(() => {})
                }

                // Fetch full WhatsApp conversation for this lead via API (handles impersonation & RLS correctly)
                const cleanPhone = (data.phone || '').replace(/\D/g, '').slice(-10)
                const chatQuery = new URLSearchParams()
                if (id) chatQuery.set('leadId', Array.isArray(id) ? id[0] : id)
                if (cleanPhone) chatQuery.set('phone', cleanPhone)
                if (impersonateId) chatQuery.set('impersonate', impersonateId)

                fetch(`/api/whatsapp/chat?${chatQuery.toString()}`)
                    .then(res => res.json())
                    .then(chatRes => {
                        if (chatRes.success && chatRes.chat) {
                            setWhatsappChat(chatRes.chat)
                            if (chatRes.messages) {
                                setWhatsappMessages(chatRes.messages)
                            }
                        }
                    })
                    .catch(err => console.error('[CRM Lead Page] Failed to fetch WhatsApp chat:', err))

                // Non-blocking background sibling fetching
                setTimeout(() => {
                    fetchNextLeadId(data)
                }, 50)

                // Fetch properties for user
                if (data.user_id) {
                    supabase.from('properties').select('id, title, tags, configurations').eq('user_id', data.user_id).then(({ data: propsData }) => {
                        if (propsData) setProperties(propsData)
                    });

                    // Fetch linked qualification flow or default flow
                    (async () => {
                        try {
                            const targetCampaignId = data.voice_campaign_id || data.campaign_id || data.custom_fields?.voice_campaign_id || data.custom_fields?.campaign_id || data.custom_fields?.meta_ad_origin?.campaign_id;
                            let loadedQuestions: any[] = [];
                            let flowTitle = 'Default Qualification Flow';

                            // 1. Try API first to bypass RLS during impersonation
                            try {
                                const targetParam = impersonateId || data.user_id;
                                const apiRes = await fetch(`/api/whatsapp/question-flows?impersonate=${targetParam}`).then(r => r.json());
                                if (apiRes.success && Array.isArray(apiRes.flows) && apiRes.flows.length > 0) {
                                    const campaignMatch = targetCampaignId ? apiRes.flows.find((f: any) => f.linked_campaign_id === targetCampaignId) : null;
                                    const activeMatch = apiRes.flows.find((f: any) => f.is_active);
                                    const chosen = campaignMatch || activeMatch || apiRes.flows[0];
                                    if (chosen && Array.isArray(chosen.questions) && chosen.questions.length > 0) {
                                        loadedQuestions = chosen.questions;
                                        flowTitle = chosen.name || flowTitle;
                                    }
                                }
                            } catch (apiErr) {
                                console.warn('[CRM Lead Page] API fetch for question flows failed, falling back to DB:', apiErr);
                            }

                            if (loadedQuestions.length === 0 && targetCampaignId) {
                                const { data: campaignFlow } = await supabase
                                    .from('whatsapp_question_flows')
                                    .select('*')
                                    .eq('user_id', data.user_id)
                                    .eq('linked_campaign_id', targetCampaignId)
                                    .maybeSingle();

                                if (campaignFlow && Array.isArray(campaignFlow.questions) && campaignFlow.questions.length > 0) {
                                    loadedQuestions = campaignFlow.questions;
                                    flowTitle = campaignFlow.name;
                                }
                            }

                            if (loadedQuestions.length === 0) {
                                const { data: defaultFlow } = await supabase
                                    .from('whatsapp_question_flows')
                                    .select('*')
                                    .eq('user_id', data.user_id)
                                    .eq('is_active', true)
                                    .order('created_at', { ascending: false })
                                    .limit(1)
                                    .maybeSingle();

                                if (defaultFlow && Array.isArray(defaultFlow.questions) && defaultFlow.questions.length > 0) {
                                    loadedQuestions = defaultFlow.questions;
                                    flowTitle = defaultFlow.name;
                                } else {
                                    const { data: prof } = await supabase
                                        .from('profiles')
                                        .select('qualifying_questions, industry, business_name')
                                        .eq('id', data.user_id)
                                        .single();
                                    if (prof?.qualifying_questions && Array.isArray(prof.qualifying_questions) && prof.qualifying_questions.length > 0) {
                                        loadedQuestions = prof.qualifying_questions;
                                    } else {
                                        // Nothing saved anywhere, so fall back to THIS account's own
                                        // industry. It used to be a property questionnaire for every
                                        // business, which is how a film academy's leads were asked
                                        // what type of property they wanted.
                                        loadedQuestions = defaultQualifyingQuestions(
                                            (prof as any)?.industry,
                                            (prof as any)?.business_name
                                        ).map((q, qi) => ({
                                            question: q.question,
                                            field_name: `custom_q_${qi}`,
                                            options: q.options,
                                        }));
                                    }
                                }
                            }

                            const normalized = loadedQuestions.map((q: any, idx: number) => normalizeQualifyingQuestion(q, idx));
                            setFlowQuestions(normalized);
                            setLinkedFlowName(flowTitle);
                        } catch (fErr) {
                            console.error('[CRM Lead Page] Error fetching question flow:', fErr);
                        }
                    })();
                }
            }
        } catch (err) {
            console.error("Error fetching lead data:", err)
        } finally {
            setLoading(false)
        }
    }

    const handleSaveLeadName = async () => {
        if (!nameInput.trim() || !lead) return
        const isAdmin = ['admin', 'super_admin', 'agency'].includes(currentUserRole) && !isTeamMember
        if (!isAdmin) {
            toast.error("Only administrators can edit lead names.")
            return
        }

        setIsSavingName(true)
        try {
            const cleanName = nameInput.trim()
            const { error: updateErr } = await supabase
                .from('leads')
                .update({ name: cleanName })
                .eq('id', lead.id)

            if (updateErr) throw updateErr

            const nextLead = { ...lead, name: cleanName }
            setLead(nextLead)
            updateLocalCRMCache(nextLead)
            setIsEditingName(false)
            toast.success("Lead name updated successfully! 🎉")
        } catch (e: any) {
            toast.error(e.message || "Failed to update lead name")
        } finally {
            setIsSavingName(false)
        }
    }

    const handleUpdateQualificationAnswer = async (key: string, value: string) => {
        if (!lead) return
        setSavingQuestionKey(key)
        const previousLead = lead
        try {
            const currentCf = parseCustomFields(lead.custom_fields)
            currentCf[key] = value
            if (key === 'property_type') currentCf.interested_property = value
            // Never mutate `lead` directly: assigning into the state object made the
            // optimistic copy differ from what React rendered, so a failed write could
            // not be rolled back and the next read looked like "my save reversed itself".
            const optimisticBudget = key === 'budget' ? value : undefined
            const optimisticTimeline = key === 'timeline' ? value : undefined

            // Check if all questions in flow are completed
            let allCompleted = true
            flowQuestions.forEach((q: any, idx: number) => {
                const normQ = normalizeQualifyingQuestion(q, idx)
                const qKey = String(normQ.key || `custom_q_${idx}`)
                const qClean = String(normQ.question || '').toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 30)
                const val = currentCf[qKey] || currentCf[qClean] || 
                    (qKey === 'budget' ? (currentCf.budget || lead.budget) : undefined) ||
                    (qKey === 'timeline' ? (currentCf.timeline || lead.timeline) : undefined) ||
                    (qKey === 'property_type' ? (currentCf.property_type || currentCf.interested_property) : undefined)
                if (!val || String(val).trim().length === 0) {
                    allCompleted = false
                }
            })

            if (allCompleted) {
                currentCf.qualification_completed = true
            }

            const nextLead = { 
                ...lead, 
                custom_fields: currentCf, 
                budget: optimisticBudget ?? currentCf.budget ?? lead.budget,
                timeline: optimisticTimeline ?? currentCf.timeline ?? lead.timeline
            }
            setLead(nextLead)
            updateLocalCRMCache(nextLead)

            const { error: answerErr } = await supabase
                .from('leads')
                .update({ 
                    custom_fields: currentCf, 
                    budget: nextLead.budget,
                    timeline: nextLead.timeline
                })
                .eq('id', lead.id)

            // This result used to be discarded, so a blocked write still toasted "Saved!"
            // and the very next read put the old value back on screen. That is the
            // "it says saved but nothing saves, and it is gone after login" report.
            if (answerErr) {
                setLead(previousLead)
                updateLocalCRMCache(previousLead)
                toast.error(`Answer not saved: ${answerErr.message}`)
                return
            }

            // Score recalculation is decoration, not part of the save: awaiting it kept
            // the button spinning for as long as that route took.
            fetch('/api/crm/recalculate-score', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ leadId: lead.id, qualifyingQuestions: flowQuestions })
            }).catch(() => {})

            toast.success(allCompleted ? 'Saved! All questions answered (+40 pts awarded) 🎉' : 'Answer updated successfully')
            fetchLeadData()
        } catch (e: any) {
            setLead(previousLead)
            toast.error(e?.message ? `Failed to update answer: ${e.message}` : 'Failed to update answer')
        } finally {
            setSavingQuestionKey(null)
        }
    }

    const handleSendDirectWhatsapp = async () => {
        if (!directMsgText.trim() || isSendingDirectMsg) return
        const displayPhone = lead?.phone || lead?.custom_fields?.whatsapp_number || ''
        if (!displayPhone) return toast.error("Lead does not have a valid phone number")

        setIsSendingDirectMsg(true)
        try {
            let targetChatId = whatsappChat?.id
            if (!targetChatId) {
                const cleanDigits = displayPhone.replace(/\D/g, '').slice(-10)
                const { data: existing } = await supabase
                    .from('whatsapp_chats')
                    .select('id')
                    .or(`lead_id.eq.${id},recipient_phone.ilike.%${cleanDigits}%`)
                    .limit(1)
                    .maybeSingle()

                if (existing) {
                    targetChatId = existing.id
                }
            }

            if (!targetChatId) {
                toast.error("No active WhatsApp conversation found. Please send an approved template first.")
                setIsSendingDirectMsg(false)
                setIsSendTemplateOpen(true)
                return
            }

            const res = await fetch(`/api/whatsapp/chat${impersonateId ? `?impersonate=${impersonateId}` : ''}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chatId: targetChatId,
                    messageText: directMsgText.trim(),
                    impersonateId
                })
            })
            const data = await res.json()
            if (data.success) {
                setWhatsappMessages(prev => [...prev, data.message])
                setDirectMsgText('')
                toast.success("WhatsApp message sent! 🚀")
                const desc = `💬 Outbound WhatsApp message: "${directMsgText.trim()}"`
                const newHist = { id: Date.now(), action_type: 'WHATSAPP_CHAT', description: desc, created_at: new Date().toISOString() }
                setLeadHistory(prev => [newHist, ...prev])
            } else {
                toast.error(data.error || "Failed to send message")
            }
        } catch (e: any) {
            console.error("Direct WA send error:", e)
            toast.error("Error sending WhatsApp message")
        } finally {
            setIsSendingDirectMsg(false)
        }
    }

    const handleAssignProduct = async (propertyId: string | null) => {
        try {
            const selectedProp = properties.find(p => p.id === propertyId);
            const newPropTitle = selectedProp ? selectedProp.title : null;

            let updatedCustomFields = parseCustomFields(lead?.custom_fields);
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
                .eq('id', id);

            if (error) throw error;

            const updatedLead = {
                ...lead,
                property_id: propertyId,
                custom_fields: updatedCustomFields
            };
            setLead(updatedLead);
            updateLocalCRMCache(updatedLead);
        } catch (err: any) {
            alert("Failed to assign product: " + (err.message || String(err)));
        }
    }

    const openMediaModal = async (origin: any, liveAdUrl: string) => {
        setActiveMediaModal({ origin, liveAdUrl })
        if (!origin?.video_url && (origin?.ad_id || id)) {
            try {
                const res = await fetch(`/api/meta-ads/video-source?adId=${origin.ad_id || ''}&leadId=${id || ''}`)
                const data = await res.json()
                if (data.success && data.video_url) {
                    const updatedOrigin = { 
                        ...origin, 
                        video_url: data.video_url, 
                        headline: data.headline || origin.headline, 
                        body: data.body || origin.body 
                    }
                    setActiveMediaModal({ origin: updatedOrigin, liveAdUrl })
                    
                    setLead((prev: any) => {
                        if (!prev) return prev
                        const cf = parseCustomFields(prev.custom_fields)
                        return { ...prev, custom_fields: { ...cf, meta_ad_origin: updatedOrigin } }
                    })
                }
            } catch (e) {
                console.error("Failed to resolve video URL:", e)
            }
        }
    }

    const fetchLeadHistory = async () => {
        const { data } = await supabase.from('lead_history').select('*').eq('lead_id', id).order('created_at', { ascending: false })
        if (data) setLeadHistory(data)
    }

    const handleAddCustomField = async () => {
        if (!newFieldKey.trim() || !newFieldValue.trim()) {
            return alert("Both field name and value are required")
        }

        const currentFields = parseCustomFields(lead.custom_fields)
        const updatedFields = {
            ...currentFields,
            [newFieldKey.trim()]: newFieldValue.trim()
        }

        const previousLead = lead
        setLead({ ...lead, custom_fields: updatedFields })

        const { error } = await supabase
            .from('leads')
            .update({ custom_fields: updatedFields })
            .eq('id', id)

        if (error) {
            // Put the old field list back: the optimistic copy used to survive the failed
            // write and then disappear on the next load, which reads as data loss.
            setLead(previousLead)
            updateLocalCRMCache(previousLead)
            toast.error(`Field not added: ${error.message}`)
        } else {
            toast.success("Custom field added!")
            setIsAddingCustomField(false)
            setNewFieldKey('')
            setNewFieldValue('')
        }
    }

    const handleDeleteCustomField = async (keyToDelete: string) => {
        if (!confirm(`Are you sure you want to delete the field "${keyToDelete}"?`)) return

        const currentFields = parseCustomFields(lead.custom_fields)
        const updatedFields = { ...currentFields }
        delete updatedFields[keyToDelete]

        const previousLead = lead
        setLead({ ...lead, custom_fields: updatedFields })

        const { error } = await supabase
            .from('leads')
            .update({ custom_fields: updatedFields })
            .eq('id', id)

        if (error) {
            setLead(previousLead)
            updateLocalCRMCache(previousLead)
            toast.error(`Field not deleted: ${error.message}`)
        } else {
            toast.success("Custom field deleted!")
        }
    }

    const handleToggleCallingEnabled = async (checked: boolean) => {
        if (!lead) return
        try {
            const { error } = await supabase
                .from('leads')
                .update({ calling_enabled: checked })
                .eq('id', lead.id)
            
            if (error) throw error
            
            const updatedLead = { ...lead, calling_enabled: checked }
            setLead(updatedLead)
            updateLocalCRMCache(updatedLead)
            toast.success(checked ? "Auto-calling enabled" : "Auto-calling stopped")
        } catch (e) {
            console.error("Failed to toggle calling:", e)
            toast.error("Failed to update calling settings")
        }
    }

    const handleToggleWhatsAppEnabled = async (checked: boolean) => {
        if (!lead) return
        try {
            const { error } = await supabase
                .from('leads')
                .update({ whatsapp_enabled: checked })
                .eq('id', lead.id)
            
            if (error) throw error
            
            const updatedLead = { ...lead, whatsapp_enabled: checked }
            setLead(updatedLead)
            updateLocalCRMCache(updatedLead)
            toast.success(checked ? "WhatsApp auto-messaging enabled" : "WhatsApp auto-messaging stopped")
        } catch (e) {
            console.error("Failed to toggle WhatsApp messaging:", e)
            toast.error("Failed to update WhatsApp settings")
        }
    }

    const toLocalDateTimeString = (utcStr: string) => {
        if (!utcStr) return ''
        const d = new Date(utcStr)
        const year = d.getFullYear()
        const month = String(d.getMonth() + 1).padStart(2, '0')
        const day = String(d.getDate()).padStart(2, '0')
        const hours = String(d.getHours()).padStart(2, '0')
        const minutes = String(d.getMinutes()).padStart(2, '0')
        return `${year}-${month}-${day}T${hours}:${minutes}`
    }

    const handleDeleteCallback = async () => {
        if (!confirm("Are you sure you want to cancel the scheduled AI callback?")) return
        try {
            const { error } = await supabase
                .from('leads')
                .update({ 
                    voice_call_scheduled_at: null,
                    voice_call_status: 'completed'
                })
                .eq('id', id)
            if (error) throw error
            const nextLead = { ...lead, voice_call_scheduled_at: null, voice_call_status: 'completed' }
            setLead(nextLead)
            updateLocalCRMCache(nextLead)
            toast.success("Scheduled call cancelled")
        } catch (e) {
            console.error("Failed to delete callback:", e)
            toast.error("Failed to cancel scheduled call")
        }
    }

    const handleUpdateCallback = async (newTimeStr: string) => {
        if (!newTimeStr) return
        try {
            const localDate = new Date(newTimeStr)
            const utcIso = localDate.toISOString()
            const { error } = await supabase
                .from('leads')
                .update({ 
                    voice_call_scheduled_at: utcIso,
                    voice_call_status: 'scheduled_callback'
                })
                .eq('id', id)
            if (error) throw error
            const nextLead = { ...lead, voice_call_scheduled_at: utcIso, voice_call_status: 'scheduled_callback' }
            setLead(nextLead)
            updateLocalCRMCache(nextLead)
            toast.success("Scheduled call updated")
        } catch (e) {
            console.error("Failed to update callback:", e)
            toast.error("Failed to update scheduled call time")
        }
    }

    const handleDeleteBooking = async () => {
        if (!confirm("Are you sure you want to cancel this booking/appointment?")) return
        try {
            const { error } = await supabase
                .from('leads')
                .update({ 
                    booked_time: null,
                    meet_link: null,
                    google_calendar_event_id: null
                })
                .eq('id', id)
            if (error) throw error
            const nextLead = { 
                ...lead, 
                booked_time: null, 
                meet_link: null, 
                google_calendar_event_id: null 
            }
            setLead(nextLead)
            updateLocalCRMCache(nextLead)
            toast.success("Booking/Appointment cancelled")
        } catch (e) {
            console.error("Failed to delete booking:", e)
            toast.error("Failed to cancel booking")
        }
    }

    const handleUpdateBooking = async (newTimeStr: string) => {
        if (!newTimeStr) return
        try {
            const localDate = new Date(newTimeStr)
            const utcIso = localDate.toISOString()
            const { error } = await supabase
                .from('leads')
                .update({ 
                    booked_time: utcIso 
                })
                .eq('id', id)
            if (error) throw error
            const nextLead = { ...lead, booked_time: utcIso }
            setLead(nextLead)
            updateLocalCRMCache(nextLead)
            toast.success("Booking/Appointment time updated")
        } catch (e) {
            console.error("Failed to update booking:", e)
            toast.error("Failed to update booking time")
        }
    }

    const updateStage = async (newStage: string) => {
        const nextLead = { ...lead, pipeline_stage: newStage, status: newStage }
        setLead(nextLead)
        updateLocalCRMCache(nextLead)
        const desc = `Moved to ${newStage}`
        setLeadHistory([{ id: Date.now(), action_type: 'STATUS_CHANGE', description: desc, created_at: new Date().toISOString() }, ...leadHistory])

        await fetch('/api/crm/update-stage', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ leadId: id, newStage, notes: lead?.notes || '' })
        })

        await fetch('/api/crm/lead-action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ leadId: id, actionType: 'STATUS_CHANGE', description: desc })
        })
    }


    const handleAddRemark = async () => {
        if (!remarkInput.trim()) return
        const text = remarkInput
        const newHist = { id: Date.now(), action_type: 'REMARK', description: text, created_at: new Date().toISOString() }
        setLeadHistory([newHist, ...leadHistory])
        updateLocalCRMCacheWithHistory(newHist)
        setRemarkInput('')

        // Determine if lead is currently fresh (uncontacted)
        const isFresh = categorizeLeadStage(lead) === 'fresh'

        // Update local lead state so notes, stage, and last_remark reflect this manual remark immediately
        const nowFormatted = new Date().toLocaleString([], { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        const prependedNote = `[${nowFormatted}]: ${text}\n\n${lead?.notes || ''}`
        const cf = parseCustomFields(lead?.custom_fields)
        cf.last_remark = text
        if (isFresh) {
            cf.pipeline_stage = 'Contacted'
            cf.status = 'Contacted'
        }
        const nextLead = { 
            ...lead, 
            notes: prependedNote, 
            custom_fields: cf,
            ...(isFresh ? { pipeline_stage: 'Contacted', status: 'Contacted' } : {})
        }
        setLead(nextLead)
        updateLocalCRMCache(nextLead)

        await fetch('/api/crm/lead-action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
                leadId: id, 
                actionType: 'REMARK', 
                description: text,
                ...(isFresh ? { updateStage: 'Contacted' } : {})
            })
        })
    }

    // --- CRITICAL TIMEZONE FIX APPLIED HERE ---
    const handleSetReminder = async () => {
        if (!reminderDate) return

        // 1. Create a true local Date object from the HTML input
        const localDateObj = new Date(reminderDate)

        // 2. Convert it to a strict UTC format so Supabase stores it perfectly
        const utcIsoString = localDateObj.toISOString()

        const desc = `Follow-up set for ${localDateObj.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`

        setLeadHistory([{ id: Date.now(), action_type: 'REMINDER_SET', description: desc, created_at: new Date().toISOString() }, ...leadHistory])

        // Update local state with the precise UTC string
        const nextLead = { ...lead, next_followup: utcIsoString }
        setLead(nextLead)
        updateLocalCRMCache(nextLead)
        setReminderDate('')

        await fetch('/api/crm/lead-action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                leadId: id,
                actionType: 'REMINDER_SET',
                description: desc,
                nextFollowup: utcIsoString // Send the strict UTC string to the database
            })
        })
    }

    const handleNotesChange = async (newNotes: string) => {
        const previousLead = lead
        const isRestrictedAgent = !!(lead?.custom_fields?.history_visible_from && isHistoryRestrictedForViewer(currentUserRole))
        if (isRestrictedAgent) {
            // Restricted agents must never wipe historical notes if they unfocus an empty or untouched textarea
            if (!newNotes.trim()) return
            const mergedNotes = newNotes.trim() + (lead.notes ? `\n\n${lead.notes}` : '')
            const nextLead = { ...lead, notes: mergedNotes }
            setLead(nextLead)
            updateLocalCRMCache(nextLead)
            const { error } = await supabase.from('leads').update({ notes: mergedNotes }).eq('id', id)
            if (error) {
                setLead(previousLead)
                updateLocalCRMCache(previousLead)
                toast.error(`Notes not saved: ${error.message}`)
            }
            return
        }

        if (newNotes === (lead?.notes || '')) return
        const nextLead = { ...lead, notes: newNotes }
        setLead(nextLead)
        updateLocalCRMCache(nextLead)
        setNotesSaveState('saving')
        const { error } = await supabase.from('leads').update({ notes: newNotes }).eq('id', id)
        // Unchecked, a rejected write left the note visible until the next load — the
        // classic "I typed it, it vanished after I logged back in".
        if (error) {
            setLead(previousLead)
            updateLocalCRMCache(previousLead)
            setNotesSaveState('error')
            toast.error(`Notes not saved: ${error.message}`)
        } else {
            setNotesSaveState('saved')
            setTimeout(() => setNotesSaveState((s) => (s === 'saved' ? 'idle' : s)), 2000)
        }
    }

    // Keep the textarea in step with the record, and flush unsaved text when the tab
    // is hidden (phone lock, app switch) - a blur is not guaranteed in those cases.
    useEffect(() => {
        if (!lead) return
        setNotesDraft(lead.notes || '')
    }, [lead?.id, lead?.notes])

    useEffect(() => {
        if (!lead) return
        const draft = notesDraft
        if (draft === (lead.notes || '')) return
        const t = setTimeout(() => {
            void handleNotesChange(draft)
        }, 1200)
        return () => clearTimeout(t)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [notesDraft])

    useEffect(() => {
        const flush = () => {
            if (!lead) return
            if (notesDraft === (lead.notes || '')) return
            // fire and forget: the page is going away
            void handleNotesChange(notesDraft)
        }
        const onVisibility = () => {
            if (document.visibilityState === 'hidden') flush()
        }
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('pagehide', flush)
        return () => {
            document.removeEventListener('visibilitychange', onVisibility)
            window.removeEventListener('pagehide', flush)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [notesDraft, lead?.id, lead?.notes])

    const handleTriggerCall = async () => {
        if (currentUserRole === 'agent' || isTeamMember) {
            toast.error("Agent accounts are not permitted to initiate AI calls.")
            return
        }
        setIsCalling(true)
        try {
            const res = await fetch(`/api/voice/call${impersonateId ? `?impersonate=${impersonateId}` : ''}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ leadId: id })
            })
            const data = await res.json()
            if (data.success) {
                toast.success('Outbound voice call initiated successfully! 🎙️')
                fetchLeadData()
            } else {
                toast.error(data.error || 'Failed to initiate call.')
            }
        } catch (err: any) {
            toast.error(err.message || 'An error occurred triggering call.')
        } finally {
            setIsCalling(false)
        }
    }

    const handleTriggerBluesquareVoipCall = async () => {
        if (currentUserRole !== 'super_admin') {
            toast.error("Only Super Admin is authorized to initiate Bluesquare VoIP calls.")
            return
        }
        const leadPhone = lead?.phone || lead?.custom_fields?.whatsapp_number || lead?.custom_fields?.phone_number
        if (!leadPhone) {
            toast.error("Lead has no phone number to call.")
            return
        }
        setIsCallingVoip(true)
        try {
            toast.info(`Initiating VoIP call with Bluesquare Infra DID (+91 79 6548 0905)...`)
            const res = await fetch(`/api/voice/call${impersonateId ? `?impersonate=${impersonateId}` : ''}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ leadId: id, useBluesquareDid: true })
            })
            const data = await res.json()
            if (data.success) {
                toast.success('🎙️ VoIP call initiated with Bluesquare DID! Recording and AI analysis will be processed automatically.')
                setLead((prev: any) => ({ ...prev, voice_call_status: 'calling', last_called_by: 'Super Admin (Bluesquare VoIP)' }))
                fetchLeadData()
            } else {
                toast.error(data.error || 'Failed to initiate VoIP call.')
            }
        } catch (err: any) {
            toast.error(err.message || 'An error occurred triggering VoIP call.')
        } finally {
            setIsCallingVoip(false)
        }
    }

    const handleFieldUpdate = async (field: string, value: any) => {
        const previousLead = lead
        const nextLead = { ...lead, [field]: value }
        setLead(nextLead)
        updateLocalCRMCache(nextLead)
        const { error } = await supabase.from('leads').update({ [field]: value }).eq('id', id)
        if (error) {
            setLead(previousLead)
            updateLocalCRMCache(previousLead)
            toast.error(`Could not save ${field.replace(/_/g, ' ')}: ${error.message}`)
        }
    }

    const downloadVCard = () => {
        if (!lead) return
        // Format name for VCF
        const vcfName = lead.name || 'Lead'
        const vcfPhone = lead.phone || ''

        const vcard = `BEGIN:VCARD
VERSION:3.0
FN:${vcfName}
TEL;TYPE=CELL:${vcfPhone}
EMAIL:${lead.email || ''}
END:VCARD`

        const blob = new Blob([vcard], { type: 'text/vcard' })
        const url = window.URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.setAttribute('download', `${vcfName.replace(/\s+/g, '_')}.vcf`)
        document.body.appendChild(link)
        link.click()
        document.body.removeChild(link)
        window.URL.revokeObjectURL(url)
    }

    if (loading) return <div className="p-10 flex justify-center"><RefreshCw className="animate-spin text-slate-400" /></div>
    if (!lead) return <div className="p-10 text-center text-slate-500">Lead not found.</div>

    return (
        <div className="max-w-7xl mx-auto min-h-screen bg-[#F8FAFC] flex flex-col pb-safe pb-32">
            {/* Header */}
            <div className="p-5 bg-white border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 sticky top-0 z-10">
                <div className="flex items-center gap-3 min-w-0 w-full sm:w-auto">
                    <button onClick={() => {
                        // In the modal, back means back to the pipeline you never left — the URL
                        // never changed, so router.back() would walk out of the whole CRM screen.
                        if (leadModal) {
                            leadModal.closeLead()
                        } else if (typeof window !== 'undefined' && window.history.length > 1) {
                            router.back()
                        } else {
                            router.push(impersonateId ? `/dashboard/crm?impersonate=${impersonateId}` : '/dashboard/crm')
                        }
                    }} className="p-2 rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200 transition-colors shrink-0">
                        <ArrowLeft size={18} />
                    </button>
                    <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                            {isEditingName ? (
                                <div className="flex items-center gap-1.5 bg-white border border-blue-400 rounded-xl px-2 py-1 shadow-sm">
                                    <input
                                        type="text"
                                        value={nameInput}
                                        onChange={(e) => setNameInput(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter') handleSaveLeadName();
                                            if (e.key === 'Escape') setIsEditingName(false);
                                        }}
                                        autoFocus
                                        placeholder="Enter lead name..."
                                        className="text-base font-bold text-slate-900 outline-none w-44 sm:w-60"
                                    />
                                    <button
                                        onClick={handleSaveLeadName}
                                        disabled={isSavingName}
                                        className="p-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition-colors text-xs font-bold flex items-center gap-1"
                                        title="Save name"
                                    >
                                        <Check size={14} />
                                    </button>
                                    <button
                                        onClick={() => setIsEditingName(false)}
                                        className="p-1 bg-slate-100 hover:bg-slate-200 text-slate-500 rounded-lg transition-colors text-xs"
                                        title="Cancel"
                                    >
                                        <X size={14} />
                                    </button>
                                </div>
                            ) : (
                                <div className="flex items-center gap-2 group">
                                    <h2 className="text-xl font-bold text-slate-900 break-words sm:truncate leading-tight">{lead.name}</h2>
                                    {['admin', 'super_admin', 'agency'].includes(currentUserRole) && !isTeamMember && (
                                        <button
                                            onClick={() => {
                                                setNameInput(lead.name || '');
                                                setIsEditingName(true);
                                            }}
                                            className="p-1 text-slate-400 hover:text-blue-600 rounded-md hover:bg-blue-50 transition-colors opacity-80 group-hover:opacity-100"
                                            title="Edit Lead Name (Admin only)"
                                        >
                                            <Pencil size={14} />
                                        </button>
                                    )}
                                </div>
                            )}
                            <LeadScoreBadge lead={lead} size="sm" showDetails />
                            {(() => {
                                const cf = parseCustomFields(lead.custom_fields);
                                const stage = (lead.status || lead.pipeline_stage || '').toLowerCase()
                                const isVisited = cf?.has_visited === true || cf?.visited === true || (!stage.includes('planned') && !stage.includes('scheduled') && (stage.includes('visit done') || stage.includes('visited') || stage.includes('revisit done') || stage.includes('appointment done') || stage.includes('site visit done')))
                                if (isVisited) {
                                    return (
                                        <span className="px-2.5 py-1 text-xs font-black rounded-lg bg-emerald-100 text-emerald-800 border border-emerald-300 shrink-0 inline-flex items-center gap-1 shadow-xs">
                                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                            Visited
                                        </span>
                                    )
                                }
                                return null
                            })()}
                            {getLeadFollowupCount(lead) > 0 && (
                                <span 
                                    className="px-2.5 py-1 text-xs font-bold rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-200 shrink-0 inline-flex items-center gap-1.5 shadow-xs"
                                    title={`${getLeadFollowupCount(lead)} followups recorded`}
                                >
                                    💬 {getLeadFollowupCount(lead)} {getLeadFollowupCount(lead) === 1 ? 'Followup' : 'Followups'}
                                </span>
                            )}
                            {getLeadReopenCount(lead) > 0 && (
                                <span 
                                    className="px-2.5 py-1 text-xs font-bold rounded-lg bg-purple-100 text-purple-800 border border-purple-300 shrink-0 inline-flex items-center gap-1.5 shadow-xs"
                                    title={`Lead reopened ${getLeadReopenCount(lead)} time(s)`}
                                >
                                    🔄 Reopened{getLeadReopenCount(lead) > 1 ? ` (${getLeadReopenCount(lead)}x)` : ''}
                                </span>
                            )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 mt-1">
                            <div className="flex items-center gap-2">
                                <p className="text-xs font-medium text-slate-500 break-all">{lead.phone} {lead.email ? `• ${lead.email}` : ''}</p>
                                {lead.phone && (
                                    <button
                                        type="button"
                                        onClick={() => setIsVoipModalOpen(true)}
                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-[10px] font-extrabold transition-all cursor-pointer shadow-2xs active:scale-95"
                                        title="Initiate In-Browser VoIP Call via Vobiz"
                                    >
                                        <Phone size={10} className="fill-current text-blue-600" />
                                        <span>VoIP</span>
                                    </button>
                                )}
                            </div>
                            
                            {/* Interactive Stage Selector */}
                            <div className="relative shrink-0">
                                <select
                                    value={lead.pipeline_stage || 'New Lead'}
                                    onChange={(e) => updateStage(e.target.value)}
                                    className="appearance-none bg-blue-50 text-blue-700 text-xs font-extrabold rounded-lg py-1 px-3 pr-7 border border-blue-200 outline-none cursor-pointer hover:bg-blue-100 transition-all shadow-xs"
                                >
                                    {STAGES.map(s => <option key={s} value={s}>{s}</option>)}
                                </select>
                                <ChevronDown size={12} className="absolute right-2 top-1/2 -translate-y-1/2 text-blue-500 pointer-events-none" />
                            </div>

                            {/* Quick Reminder / Next Action Button */}
                            {(() => {
                                // Pending actions can be withheld from the receiving
                                // teammate at transfer time; admins always see them.
                                if (arePendingActionsHiddenFromViewer(lead, currentUserRole)) {
                                    return (
                                        <span
                                            className="text-[11px] font-bold bg-slate-100 text-slate-500 px-2.5 py-1 rounded-lg border border-slate-200 flex items-center gap-1 shrink-0"
                                            title="A scheduled action exists on this lead but is hidden from you. Ask an admin."
                                        >
                                            <Clock size={12} />
                                            <span>Scheduled action hidden</span>
                                        </span>
                                    );
                                }
                                const cf = parseCustomFields(lead.custom_fields);
                                const actionDateStr = lead.next_followup || cf.next_action_date || lead.next_action_date;
                                let formattedNext = '';
                                if (actionDateStr) {
                                    const d = new Date(actionDateStr);
                                    if (!isNaN(d.getTime())) {
                                        formattedNext = `Next: ${d.toLocaleString([], {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'})}`;
                                    }
                                }
                                return (
                                    <button
                                        onClick={() => setIsUpdateFollowupOpen(true)}
                                        className="text-xs font-extrabold bg-amber-50 text-amber-700 px-2.5 py-1 rounded-lg border border-amber-200 flex items-center gap-1 hover:bg-amber-100 transition-all shadow-xs shrink-0 cursor-pointer"
                                        title="Schedule Next Followup / Reminder"
                                    >
                                        <Clock size={12} />
                                        <span>{formattedNext || 'Set Followup / Reminder'}</span>
                                    </button>
                                );
                            })()}

                            {(lead.dnp_count > 0 || lead.custom_fields?.dnp_count > 0) && (
                                <span className="text-[10px] font-black bg-rose-50 text-rose-600 px-2 py-0.5 rounded-md border border-rose-200 shrink-0 flex items-center gap-1">
                                    <PhoneOff size={10} /> DNP x{lead.dnp_count || lead.custom_fields?.dnp_count}
                                </span>
                            )}
                            {(() => {
                                const d = new Date(lead.facebook_created_at || lead.created_at);
                                return !isNaN(d.getTime()) ? (
                                    <span className="text-[10px] font-bold text-slate-400 bg-slate-100 border border-slate-200/60 px-2 py-0.5 rounded-md shrink-0">
                                        📅 Created: {d.toLocaleString([], {day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute:'2-digit'})}
                                    </span>
                                ) : null;
                            })()}
                            {(() => {
                                if (!lead.booked_time) return null;
                                const d = new Date(lead.booked_time);
                                return !isNaN(d.getTime()) ? (
                                    <span className="text-[10px] font-black bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-md border border-emerald-200 flex items-center gap-1 shadow-sm shrink-0">
                                        📆 Booked: {d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                                    </span>
                                ) : null;
                            })()}
                        </div>
                    </div>
                </div>
                {(lead.phone || nextLeadId || prevLeadId) && (
                    <div className="flex flex-wrap gap-2 w-full sm:w-auto justify-between sm:justify-start pt-2.5 sm:pt-0 border-t sm:border-t-0 border-slate-100 items-center">
                        {(prevLeadId || nextLeadId) && (
                            <div className="flex items-center gap-1.5 shrink-0">
                                {prevLeadId && (
                                    <button 
                                        onClick={handlePrevLead} 
                                        className="flex items-center gap-1 px-3 py-1.5 rounded-full border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 font-bold text-[11px] transition-all active:scale-95 shadow-sm"
                                        title="Go to previous lead"
                                    >
                                        <ChevronLeft size={12} />
                                        <span>Prev</span>
                                    </button>
                                )}
                                {nextLeadId && (
                                    <button 
                                        onClick={handleNextLead} 
                                        className="flex items-center gap-1 px-3 py-1.5 rounded-full border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 font-bold text-[11px] transition-all active:scale-95 shadow-sm"
                                        title="Go to next lead"
                                    >
                                        <span>Next</span>
                                        <ChevronRight size={12} />
                                    </button>
                                )}
                            </div>
                        )}
                        {lead.phone && (
                            <div className="flex items-center gap-1.5 flex-wrap sm:flex-nowrap justify-end ml-auto sm:ml-0">
                                <button
                                    type="button"
                                    onClick={() => setIsVoipModalOpen(true)}
                                    className="p-2.5 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white rounded-full shadow-sm transition-all flex items-center gap-1.5 px-3.5 font-bold text-[11px] sm:text-xs shrink-0 cursor-pointer active:scale-95"
                                    title="Initiate In-Browser VoIP Call via Vobiz (Recorded & Transcribed)"
                                >
                                    <Phone size={14} className="fill-current text-white" />
                                    <span>VoIP Call</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setIsUpdateFollowupOpen(true)}
                                    className="p-2.5 bg-blue-600 hover:bg-blue-500 text-white rounded-full shadow-sm transition-all flex items-center gap-1.5 px-4 font-extrabold text-xs shrink-0 active:scale-95"
                                    title="Update Followup & Log Outcome"
                                >
                                    <PhoneCall size={15} />
                                    <span>Update Followup</span>
                                </button>
                                <button onClick={downloadVCard} className="p-2.5 bg-slate-100 text-slate-600 hover:bg-slate-200 rounded-full shadow-sm transition-colors shrink-0" title="Save to Contacts">
                                    <UserPlus size={16} />
                                </button>
                                <button onClick={() => setIsSendTemplateOpen(true)} className="p-2.5 bg-[#25D366] text-white hover:bg-[#22c35e] rounded-full shadow-sm transition-colors flex items-center gap-1.5 px-3.5 font-bold text-[11px] sm:text-xs shrink-0" title="Send WhatsApp Template">
                                    <MessageCircle size={16} />
                                    <span>Send Template</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={() => {
                                        const rawPhone = lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || '';
                                        let cleanPhone = rawPhone.replace(/\D/g, '');
                                        if (cleanPhone) {
                                            if (cleanPhone.length === 10) cleanPhone = '91' + cleanPhone;
                                            window.open(`https://wa.me/${cleanPhone}`, '_blank');
                                        }
                                    }}
                                    className="p-2.5 bg-[#25D366]/10 text-[#25D366] hover:bg-[#25D366] hover:text-white rounded-full shadow-sm transition-colors shrink-0 cursor-pointer"
                                    title="Open WhatsApp Direct Chat"
                                >
                                    <MessageCircle size={16} />
                                </button>
                                <button 
                                    onClick={async () => {
                                        const displayPhone = lead.phone || lead.custom_fields?.whatsapp_number || lead.custom_fields?.phone_number || '';
                                        if (displayPhone) {
                                            openPhoneDialer(displayPhone);
                                            try {
                                                await fetch('/api/crm/followup', {
                                                    method: 'POST',
                                                    headers: { 'Content-Type': 'application/json' },
                                                    body: JSON.stringify({ action: 'log_call', leadId: lead.id })
                                                });
                                            } catch (e) {}
                                        }
                                        setIsUpdateFollowupOpen(true);
                                    }}
                                    className="p-2.5 bg-emerald-50 text-emerald-600 hover:bg-emerald-600 hover:text-white rounded-full shadow-sm transition-colors shrink-0" 
                                    title="Call Lead & Log Outcome"
                                >
                                    <Phone size={16} />
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* Content Body */}
            <div className="p-4 sm:p-6 lg:p-8 flex-1 w-full max-w-7xl mx-auto space-y-6">

                {/* HIGHLIGHTED NEXT ACTION & REMINDER BANNER */}
                {(() => {
                    const cf = parseCustomFields(lead.custom_fields);
                    const actionDate = lead.next_followup || cf.next_action_date || lead.next_action_date;
                    const actionType = lead.next_action_type || cf.next_action_type || lead.last_followup_type || 'Call';
                    const rawRemarks = lead.next_action_remarks || cf.next_remarks || cf.next_action_remark || cf.next_action_remarks || lead.last_followup_remark;
                    const actionRemarks = typeof rawRemarks === 'object' && rawRemarks !== null ? JSON.stringify(rawRemarks) : (rawRemarks ? String(rawRemarks) : null);
                    const hasReminder = lead.remind_me !== false && cf.remind_me !== false;
                    
                    if (!actionDate) return null;
                    const actionDateObj = new Date(actionDate);
                    if (isNaN(actionDateObj.getTime())) return null;
                    const isPast = actionDateObj < new Date();

                    return (
                        <div className={`p-3.5 sm:p-4 rounded-2xl border shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 ${
                            isPast 
                                ? 'bg-amber-50/90 border-amber-200/80 text-amber-950' 
                                : 'bg-purple-50/90 border-purple-200/80 text-purple-950'
                        }`}>
                            <div className="flex items-center gap-3 min-w-0 flex-1">
                                <div className={`w-8 h-8 rounded-xl shrink-0 flex items-center justify-center font-bold text-xs ${
                                    isPast ? 'bg-amber-600 text-white' : 'bg-purple-600 text-white'
                                }`}>
                                    <Clock size={16} />
                                </div>
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                        <span className="text-xs font-black text-slate-900">
                                            Next Action: {actionType} on {actionDateObj.toLocaleString('en-IN', {
                                                day: '2-digit',
                                                month: 'short',
                                                year: 'numeric',
                                                hour: '2-digit',
                                                minute: '2-digit',
                                                hour12: true
                                            })}
                                        </span>
                                        {isPast && <span className="text-[9px] font-black bg-amber-200 text-amber-900 px-1.5 py-0.5 rounded uppercase">Overdue</span>}
                                        {hasReminder && <span className="text-[9px] font-bold bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded">🔔 Reminder Set</span>}
                                    </div>
                                    {actionRemarks && (
                                        <p className="text-[11px] text-slate-600 font-medium truncate mt-0.5">{actionRemarks}</p>
                                    )}
                                </div>
                            </div>

                            <button
                                onClick={() => setIsUpdateFollowupOpen(true)}
                                className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold transition-all shadow-xs shrink-0 self-end sm:self-center"
                            >
                                Reschedule
                            </button>
                        </div>
                    );
                })()}

                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8">

                    {/* Left Column: Details */}
                    <div className="lg:col-span-7 xl:col-span-8 space-y-6">

                    {/* Meta Card - Collapsible (Collapsed by default) */}
                    <div className="bg-white rounded-2xl shadow-sm border border-slate-200/80 overflow-hidden">
                        <button 
                            type="button"
                            onClick={() => setIsMetaOriginOpen(!isMetaOriginOpen)}
                            className="w-full p-4 flex items-center justify-between bg-white hover:bg-slate-50 transition-colors text-left"
                        >
                            <div className="flex items-center gap-2">
                                <span className="p-1.5 bg-blue-50 text-blue-600 rounded-xl font-black text-xs">🎯</span>
                                <div>
                                    <h3 className="text-xs font-black text-slate-900 uppercase tracking-wider">Lead Source & Campaign Origin</h3>
                                    <p className="text-[11px] text-slate-500 font-medium">Source: <span className="font-bold text-slate-700">{lead.source || 'Meta Ad'}</span></p>
                                </div>
                            </div>
                            <div className="flex items-center gap-2">
                                <span className="text-[10px] font-extrabold text-slate-400">{isMetaOriginOpen ? 'Hide Details' : 'Show Details'}</span>
                                <ChevronDown size={16} className={`text-slate-400 transition-transform duration-200 ${isMetaOriginOpen ? 'rotate-180' : ''}`} />
                            </div>
                        </button>

                        {isMetaOriginOpen && (
                            <div className="p-4.5 pt-2 border-t border-slate-100 space-y-4 animate-in fade-in duration-200">
                                <div className="flex items-center justify-between pb-3 border-b border-slate-50">
                                    <span className="text-[10px] font-bold text-slate-400 uppercase">Lead Source</span>
                                    <span className="text-[10px] font-bold bg-blue-50 text-blue-600 px-2 py-0.5 rounded-md">{lead.source}</span>
                                </div>
                                {!isTeamMember && (
                                    <div className="flex items-center justify-between pb-3 border-b border-slate-50">
                                        <span className="text-[10px] font-bold text-slate-400 uppercase">Target Meta Pixel</span>
                                        {isLoadingPixels ? (
                                            <span className="text-[10px] text-slate-400 animate-pulse font-bold">Loading...</span>
                                        ) : (
                                            <select
                                                value={lead.pixel_id || ''}
                                                onChange={(e) => handleFieldUpdate('pixel_id', e.target.value || null)}
                                                className="bg-purple-50 text-purple-700 text-xs font-bold rounded-md border border-purple-200 px-2 py-1 outline-none cursor-pointer"
                                            >
                                                <option value="">Profile Default</option>
                                                {pixels.map(p => (
                                                    <option key={p.id} value={p.id}>{p.name}</option>
                                                ))}
                                            </select>
                                        )}
                                    </div>
                                )}
                                {/* Meta Ad Origin & Creative Preview */}
                                {(() => {
                                    const customFields = parseCustomFields(lead.custom_fields);
                                    const origin = customFields?.meta_ad_origin;
                                    const matchedProp = properties.find(p => 
                                        p.id === lead.property_id || 
                                        p.id === origin?.product_id || 
                                        (p.title && origin?.product_name && String(p.title).trim() === String(origin.product_name).trim()) ||
                                        (p.title && (lead.ad_name || '').toLowerCase().includes(String(p.title).toLowerCase().trim())) ||
                                        (p.title && (origin?.ad_name || '').toLowerCase().includes(String(p.title).toLowerCase().trim())) ||
                                        (p.title && (origin?.campaign_name || '').toLowerCase().includes(String(p.title).toLowerCase().trim()))
                                    );
                                    const productName = origin?.product_name || matchedProp?.title || null;
                                    const previewImageUrl = origin?.image_url || matchedProp?.image_url || (matchedProp?.images && matchedProp.images[0]) || null;
                                    const previewVideoUrl = origin?.video_url || null;

                                    const displayOrigin = origin || (lead.ad_name ? {
                                        ad_name: lead.ad_name.includes(' | ') ? lead.ad_name.split(' | ')[0] : lead.ad_name,
                                        campaign_name: lead.ad_name.includes(' | ') ? lead.ad_name.split(' | ')[1] : (lead.source || 'Meta Ad'),
                                        headline: matchedProp?.title || lead.ad_name,
                                        image_url: previewImageUrl,
                                        video_url: previewVideoUrl,
                                        source_url: 'https://www.facebook.com/ads/library/'
                                    } : null);

                                    const getLiveAdUrl = () => {
                                        if (!displayOrigin) return 'https://www.facebook.com/ads/library/';
                                        const rawUrl = displayOrigin.source_url;
                                        const adId = displayOrigin.ad_id || displayOrigin.source_id;
                                        if (rawUrl && rawUrl !== 'https://facebook.com' && rawUrl !== 'https://facebook.com/' && !rawUrl.endsWith('facebook.com')) {
                                            return rawUrl;
                                        }
                                        if (adId) {
                                            return `https://www.facebook.com/ads/library/?id=${adId}`;
                                        }
                                        return 'https://www.facebook.com/ads/library/';
                                    };

                                    const liveAdUrl = getLiveAdUrl();
                                    const finalImgUrl = displayOrigin?.image_url || previewImageUrl;
                                    const finalVidUrl = displayOrigin?.video_url || previewVideoUrl;

                                    return (
                                        <div className="space-y-3">
                                            {displayOrigin ? (
                                                <div className="p-3.5 bg-gradient-to-r from-indigo-50/90 via-blue-50/80 to-slate-50 border border-indigo-150 rounded-2xl shadow-xs space-y-3">
                                                    <div className="flex justify-between items-center">
                                                        <div className="flex items-center gap-1.5 text-[10px] font-black text-indigo-700 uppercase tracking-wider">
                                                            <Target size={13} className="text-indigo-500" /> Meta Ad Origin & Inventory Mapping
                                                        </div>
                                                        <a 
                                                            href={liveAdUrl} 
                                                            target="_blank" 
                                                            rel="noopener noreferrer" 
                                                            className="text-[9px] font-extrabold text-blue-600 hover:text-blue-800 hover:underline flex items-center gap-1"
                                                        >
                                                            🔗 Live Ad
                                                        </a>
                                                    </div>

                                                    {(finalImgUrl || finalVidUrl || displayOrigin.body) && (
                                                        <div className="flex items-start gap-3 bg-white p-2.5 rounded-xl border border-indigo-100/70 shadow-xs">
                                                            {(finalImgUrl || finalVidUrl) && (
                                                                <div 
                                                                    onClick={() => openMediaModal({ ...displayOrigin, image_url: finalImgUrl, video_url: finalVidUrl }, liveAdUrl)}
                                                                    className="relative group cursor-pointer shrink-0 rounded-lg overflow-hidden border border-slate-200 shadow-xs w-20 h-20 bg-slate-900 flex items-center justify-center"
                                                                    title="Click to enlarge creative"
                                                                >
                                                                    {finalVidUrl ? (
                                                                        <>
                                                                            <video src={fixR2Url(finalVidUrl)} className="w-full h-full object-cover opacity-90" />
                                                                            <div className="absolute inset-0 bg-black/30 flex items-center justify-center group-hover:bg-black/50 transition-colors">
                                                                                <span className="p-1 bg-white/90 rounded-full text-indigo-700 shadow-md text-xs font-black">▶</span>
                                                                            </div>
                                                                        </>
                                                                    ) : (
                                                                        <>
                                                                            <img src={fixR2Url(finalImgUrl)} alt="Ad Creative Preview" className="w-full h-full object-cover group-hover:scale-105 transition-transform" />
                                                                            <div className="absolute inset-0 bg-black/0 group-hover:bg-black/40 flex items-center justify-center transition-colors">
                                                                                <span className="opacity-0 group-hover:opacity-100 text-white font-extrabold text-[8px] bg-indigo-600/90 px-1.5 py-0.5 rounded shadow-xs">🔍 Zoom</span>
                                                                            </div>
                                                                        </>
                                                                    )}
                                                                </div>
                                                            )}
                                                            <div className="min-w-0 flex-1 text-xs">
                                                                <div className="flex justify-between items-start gap-2">
                                                                    <span className="font-extrabold text-indigo-950 block truncate text-xs">{displayOrigin.headline || displayOrigin.ad_name}</span>
                                                                    {(finalImgUrl || finalVidUrl) && (
                                                                        <button 
                                                                            onClick={() => openMediaModal({ ...displayOrigin, image_url: finalImgUrl, video_url: finalVidUrl }, liveAdUrl)}
                                                                            className="text-[10px] font-extrabold text-indigo-600 hover:text-indigo-800 underline shrink-0"
                                                                        >
                                                                            🔍 Enlarge
                                                                        </button>
                                                                    )}
                                                                </div>
                                                                {displayOrigin.body && <p className="text-slate-600 text-xs mt-1 leading-relaxed bg-slate-50/70 p-2 rounded-lg border border-slate-100">{displayOrigin.body}</p>}
                                                            </div>
                                                        </div>
                                                    )}

                                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px]">
                                                        {displayOrigin.ad_name && <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Ad Name</span><span className="font-extrabold text-indigo-950 truncate block">{displayOrigin.ad_name}</span></div>}
                                                        {displayOrigin.adset_name && <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Ad Set</span><span className="font-extrabold text-slate-800 truncate block">{displayOrigin.adset_name}</span></div>}
                                                        {(campaignName || displayOrigin.campaign_name) && <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Campaign</span><span className="font-extrabold text-slate-800 truncate block">{campaignName || displayOrigin.campaign_name}</span></div>}
                                                        {displayOrigin.headline && <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Ad Headline</span><span className="font-extrabold text-slate-800 truncate block">{displayOrigin.headline}</span></div>}
                                                    </div>

                                                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 bg-emerald-50/90 border border-emerald-200/80 p-2.5 rounded-xl text-xs">
                                                        <div className="flex items-center gap-2 min-w-0 flex-1">
                                                            <span className="p-1.5 bg-emerald-500 text-white rounded-lg font-black shrink-0 text-xs">📦</span>
                                                            <div className="min-w-0 flex-1">
                                                                <span className="text-[8px] font-black text-emerald-700 uppercase block tracking-wider">Mapped Inventory Product</span>
                                                                <span className="font-extrabold text-emerald-950 text-xs truncate block">{productName || 'Unmapped Product'}</span>
                                                            </div>
                                                        </div>
                                                        {properties.length > 0 && (
                                                            <select
                                                                value={lead.property_id || matchedProp?.id || ''}
                                                                onChange={(e) => handleAssignProduct(e.target.value || null)}
                                                                className="w-full sm:w-auto bg-white border border-emerald-300 text-emerald-900 rounded-lg px-2.5 py-1.5 text-xs font-bold shrink-0 outline-none hover:border-emerald-400 focus:ring-2 focus:ring-emerald-500/20 transition-all cursor-pointer shadow-xs"
                                                            >
                                                                <option value="">{productName ? 'Change Product...' : '+ Assign Product'}</option>
                                                                {properties.map((p: any) => (
                                                                    <option key={p.id} value={p.id}>{getPropertyDisplayLabel(p)}</option>
                                                                ))}
                                                                {(lead.property_id || matchedProp) && <option value="">None (Unassign)</option>}
                                                            </select>
                                                        )}
                                                    </div>
                                                </div>
                                            ) : (
                                                lead.ad_name && (
                                                    <p className="text-xs font-medium text-slate-600 bg-slate-50 p-2.5 rounded-xl border border-slate-100">
                                                        <span className="font-bold text-slate-400 block mb-0.5 text-[10px] uppercase">Campaign / Ad</span>
                                                        {lead.ad_name}
                                                    </p>
                                                )
                                            )}
                                        </div>
                                    );
                                })()}

                                {effectiveSummary && (
                                    <div className="mt-3 bg-linear-to-r from-purple-50/90 via-indigo-50/60 to-blue-50/40 p-3.5 rounded-xl border border-indigo-200/90 shadow-2xs space-y-1.5">
                                        <div className="flex items-center justify-between">
                                            <span className="text-[10px] font-black text-indigo-950 uppercase tracking-wider flex items-center gap-1.5">
                                                <span>🎙️</span> AI Voice Call Summary
                                            </span>
                                            {effectiveRecordingUrl && (
                                                <a
                                                    href={effectiveRecordingUrl}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="text-[10px] font-bold text-indigo-600 hover:text-indigo-800 underline"
                                                >
                                                    Listen Recording
                                                </a>
                                            )}
                                        </div>
                                        <p className="text-xs font-semibold text-slate-800 leading-relaxed whitespace-pre-wrap">
                                            {effectiveSummary}
                                        </p>
                                    </div>
                                )}

                                <div className="mt-2">
                                    <label className="text-[10px] font-bold text-slate-400 uppercase block mb-1.5 ml-1 flex items-center justify-between">
                                        <span>Static Notes</span>
                                        {/* Free text used to save only on blur, so typing a note
                                            and then switching away / locking the phone lost it with
                                            no warning - which is what "I wrote no further contact
                                            needed and it did not save" actually was. */}
                                        <span className={`text-[9px] font-bold normal-case ${notesSaveState === 'error' ? 'text-rose-500' : notesSaveState === 'saving' ? 'text-amber-500' : 'text-emerald-500'}`}>
                                            {notesSaveState === 'saving' ? 'Saving…' : notesSaveState === 'error' ? 'Not saved' : notesSaveState === 'saved' ? 'Saved' : ''}
                                        </span>
                                    </label>
                                    <textarea
                                        className="w-full bg-slate-50 p-3 rounded-xl text-sm border border-slate-100 outline-none resize-none"
                                        rows={2}
                                        value={notesDraft}
                                        onChange={(e) => {
                                            setNotesDraft(e.target.value)
                                            setNotesSaveState('saving')
                                        }}
                                        onBlur={(e) => void handleNotesChange(e.target.value)}
                                    />
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Google Calendar Booking Details */}
                    {lead.booked_time && (
                        <div className="bg-white p-4.5 rounded-2xl shadow-sm border border-slate-100 relative overflow-hidden">
                            <div className="absolute top-0 left-0 w-1 h-full bg-emerald-500" />
                            <h3 className="text-[10px] font-bold text-slate-500 uppercase ml-2 flex items-center gap-1.5 mb-2">
                                <span className="text-emerald-500 text-lg">📆</span> Google Calendar Booking
                            </h3>
                            {isEditingBooking ? (
                                <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 space-y-3 ml-2">
                                    <span className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider">Change Appointment Time</span>
                                    <div className="flex flex-wrap items-center gap-2">
                                        <input 
                                            type="datetime-local" 
                                            defaultValue={toLocalDateTimeString(lead.booked_time)} 
                                            onChange={(e) => setTempBookingTime(e.target.value)}
                                            className="bg-white border border-slate-200/80 p-2 rounded-lg text-xs font-bold outline-none"
                                        />
                                        <button 
                                            onClick={async () => {
                                                const timeToSave = tempBookingTime || toLocalDateTimeString(lead.booked_time)
                                                await handleUpdateBooking(timeToSave)
                                                setIsEditingBooking(false)
                                            }}
                                            className="bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black px-4.5 py-2 rounded-full transition-all shadow-sm"
                                        >
                                            Save
                                        </button>
                                        <button 
                                            onClick={() => setIsEditingBooking(false)}
                                            className="bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-black px-4.5 py-2 rounded-full transition-all shadow-sm"
                                        >
                                            Cancel
                                        </button>
                                    </div>
                                </div>
                            ) : (
                                <div className="bg-emerald-50/50 p-4 rounded-xl border border-emerald-100 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                                    <div>
                                        <span className="block text-xs font-medium text-slate-500">Scheduled Time</span>
                                        <span className="text-base font-extrabold text-slate-800">
                                            {(() => {
                                                const d = new Date(lead.booked_time);
                                                return !isNaN(d.getTime()) ? d.toLocaleString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
                                            })()}
                                        </span>
                                        {lead.meet_link && (
                                            <div className="mt-2 flex flex-col gap-0.5">
                                                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wide">Google Meet Video Link</span>
                                                <a href={lead.meet_link} target="_blank" rel="noopener noreferrer" className="text-xs font-bold text-blue-600 hover:text-blue-800 hover:underline break-all flex items-center gap-1">
                                                    🎥 {lead.meet_link}
                                                </a>
                                            </div>
                                        )}
                                    </div>
                                    <div className="flex flex-col sm:items-end gap-2 shrink-0 w-full sm:w-auto">
                                        <span className="text-xs font-black bg-emerald-500 text-white px-3 py-1 rounded-full uppercase tracking-wider text-center shrink-0">
                                            Confirmed
                                        </span>
                                        <div className="flex gap-2 mt-1 justify-end shrink-0">
                                            <button 
                                                onClick={() => {
                                                    setTempBookingTime(toLocalDateTimeString(lead.booked_time))
                                                    setIsEditingBooking(true)
                                                }}
                                                className="text-xs font-bold text-indigo-600 hover:text-indigo-850 underline transition-colors shrink-0"
                                            >
                                                Reschedule
                                            </button>
                                            <span className="text-slate-300 shrink-0">|</span>
                                            <button 
                                                onClick={handleDeleteBooking}
                                                className="text-xs font-bold text-red-500 hover:text-red-750 underline transition-colors shrink-0"
                                            >
                                                Cancel
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    )}

                    {/* Qualification & Custom Fields Card - Collapsible (Collapsed by default) */}
                    <div className="bg-white rounded-2xl shadow-sm border border-slate-200/80 overflow-hidden">
                        <button 
                            type="button"
                            onClick={() => setIsQualificationOpen(!isQualificationOpen)}
                            className="w-full p-4 flex items-center justify-between bg-white hover:bg-slate-50 transition-colors text-left"
                        >
                            <div className="flex items-center gap-2">
                                <span className="p-1.5 bg-emerald-50 text-emerald-600 rounded-xl font-black text-xs">📋</span>
                                <div>
                                    <h3 className="text-xs font-black text-slate-900 uppercase tracking-wider">Qualification Details & Custom Fields</h3>
                                    <p className="text-[11px] text-slate-500 font-medium">Budget, property preferences & custom fields</p>
                                </div>
                            </div>
                            <div className="flex items-center gap-2">
                                <span className="text-[10px] font-extrabold text-slate-400">{isQualificationOpen ? 'Hide Details' : 'Show Details'}</span>
                                <ChevronDown size={16} className={`text-slate-400 transition-transform duration-200 ${isQualificationOpen ? 'rotate-180' : ''}`} />
                            </div>
                        </button>

                        {isQualificationOpen && (
                            <div className="p-4.5 pt-2 border-t border-slate-100 space-y-4 animate-in fade-in duration-200">
                                <div className="flex justify-between items-center pb-3 border-b border-slate-100">
                                    <h3 className="text-xs font-black text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                                        <CheckCircle2 size={14} className="text-emerald-500" /> Qualification Details
                                    </h3>
                                    {!isAddingCustomField && (
                                        <button 
                                            onClick={() => setIsAddingCustomField(true)}
                                            className="bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-black px-3.5 py-1.5 rounded-full transition-all active:scale-95 shadow-sm"
                                        >
                                            + Add Custom Field
                                        </button>
                                    )}
                                </div>

                                {/* Inline Add Field Form */}
                                {isAddingCustomField && (
                                    <div className="bg-slate-50 p-4 rounded-xl border border-slate-200/60 space-y-3 animate-in slide-in-from-top-2 duration-200">
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                            <div>
                                                <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1 block">Field Name</label>
                                                <input 
                                                    type="text" 
                                                    value={newFieldKey}
                                                    onChange={(e) => setNewFieldKey(e.target.value)}
                                                    placeholder="e.g. City, Preferred Location"
                                                    className="w-full bg-white border border-slate-200/80 p-2 py-1.5 rounded-lg text-xs font-semibold outline-none focus:border-blue-400"
                                                />
                                            </div>
                                            <div>
                                                <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1 block">Value</label>
                                                <input 
                                                    type="text" 
                                                    value={newFieldValue}
                                                    onChange={(e) => setNewFieldValue(e.target.value)}
                                                    placeholder="e.g. Delhi, 3 BHK"
                                                    className="w-full bg-white border border-slate-200/80 p-2 py-1.5 rounded-lg text-xs font-semibold outline-none focus:border-blue-400"
                                                />
                                            </div>
                                        </div>
                                        <div className="flex justify-end gap-2 pt-1">
                                            <button 
                                                onClick={() => { setIsAddingCustomField(false); setNewFieldKey(''); setNewFieldValue(''); }}
                                                className="px-3 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-700 text-[10px] font-black rounded-lg transition-all"
                                            >
                                                Cancel
                                            </button>
                                            <button 
                                                onClick={handleAddCustomField}
                                                className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-black rounded-lg transition-all"
                                            >
                                                Add Field
                                            </button>
                                        </div>
                                    </div>
                                )}

                                 {/* Submitted Form Answers (From Meta Lead Form, Web Form, etc.) */}
                                {(() => {
                                    const cf = parseCustomFields(lead.custom_fields);

                                    const formatQuestionKey = (raw: any) => {
                                        const rawStr = typeof raw === 'string' ? raw : String(raw ?? '');
                                        let q = rawStr.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
                                        if (!q.endsWith('?') && !q.endsWith('.') && (
                                            q.toLowerCase().startsWith('what') || 
                                            q.toLowerCase().startsWith('how') || 
                                            q.toLowerCase().startsWith('which') || 
                                            q.toLowerCase().startsWith('when') || 
                                            q.toLowerCase().startsWith('where') || 
                                            q.toLowerCase().startsWith('are') || 
                                            q.toLowerCase().startsWith('do') ||
                                            q.toLowerCase().startsWith('is') ||
                                            q.toLowerCase().startsWith('can') ||
                                            q.toLowerCase().startsWith('you work as')
                                        )) {
                                            q = q + '?';
                                        }
                                        return q.charAt(0).toUpperCase() + q.slice(1);
                                    };

                                    const formatDisplayVal = (val: any) => {
                                        if (typeof val === 'string') {
                                            const trimmed = val.trim();
                                            if (trimmed.toLowerCase() === 'true') return 'Yes';
                                            if (trimmed.toLowerCase() === 'false') return 'No';
                                            if (trimmed.includes('_') && !trimmed.includes(' ') && !trimmed.includes('@') && !trimmed.includes('/')) {
                                                return trimmed.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
                                            }
                                            return trimmed;
                                        }
                                        if (val === true) return 'Yes';
                                        if (val === false) return 'No';
                                        if (typeof val === 'object' && val !== null) {
                                            return JSON.stringify(val);
                                        }
                                        return String(val ?? '');
                                    };

                                    const submittedAnswers: { question: string; answer: string; fieldKey: string }[] = [];
                                    const seenKeys = new Set<string>();

                                    // 1. From explicit cf.form_answers
                                    if (cf.form_answers && typeof cf.form_answers === 'object') {
                                        Object.entries(cf.form_answers).forEach(([k, v]) => {
                                            if (!isNaN(Number(k))) return; // Ignore numeric character indices
                                            const kLower = String(k).toLowerCase().trim();
                                            if (INTERNAL_SYSTEM_KEYS.has(kLower)) return;
                                            if (v !== undefined && v !== null && String(v).trim().length > 0) {
                                                seenKeys.add(kLower);
                                                submittedAnswers.push({
                                                    fieldKey: k,
                                                    question: formatQuestionKey(k),
                                                    answer: formatDisplayVal(v)
                                                });
                                            }
                                        });
                                    }

                                    // 2. From top-level custom_fields
                                    Object.entries(cf).forEach(([k, v]) => {
                                        if (!isNaN(Number(k))) return; // Ignore numeric character indices
                                        const kLower = String(k).toLowerCase().trim();
                                        if (INTERNAL_SYSTEM_KEYS.has(kLower) || seenKeys.has(kLower)) return;
                                        if (v !== undefined && v !== null && typeof v !== 'object') {
                                            const str = String(v).trim();
                                            if (str.length > 0) {
                                                seenKeys.add(kLower);
                                                submittedAnswers.push({
                                                    fieldKey: k,
                                                    question: formatQuestionKey(k),
                                                    answer: formatDisplayVal(v)
                                                });
                                            }
                                        }
                                    });

                                    /**
                                     * THE SAME FORM MUST LOOK THE SAME ON EVERY LEAD.
                                     *
                                     * Answers live in `custom_fields`, which is jsonb — Postgres does not
                                     * preserve key order there, and merges shift it again, so
                                     * `Object.entries` gave a different question order per lead. Measured:
                                     * two leads off "Nobogent 40s Master Video - High Intent" with the same
                                     * five questions produced "#1 Team size" on one and "#1 Market" on the
                                     * other.
                                     *
                                     * `form_field_order` is the form's true sequence, captured from Meta's
                                     * field_data at ingest. Where it exists we sort by it; where it does not
                                     * (older leads) we still sort deterministically, so the layout is at
                                     * least stable rather than whatever jsonb felt like returning.
                                     */
                                    const storedOrder: string[] = Array.isArray(cf.form_field_order)
                                        ? (cf.form_field_order as any[]).map((k) => String(k).toLowerCase().trim())
                                        : [];
                                    const orderRank = new Map(storedOrder.map((k, i) => [k, i]));
                                    const rankOf = (key: string) => {
                                        const r = orderRank.get(String(key).toLowerCase().trim());
                                        return r === undefined ? Number.MAX_SAFE_INTEGER : r;
                                    };
                                    submittedAnswers.sort((a, b) => {
                                        const ra = rankOf(a.fieldKey);
                                        const rb = rankOf(b.fieldKey);
                                        if (ra !== rb) return ra - rb;
                                        // Unknown keys (or no stored order): group them in a stable, readable order.
                                        return a.question.localeCompare(b.question);
                                    });

                                    if (submittedAnswers.length === 0) return null;

                                    return (
                                        <div className="bg-gradient-to-br from-blue-50/90 via-indigo-50/40 to-emerald-50/40 border border-blue-200/90 rounded-2xl p-4.5 space-y-3.5 shadow-xs">
                                            <div className="flex items-center justify-between flex-wrap gap-2">
                                                <div className="flex items-center gap-2.5 min-w-0">
                                                    <span className="p-2 bg-blue-600 text-white rounded-xl text-xs font-black shrink-0 shadow-xs">
                                                        📝
                                                    </span>
                                                    <div>
                                                        <div className="flex items-center gap-2 flex-wrap">
                                                            <h4 className="text-xs font-black text-slate-800 uppercase tracking-wider">
                                                                Submitted Form Answers
                                                            </h4>
                                                            <span className="text-[10px] font-black text-blue-700 bg-blue-100 border border-blue-200 px-2.5 py-0.5 rounded-full shadow-2xs">
                                                                {lead.form_name || (lead.facebook_lead_id ? 'Meta Instant Form' : 'Lead Form')}
                                                            </span>
                                                        </div>
                                                        <p className="text-[11px] text-slate-500 font-medium">Exact questions answered and submitted by the prospect</p>
                                                    </div>
                                                </div>
                                                <span className="text-[10px] font-black px-3 py-1 rounded-full border shadow-2xs bg-emerald-500 text-white border-emerald-600 flex items-center gap-1.5">
                                                    <Check size={12} className="stroke-[3]" /> {submittedAnswers.length} Form Answers Verified
                                                </span>
                                            </div>

                                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                                                {submittedAnswers.map((item, idx) => (
                                                    <div key={idx} className="bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs space-y-1.5 hover:border-blue-300 transition-colors">
                                                        <div className="flex items-start justify-between gap-1.5">
                                                            <span className="text-[11px] font-extrabold text-slate-600 leading-snug">
                                                                <span className="text-blue-600 font-black mr-1">#{idx + 1}</span> {item.question}
                                                            </span>
                                                            <span className="text-[9px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded shrink-0 flex items-center gap-1">
                                                                <Check size={10} className="stroke-[3]" /> Lead Answer
                                                            </span>
                                                        </div>
                                                        <div className="text-xs font-black text-slate-900 bg-slate-50/80 px-3 py-2 rounded-lg border border-slate-100 break-words">
                                                            {item.answer}
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    );
                                })()}

                                {/* Qualification Flow / Criteria (Protected Read-Only by Default) */}
                                {flowQuestions && flowQuestions.length > 0 && (() => {
                                    const cf = parseCustomFields(lead.custom_fields);
                                    const normalizedFlow = flowQuestions.map((q: any, idx: number) => normalizeQualifyingQuestion(q, idx));
                                    let answeredCount = 0;

                                    normalizedFlow.forEach((q) => {
                                        const qKey = q.key;
                                        const qClean = q.question.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 30);
                                        const val = cf[qKey] || cf[qClean] || 
                                            (qKey === 'budget' ? (cf.budget || lead.budget) : undefined) ||
                                            (qKey === 'timeline' ? (cf.timeline || lead.timeline) : undefined) ||
                                            (qKey === 'property_type' ? (cf.property_type || cf.interested_property) : undefined);
                                        if (val !== undefined && val !== null && String(val).trim().length > 0) answeredCount++;
                                    });
                                    const isAllDone = answeredCount >= normalizedFlow.length || cf.qualification_completed;

                                    return (
                                        <div className="bg-gradient-to-r from-emerald-50/70 via-teal-50/50 to-slate-50 border border-emerald-200/80 rounded-2xl p-4 space-y-3.5 shadow-xs">
                                            <div className="flex items-center justify-between flex-wrap gap-2">
                                                <div className="flex items-center gap-2 min-w-0">
                                                    <span className="p-1.5 bg-emerald-600 text-white rounded-lg text-xs font-black shrink-0">🎯</span>
                                                    <div>
                                                        <h4 className="text-xs font-black text-slate-800 uppercase tracking-wider">{linkedFlowName || 'Qualification Questions'}</h4>
                                                        <p className="text-[10px] text-slate-500 font-medium">
                                                            {isEditingFlowQuestions ? '✏️ Edit Mode Active — Click options or type answers to update' : 'View qualification criteria • Click Edit Answers to change'}
                                                        </p>
                                                    </div>
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    <span className={`text-[10px] font-black px-2.5 py-1 rounded-full border shadow-xs ${
                                                        isAllDone 
                                                            ? 'bg-emerald-500 text-white border-emerald-600' 
                                                            : 'bg-amber-100 text-amber-800 border-amber-300'
                                                    }`}>
                                                        {isAllDone ? '✅ Complete (+40 pts)' : `${answeredCount}/${normalizedFlow.length} Answered`}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        onClick={() => setIsEditingFlowQuestions(!isEditingFlowQuestions)}
                                                        className={`text-[10px] font-black px-2.5 py-1 rounded-lg border transition-all flex items-center gap-1 shadow-2xs cursor-pointer ${
                                                            isEditingFlowQuestions
                                                                ? 'bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-700 ring-2 ring-emerald-300'
                                                                : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-300'
                                                        }`}
                                                    >
                                                        {isEditingFlowQuestions ? (
                                                            <>
                                                                <Check size={11} className="stroke-[3]" />
                                                                <span>Done Editing</span>
                                                            </>
                                                        ) : (
                                                            <>
                                                                <Pencil size={10} />
                                                                <span>Edit Answers</span>
                                                            </>
                                                        )}
                                                    </button>
                                                </div>
                                            </div>

                                            {isEditingFlowQuestions && (
                                                <div className="bg-amber-50 border border-amber-200/80 rounded-xl px-3 py-2 text-[10px] font-bold text-amber-900 flex items-center justify-between">
                                                    <span>⚠️ Edit Mode is ON: Click an option or edit answer values. Changes save automatically.</span>
                                                    <button 
                                                        type="button" 
                                                        onClick={() => setIsEditingFlowQuestions(false)} 
                                                        className="text-amber-800 hover:underline font-extrabold"
                                                    >
                                                        Finish
                                                    </button>
                                                </div>
                                            )}

                                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                                                {normalizedFlow.map((q, idx) => {
                                                    const qKey = String(q.key || `custom_q_${idx}`);
                                                    const qText = String(q.question || q.text || `Question ${idx + 1}`);
                                                    const qClean = qText.toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 30);
                                                    let rawVal = cf[qKey] || cf[qClean] || 
                                                        (qKey === 'budget' ? (cf.budget || lead.budget) : undefined) ||
                                                        (qKey === 'timeline' ? (cf.timeline || lead.timeline) : undefined) ||
                                                        (qKey === 'property_type' ? (cf.property_type || cf.interested_property) : undefined) || '';
                                                    const rawOpts = Array.isArray(q.options) ? q.options : [];
                                                    const options: string[] = rawOpts.map((o: any) => {
                                                        if (typeof o === 'string') return o;
                                                        if (o && typeof o === 'object') return o.label || o.text || o.title || o.value || JSON.stringify(o);
                                                        return String(o ?? '');
                                                    }).filter(Boolean);
                                                    const isSaving = savingQuestionKey === qKey;

                                                    // Auto-link to form answers if question not yet assigned
                                                    if (!rawVal && cf.form_answers && typeof cf.form_answers === 'object') {
                                                        const qCleanSimple = qText.toLowerCase().replace(/[^a-z0-9]/g, '');
                                                        for (const [fKey, fVal] of Object.entries(cf.form_answers)) {
                                                            const fKeySimple = String(fKey || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                                                            if (fKeySimple.includes(qCleanSimple) || qCleanSimple.includes(fKeySimple)) {
                                                                rawVal = fVal;
                                                                break;
                                                            }
                                                            if (options.length > 0 && fVal !== undefined && fVal !== null) {
                                                                const fValStr = String(fVal).toLowerCase();
                                                                const matchedOpt = options.find(o => {
                                                                    const oLower = String(o || '').toLowerCase();
                                                                    return fValStr.includes(oLower) || oLower.includes(fValStr);
                                                                });
                                                                if (matchedOpt) {
                                                                    rawVal = matchedOpt;
                                                                    break;
                                                                }
                                                            }
                                                        }
                                                    }

                                                    return (
                                                        <div key={idx} className="bg-white p-3 rounded-xl border border-slate-200/90 shadow-xs space-y-2">
                                                            <div className="flex items-start justify-between gap-1">
                                                                <span className="text-[10px] font-extrabold text-slate-700 leading-snug">
                                                                    <span className="text-emerald-600 font-black mr-1">Q{idx + 1}.</span> {qText}
                                                                </span>
                                                                {rawVal ? (
                                                                    <span className="text-[9px] font-black text-emerald-600 bg-emerald-50 px-1.5 py-0.5 rounded shrink-0">Answered</span>
                                                                ) : (
                                                                    <span className="text-[9px] font-bold text-slate-400 bg-slate-100 px-1.5 py-0.5 rounded shrink-0">Pending</span>
                                                                )}
                                                            </div>

                                                            {options.length > 0 ? (
                                                                <div className="flex flex-wrap gap-1.5 pt-1">
                                                                    {options.map((opt: any, oIdx) => {
                                                                        const optStr = typeof opt === 'string' ? opt : (opt && typeof opt === 'object' ? (opt.label || opt.text || opt.title || opt.value || JSON.stringify(opt)) : String(opt ?? ''));
                                                                        const isSelected = String(rawVal ?? '').toLowerCase().trim() === optStr.toLowerCase().trim();
                                                                        if (!isEditingFlowQuestions) {
                                                                            // Protected Read-Only View (NO ACCIDENTAL CLICKS)
                                                                            return (
                                                                                <span
                                                                                    key={oIdx}
                                                                                    className={`text-[10px] font-extrabold px-2.5 py-1 rounded-lg border select-none transition-all ${
                                                                                        isSelected
                                                                                            ? 'bg-emerald-600 text-white border-emerald-700 shadow-2xs font-black ring-1 ring-emerald-400'
                                                                                            : 'bg-slate-50 text-slate-400 border-slate-200 opacity-60'
                                                                                    }`}
                                                                                >
                                                                                    {isSelected && '✓ '} {optStr}
                                                                                </span>
                                                                            );
                                                                        }

                                                                        // Interactive in explicit Edit Mode
                                                                        return (
                                                                            <button
                                                                                key={oIdx}
                                                                                type="button"
                                                                                disabled={isSaving}
                                                                                onClick={() => handleUpdateQualificationAnswer(qKey, optStr)}
                                                                                className={`text-[10px] font-bold px-2.5 py-1 rounded-lg border transition-all cursor-pointer ${
                                                                                    isSelected
                                                                                        ? 'bg-emerald-600 text-white border-emerald-700 shadow-xs ring-2 ring-emerald-300'
                                                                                        : 'bg-slate-50 hover:bg-emerald-50 hover:border-emerald-300 text-slate-700 border-slate-200'
                                                                                }`}
                                                                            >
                                                                                {isSelected && '✓ '} {optStr}
                                                                            </button>
                                                                        );
                                                                    })}
                                                                </div>
                                                            ) : (
                                                                <div className="pt-1">
                                                                    {!isEditingFlowQuestions ? (
                                                                        <div className="w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-800">
                                                                            {typeof rawVal === 'object' && rawVal !== null ? JSON.stringify(rawVal) : (rawVal || <span className="text-slate-400 italic font-normal">Pending prospect response...</span>)}
                                                                        </div>
                                                                    ) : (
                                                                        <input
                                                                            type="text"
                                                                            defaultValue={typeof rawVal === 'object' && rawVal !== null ? JSON.stringify(rawVal) : String(rawVal ?? '')}
                                                                            placeholder="Type prospect answer..."
                                                                            onBlur={(e) => {
                                                                                if (e.target.value !== rawVal) {
                                                                                    handleUpdateQualificationAnswer(qKey, e.target.value.trim());
                                                                                }
                                                                            }}
                                                                            onKeyDown={(e) => {
                                                                                if (e.key === 'Enter') {
                                                                                    handleUpdateQualificationAnswer(qKey, (e.target as HTMLInputElement).value.trim());
                                                                                }
                                                                            }}
                                                                            className="w-full bg-white border border-emerald-400 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:ring-2 focus:ring-emerald-200"
                                                                        />
                                                                    )}
                                                                </div>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    );
                                })()}

                                {/* Custom Fields Grid & Meta Ad Origin */}
                                {(() => {
                                    const customFields = parseCustomFields(lead.custom_fields);
                                    const origin = customFields?.meta_ad_origin;

                                    // Collect form questions already presented so they are not duplicated here
                                    const seenFormAnswerKeys = new Set<string>();
                                    if (customFields.form_answers && typeof customFields.form_answers === 'object') {
                                        Object.keys(customFields.form_answers).forEach(k => seenFormAnswerKeys.add(k.toLowerCase().trim()));
                                    }
                                    const hasInstantForm = !!(lead.form_name || lead.facebook_lead_id || customFields.is_instant_form);

                                    const entries = Object.entries(customFields).filter(([k, v]) => {
                                        if (!isNaN(Number(k))) return false;
                                        const kLower = k.toLowerCase().trim();
                                        if (INTERNAL_SYSTEM_KEYS.has(kLower)) return false;
                                        if (seenFormAnswerKeys.has(kLower)) return false;
                                        if (v === undefined || v === null || String(v).trim().length === 0) return false;
                                        // For instant forms, questions are rendered in the Submitted Form Answers card above
                                        if (hasInstantForm && (
                                            kLower.includes('?') || 
                                            kLower.startsWith('what') || 
                                            kLower.startsWith('when') || 
                                            kLower.startsWith('where') || 
                                            kLower.startsWith('which') || 
                                            kLower.startsWith('are') || 
                                            kLower.startsWith('you_work_as') ||
                                            kLower === 'city'
                                        )) {
                                            return false;
                                        }
                                        return true;
                                    });
                                    const matchedProp = properties.find(p => p.id === lead.property_id || p.id === origin?.product_id || p.title === origin?.product_name);
                                    const productName = origin?.product_name || matchedProp?.title || null;

                                    return (
                                        <div className="space-y-4">
                                             {!origin && properties.length > 0 && (
                                                 <div className="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200 p-3 rounded-2xl text-[10px]">
                                                     <div className="flex items-center gap-2 min-w-0 flex-1">
                                                         <span className="p-1.5 bg-slate-400 text-white rounded-lg font-black shrink-0">📦</span>
                                                         <div className="min-w-0 flex-1">
                                                             <span className="text-[8px] font-bold text-slate-500 uppercase block tracking-wider">Inventory Product</span>
                                                             <span className="font-bold text-slate-800 text-xs truncate block">{productName || 'Unmapped Product'}</span>
                                                         </div>
                                                     </div>
                                                     <select
                                                         value={lead.property_id || matchedProp?.id || ''}
                                                         onChange={(e) => handleAssignProduct(e.target.value || null)}
                                                         className="text-[11px] font-extrabold bg-white border border-slate-300 text-slate-700 rounded-lg px-2.5 py-1.5 outline-none cursor-pointer hover:border-slate-400 shrink-0 shadow-xs"
                                                     >
                                                         <option value="">{productName ? 'Change Product...' : '+ Assign Product'}</option>
                                                         {properties.map((p: any) => (
                                                             <option key={p.id} value={p.id}>{p.title}</option>
                                                         ))}
                                                         {(lead.property_id || matchedProp) && <option value="">None (Unassign)</option>}
                                                     </select>
                                                 </div>
                                             )}

                                            {entries.length > 0 ? (
                                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                                    {entries.map(([key, value]) => {
                                                        const cleanKey = key.replace(/_+/g, ' ').trim();
                                                        const cleanVal = typeof value === 'object' && value !== null 
                                                            ? JSON.stringify(value) 
                                                            : String(value).replace(/^_+|_+$/g, '').replace(/_+/g, ' ').trim();
                                                        return (
                                                            <div key={key} className="bg-slate-50 p-3 rounded-xl border border-slate-100 flex justify-between items-start group">
                                                                <div className="min-w-0 flex-1">
                                                                    <span className="block text-[9px] font-bold text-slate-400 uppercase mb-1">{cleanKey}</span>
                                                                    <span className="text-xs font-bold text-slate-700 break-words whitespace-normal capitalize">
                                                                        {cleanVal}
                                                                    </span>
                                                                </div>
                                                                <button 
                                                                    onClick={() => handleDeleteCustomField(key)}
                                                                    className="text-slate-300 hover:text-red-500 p-1 opacity-0 group-hover:opacity-100 transition-opacity shrink-0 ml-2"
                                                                    title="Delete custom field"
                                                                >
                                                                    <X size={14} />
                                                                </button>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            ) : !origin && (
                                                <div className="text-center py-6 text-xs text-slate-400 font-medium">
                                                    No additional custom fields added yet.
                                                </div>
                                            )}
                                        </div>
                                    );
                                })()}
                            </div>
                        )}
                    </div>

                    {/* Voice Agent Call Details Card - Collapsible (Collapsed by default) */}
                    <div className="bg-white rounded-2xl shadow-sm border border-slate-200/80 overflow-hidden">
                        <button 
                            type="button"
                            onClick={() => setIsVoiceDetailsOpen(!isVoiceDetailsOpen)}
                            className="w-full p-4 flex items-center justify-between bg-white hover:bg-slate-50 transition-colors text-left"
                        >
                            <div className="flex items-center gap-2">
                                <span className="p-1.5 bg-purple-50 text-purple-600 rounded-xl font-black text-xs">🎙️</span>
                                <div>
                                    <h3 className="text-xs font-black text-slate-900 uppercase tracking-wider">AI Voice Agent Call Details</h3>
                                    <p className="text-[11px] text-slate-500 font-medium">
                                        Status: <span className="font-bold text-indigo-600 font-mono">{(lead.voice_call_status || 'not_called').replace(/_/g, ' ')}</span>
                                    </p>
                                </div>
                            </div>
                            <div className="flex items-center gap-2">
                                <span className="text-[10px] font-extrabold text-slate-400">{isVoiceDetailsOpen ? 'Hide Details' : 'Show Details'}</span>
                                <ChevronDown size={16} className={`text-slate-400 transition-transform duration-200 ${isVoiceDetailsOpen ? 'rotate-180' : ''}`} />
                            </div>
                        </button>

                        {isVoiceDetailsOpen && (
                            <div className="p-4.5 pt-2 border-t border-slate-100 space-y-4 animate-in fade-in duration-200">
                                <div className="flex justify-between items-center pb-3 border-b border-slate-100">
                                    <h3 className="text-xs font-black text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                                        🎙️ Voice Agent Call Details
                                    </h3>
                                    {lead.phone && (
                                        <div className="flex gap-2">
                                            {leadHistory.some(h => h.description && h.description.startsWith('🎙️ CALL_JSON:')) && (
                                                <button 
                                                    onClick={() => setIsAllHistoryModalOpen(true)}
                                                    className="bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-black px-4.5 py-2 rounded-full transition-all flex items-center gap-1.5 active:scale-95 shadow-sm"
                                                >
                                                    <History size={12} /> Call History
                                                </button>
                                            )}
                                            <button 
                                                type="button"
                                                onClick={() => setIsVoipModalOpen(true)}
                                                className="bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white text-xs font-black px-4 py-2 rounded-full transition-all flex items-center gap-1.5 active:scale-95 shadow-sm cursor-pointer"
                                                title="Initiate In-Browser VoIP Call via Vobiz (Recorded & Transcribed)"
                                            >
                                                <Phone size={12} className="fill-current text-white" /> VoIP Softphone
                                            </button>
                                            {currentUserRole !== 'agent' && !isTeamMember && (
                                                <button 
                                                    onClick={handleTriggerCall}
                                                    disabled={isCalling || lead.voice_call_status === 'calling'}
                                                    className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-black px-4 py-2 rounded-full transition-all flex items-center gap-1.5 active:scale-95 shadow-sm"
                                                >
                                                    {isCalling || lead.voice_call_status === 'calling' ? (
                                                        <>
                                                            <Loader2 size={12} className="animate-spin text-white" /> Calling...
                                                        </>
                                                    ) : (
                                                        <>
                                                            <Phone size={12} /> Call via AI
                                                        </>
                                                    )}
                                                </button>
                                            )}
                                        </div>
                                    )}
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                                    <div className="bg-slate-50 p-3 rounded-xl border border-slate-100/50">
                                        <span className="block text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1">Call Status</span>
                                        <span className={`font-black uppercase tracking-wider ${
                                            lead.voice_call_status === 'completed' ? 'text-emerald-600' : 
                                            lead.voice_call_status === 'calling' ? 'text-indigo-600 animate-pulse' : 
                                            lead.voice_call_status === 'scheduled_retry' ? 'text-amber-500 animate-pulse' :
                                            lead.voice_call_status === 'scheduled_callback' ? 'text-blue-500 animate-pulse' :
                                            ['failed', 'failed_max_retries'].includes(lead.voice_call_status || '') ? 'text-red-500' : 
                                            'text-slate-500'
                                        }`}>
                                            ● {(lead.voice_call_status || 'not_called').replace(/_/g, ' ')}
                                        </span>
                                    </div>

                                    <div className="bg-slate-50 p-3 rounded-xl border border-slate-100/50 flex justify-between items-center">
                                        <div>
                                            <span className="block text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1">Calling Queue</span>
                                            <span className={`font-black uppercase tracking-wider ${lead.calling_enabled !== false ? 'text-emerald-600' : 'text-red-500'}`}>
                                                {lead.calling_enabled !== false ? 'Active' : 'Stopped'}
                                            </span>
                                        </div>
                                        <label className="relative inline-flex items-center cursor-pointer">
                                            <input 
                                                type="checkbox" 
                                                checked={lead.calling_enabled !== false} 
                                                onChange={(e) => handleToggleCallingEnabled(e.target.checked)}
                                                className="sr-only peer"
                                            />
                                            <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
                                        </label>
                                    </div>

                                    <div className="bg-slate-50 p-3 rounded-xl border border-slate-100/50 flex justify-between items-center">
                                        <div>
                                            <span className="block text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1">WhatsApp Auto-Messaging</span>
                                            <span className={`font-black uppercase tracking-wider ${lead.whatsapp_enabled !== false ? 'text-emerald-600' : 'text-red-500'}`}>
                                                {lead.whatsapp_enabled !== false ? 'Active' : 'Stopped'}
                                            </span>
                                        </div>
                                        <label className="relative inline-flex items-center cursor-pointer">
                                            <input 
                                                type="checkbox" 
                                                checked={lead.whatsapp_enabled !== false} 
                                                onChange={(e) => handleToggleWhatsAppEnabled(e.target.checked)}
                                                className="sr-only peer"
                                            />
                                            <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-emerald-600"></div>
                                        </label>
                                    </div>

                                    {lead.voice_call_scheduled_at && (
                                        <div className="bg-amber-50/50 p-3 rounded-xl border border-amber-100 relative overflow-hidden flex flex-col justify-between min-h-[90px]">
                                            {isEditingCallback ? (
                                                <div className="space-y-1.5 w-full">
                                                    <span className="block text-[9px] font-bold text-amber-800 uppercase tracking-wider">Change Callback Time</span>
                                                    <div className="flex flex-col gap-1 w-full">
                                                        <input 
                                                            type="datetime-local" 
                                                            defaultValue={toLocalDateTimeString(lead.voice_call_scheduled_at)} 
                                                            onChange={(e) => setTempCallbackTime(e.target.value)}
                                                            className="bg-white border border-amber-200 p-1 py-0.5 rounded text-[11px] font-bold outline-none w-full"
                                                        />
                                                        <div className="flex gap-1.5 mt-0.5">
                                                            <button 
                                                                onClick={async () => {
                                                                    const timeToSave = tempCallbackTime || toLocalDateTimeString(lead.voice_call_scheduled_at)
                                                                    await handleUpdateCallback(timeToSave)
                                                                    setIsEditingCallback(false)
                                                                }}
                                                                className="bg-amber-600 hover:bg-amber-700 text-white text-[9px] font-bold px-2 py-1 rounded"
                                                            >
                                                                Save
                                                            </button>
                                                            <button 
                                                                onClick={() => setIsEditingCallback(false)}
                                                                className="bg-amber-100 hover:bg-amber-200 text-amber-900 text-[9px] font-bold px-2 py-1 rounded"
                                                            >
                                                                Cancel
                                                            </button>
                                                        </div>
                                                    </div>
                                                </div>
                                            ) : (
                                                <div className="flex flex-col justify-between h-full w-full">
                                                    <div>
                                                        <span className="block text-[9px] font-bold text-amber-800 uppercase tracking-wider mb-1">Scheduled Callback</span>
                                                        <span className="font-extrabold text-amber-950 block">
                                                            {(() => {
                                                                const d = new Date(lead.voice_call_scheduled_at);
                                                                return !isNaN(d.getTime()) ? d.toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : '';
                                                            })()}
                                                        </span>
                                                    </div>
                                                    <div className="flex gap-2 mt-1.5">
                                                        <button 
                                                            onClick={() => {
                                                                setTempCallbackTime(toLocalDateTimeString(lead.voice_call_scheduled_at))
                                                                setIsEditingCallback(true)
                                                            }}
                                                            className="text-[10px] font-bold text-indigo-600 hover:text-indigo-850 underline transition-colors"
                                                        >
                                                            Reschedule
                                                        </button>
                                                        <span className="text-amber-200">|</span>
                                                        <button 
                                                            onClick={handleDeleteCallback}
                                                            className="text-[10px] font-bold text-red-500 hover:text-red-750 underline transition-colors"
                                                        >
                                                            Cancel
                                                        </button>
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>

                                {effectiveSummary && (
                                    <div className="bg-slate-50/70 p-4 rounded-xl border border-slate-200/70">
                                        <span className="block text-[9px] font-black text-indigo-700 uppercase tracking-wider mb-1 flex items-center gap-1">
                                            ✨ AI Call Summary
                                        </span>
                                        <p className="text-xs font-semibold text-slate-700 leading-relaxed">
                                            {effectiveSummary}
                                        </p>
                                    </div>
                                )}

                                {effectiveRecordingUrl ? (
                                    <div className="bg-linear-to-r from-purple-50/80 via-indigo-50/60 to-blue-50/50 p-4 rounded-2xl border border-indigo-100 shadow-xs space-y-2.5">
                                        <div className="flex items-center justify-between">
                                            <div className="flex items-center gap-2">
                                                <span className="p-1 bg-indigo-600 text-white rounded-lg text-xs">🎙️</span>
                                                <span className="text-[11px] font-black text-indigo-950 uppercase tracking-wider">
                                                    Call Audio Recording
                                                </span>
                                                <span className="text-[9px] font-black bg-indigo-200/80 text-indigo-800 px-2 py-0.5 rounded-full uppercase">
                                                    MP3
                                                </span>
                                            </div>
                                            <a 
                                                href={effectiveRecordingUrl.includes('media.vobiz.ai') ? `/api/voice/recording/stream?url=${encodeURIComponent(effectiveRecordingUrl)}&leadId=${lead.id}` : effectiveRecordingUrl} 
                                                target="_blank" 
                                                rel="noreferrer" 
                                                download={`call_${lead.name || lead.phone || 'recording'}.mp3`}
                                                className="text-[11px] font-bold text-indigo-600 hover:text-indigo-800 transition-colors flex items-center gap-1 hover:underline cursor-pointer"
                                            >
                                                Download MP3
                                            </a>
                                        </div>
                                        <audio 
                                            key={effectiveRecordingUrl}
                                            controls 
                                            preload="metadata"
                                            // @ts-ignore
                                            playsInline
                                            src={effectiveRecordingUrl.includes('media.vobiz.ai') ? `/api/voice/recording/stream?url=${encodeURIComponent(effectiveRecordingUrl)}&leadId=${lead.id}` : effectiveRecordingUrl} 
                                            className="w-full h-10 rounded-xl outline-none shadow-xs bg-white" 
                                        />
                                    </div>
                                ) : (lead.voice_call_status === 'completed' || effectiveTranscript.length > 0) ? (
                                    <div className="bg-slate-50 border border-slate-200/80 p-3 rounded-xl flex items-center justify-between text-xs">
                                        <span className="text-slate-500 font-medium flex items-center gap-2">
                                            <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                                            Audio recording being finalized by carrier (will appear here shortly)
                                        </span>
                                    </div>
                                ) : null}

                                {effectiveTranscript.length > 0 && (
                                    <div className="pt-3 border-t border-slate-100 space-y-3">
                                        <div className="flex items-center justify-between">
                                            <span className="text-xs font-black text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                                                💬 Full Call Transcript
                                                <span className="text-[10px] font-extrabold text-indigo-700 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-full">
                                                    {cleanTranscript(effectiveTranscript).length} messages
                                                </span>
                                            </span>
                                            <button 
                                                type="button"
                                                onClick={() => setShowTranscript(!showTranscript)}
                                                className="text-xs text-indigo-600 hover:text-indigo-800 font-bold transition-colors cursor-pointer"
                                            >
                                                {showTranscript ? 'Hide' : 'View'} transcript
                                            </button>
                                        </div>
                                        {showTranscript && (
                                            <div className="p-4 bg-slate-50 border border-slate-200/70 rounded-2xl max-h-80 overflow-y-auto space-y-3.5 custom-scrollbar shadow-inner">
                                                {cleanTranscript(effectiveTranscript).map((msg: any, index: number) => (
                                                    <div key={index} className={`flex flex-col ${msg.role === 'agent' ? 'items-start' : 'items-end'}`}>
                                                        <span className="text-[9px] font-black uppercase tracking-wider text-slate-400 mb-1 flex items-center gap-1">
                                                            {msg.role === 'agent' ? '🎙️ AI Voice Agent' : `👤 ${lead.name || 'Lead'}`}
                                                        </span>
                                                        <span className={`text-xs p-3.5 rounded-2xl max-w-[85%] font-medium leading-relaxed shadow-xs ${
                                                            msg.role === 'agent' 
                                                                ? 'bg-white text-slate-800 border border-slate-200/70 rounded-tl-none' 
                                                                : 'bg-indigo-600 text-white rounded-tr-none'
                                                        }`}>
                                                            {msg.message}
                                                        </span>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>



                    {/* Stages */}
                    <div>
                        <label className="text-[10px] font-bold text-slate-400 uppercase ml-1 block mb-2">Pipeline Stage</label>
                        <div className="flex flex-wrap gap-2">
                            {STAGES.map(stage => (
                                <button key={stage} onClick={() => updateStage(stage)} className={`py-2 px-3.5 rounded-xl text-xs font-bold border transition-all ${lead.pipeline_stage === stage ? 'bg-slate-900 text-white border-slate-900 shadow-md' : 'bg-white text-slate-600 border-slate-200'}`}>
                                    {stage}
                                </button>
                            ))}
                        </div>
                    </div>

                    {/* Reminders */}
                    <div className="bg-white p-4.5 rounded-2xl shadow-sm border border-slate-100 relative overflow-hidden">
                        <div className="absolute top-0 left-0 w-1 h-full bg-amber-400" />
                        <label className="text-[10px] font-bold text-slate-500 uppercase ml-2 flex items-center gap-1 mb-2">
                            <Clock size={12} className="text-amber-500" /> Set Follow-up Reminder
                        </label>
                        <div className="flex gap-2 w-full pl-1">
                            <input type="datetime-local" value={reminderDate} onChange={e => setReminderDate(e.target.value)} className="flex-1 min-w-0 bg-slate-50 p-2.5 rounded-xl text-sm border outline-none" />
                            <button onClick={handleSetReminder} className="bg-amber-100 text-amber-700 px-5 rounded-xl text-xs font-bold shrink-0 hover:bg-amber-200 transition-colors">Set Alert</button>
                        </div>
                    </div>

                </div>

                {/* Right Column: Activity Log & WhatsApp Chat */}
                <div className="lg:col-span-5 xl:col-span-4 flex flex-col">
                    <div className="bg-white rounded-2xl sm:rounded-[2rem] shadow-sm border border-slate-200 flex flex-col h-full overflow-hidden sticky top-24">
                        {/* Tab Switcher */}
                        <div className="p-3 border-b border-slate-100 bg-white">
                            <div className="flex bg-slate-100 p-1 rounded-xl w-full">
                                <button
                                    onClick={() => setActiveSideTab('activity')}
                                    className={`flex-1 py-2 px-3 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                                        activeSideTab === 'activity'
                                            ? 'bg-white text-slate-900 shadow-xs'
                                            : 'text-slate-500 hover:text-slate-800'
                                    }`}
                                >
                                    <Clock size={14} />
                                    <span>Activity Log</span>
                                    <span className="text-[10px] bg-slate-200 text-slate-700 font-extrabold px-1.5 py-0.2 rounded-full">
                                        {visibleLeadHistory.length}
                                    </span>
                                </button>
                                <button
                                    onClick={() => setActiveSideTab('chat')}
                                    className={`flex-1 py-2 px-3 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                                        activeSideTab === 'chat'
                                            ? 'bg-white text-emerald-700 shadow-xs'
                                            : 'text-slate-500 hover:text-slate-800'
                                    }`}
                                >
                                    <MessageCircle size={14} className="text-emerald-600" />
                                    <span>WhatsApp Chat</span>
                                    <span className={`text-[10px] font-extrabold px-1.5 py-0.2 rounded-full ${
                                        whatsappMessages.length > 0 ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                                    }`}>
                                        {whatsappMessages.length}
                                    </span>
                                </button>
                            </div>
                        </div>

                        {activeSideTab === 'activity' ? (
                            <>
                                {/* Timeline Log */}
                                <div className="p-5 flex-1 overflow-y-auto max-h-[50vh] lg:max-h-[calc(100vh-350px)] custom-scrollbar">
                                    <div className="space-y-5 relative before:absolute before:inset-0 before:ml-[22px] before:-translate-x-px before:h-full before:w-[2px] before:bg-slate-200 before:rounded-full">
                                        {visibleLeadHistory.map((item, index) => {
                                            const isRemark = item.action_type === 'REMARK'
                                            const isReminder = item.action_type === 'REMINDER_SET'
                                            const isWhatsApp = item.action_type === 'WHATSAPP_CHAT'

                                            // WhatsApp chat bubble rendering
                                            if (isWhatsApp && typeof item.description === 'string' && item.description.startsWith('💬 WA_JSON:')) {
                                                try {
                                                    const parsed = JSON.parse(item.description.replace('💬 WA_JSON:', ''))
                                                    return (
                                                        <div key={item.id} className="relative flex items-start gap-4">
                                                            <div className="flex items-center justify-center w-11 h-11 rounded-full border-[3px] border-white shrink-0 z-10 shadow-sm bg-emerald-100 text-emerald-600">
                                                                <MessageCircle size={16} />
                                                            </div>
                                                            <div className="flex-1 min-w-0 bg-emerald-50/60 p-4 rounded-2xl border border-emerald-200/60 mt-0.5">
                                                                <div className="flex items-center justify-between mb-2.5">
                                                                    <div className="font-bold text-xs text-emerald-700 flex items-center gap-1.5">
                                                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/><path d="M12 0C5.373 0 0 5.373 0 12c0 2.625.846 5.059 2.284 7.034L.789 23.492a.5.5 0 00.612.638l4.685-1.322A11.944 11.944 0 0012 24c6.627 0 12-5.373 12-12S18.627 0 12 0zm0 22c-2.16 0-4.163-.67-5.813-1.813l-.406-.264-2.809.793.828-2.652-.287-.44A9.96 9.96 0 012 12C2 6.477 6.477 2 12 2s10 4.477 10 10-4.477 10-10 10z"/></svg>
                                                                        WhatsApp Chat
                                                                    </div>
                                                                    <time className="text-[10px] font-bold text-emerald-500 bg-white px-1.5 py-0.5 rounded-md border border-emerald-100 shrink-0">
                                                                        {(() => {
                                                                            const d = new Date(item.created_at);
                                                                            return !isNaN(d.getTime()) ? d.toLocaleString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' }) : '';
                                                                        })()}
                                                                    </time>
                                                                </div>
                                                                <div className="space-y-2">
                                                                    {/* User message bubble */}
                                                                    <div className="flex justify-end">
                                                                        <div className="bg-slate-200/80 text-slate-800 px-3 py-2 rounded-2xl rounded-tr-md max-w-[85%] text-[11px] leading-relaxed font-medium shadow-sm">
                                                                            {parsed.user_msg}
                                                                        </div>
                                                                    </div>
                                                                    {/* Bot reply bubble */}
                                                                    <div className="flex justify-start">
                                                                        <div className="bg-emerald-500 text-white px-3 py-2 rounded-2xl rounded-tl-md max-w-[85%] text-[11px] leading-relaxed font-medium shadow-sm">
                                                                            {parsed.bot_reply}
                                                                        </div>
                                                                    </div>
                                                                    {/* Booking badge */}
                                                                    {parsed.booking_time && (() => {
                                                                        const d = new Date(parsed.booking_time);
                                                                        return !isNaN(d.getTime()) ? (
                                                                            <div className="flex items-center gap-1.5 bg-emerald-600/10 border border-emerald-200 rounded-xl px-3 py-1.5 mt-1 w-fit">
                                                                                <Clock size={12} className="text-emerald-600" />
                                                                                <span className="text-[10px] font-extrabold text-emerald-700">
                                                                                    📅 Booked: {d.toLocaleString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' })}
                                                                                </span>
                                                                            </div>
                                                                        ) : null;
                                                                    })()}
                                                                </div>
                                                            </div>
                                                        </div>
                                                    )
                                                } catch (e) {
                                                    // fallthrough to default rendering
                                                }
                                            }

                                            if (isWhatsApp && typeof item.description === 'string' && item.description.startsWith('💬 WA_TEMPLATE:')) {
                                                try {
                                                    const parsed = JSON.parse(item.description.replace('💬 WA_TEMPLATE:', ''))
                                                    const renderFormattedBody = (txt: any) => {
                                                        const str = typeof txt === 'string' ? txt : (txt ? String(txt) : '');
                                                        if (!str) return null;
                                                        let clean = str.replace(/\*{2,3}/g, '*');
                                                        const lines = clean.split('\n');
                                                        return lines.map((line, lIdx) => {
                                                            const parts = line.split(/(\*[^*]+\*)/g);
                                                            return (
                                                                <div key={lIdx} className="min-h-[16px]">
                                                                    {parts.map((p, pIdx) => {
                                                                        if (p.startsWith('*') && p.endsWith('*') && p.length > 2) {
                                                                            return <strong key={pIdx} className="font-bold text-slate-900">{p.slice(1, -1)}</strong>;
                                                                        }
                                                                        return <span key={pIdx}>{p}</span>;
                                                                    })}
                                                                </div>
                                                            );
                                                        });
                                                    };

                                                    return (
                                                        <div key={item.id} className="relative flex items-start gap-3 sm:gap-4">
                                                            <div className="flex items-center justify-center w-10 h-10 rounded-full border-[3px] border-white shrink-0 z-10 shadow-sm bg-emerald-100 text-emerald-600">
                                                                <MessageCircle size={15} />
                                                            </div>
                                                            <div className="flex-1 min-w-0 bg-emerald-50/70 p-3.5 sm:p-4 rounded-2xl border border-emerald-200/80 mt-0.5 space-y-2.5">
                                                                <div className="flex flex-wrap items-center justify-between gap-1 pb-1.5 border-b border-emerald-200/60">
                                                                    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                                                        <span className="text-[11px] font-bold text-emerald-800">💬 Template:</span>
                                                                        <span className="font-mono bg-emerald-100 text-emerald-950 px-2 py-0.5 rounded-md text-[10px] font-black break-all">{parsed.template_name}</span>
                                                                    </div>
                                                                    <time className="text-[9.5px] font-bold text-emerald-600 bg-white px-1.5 py-0.5 rounded-md border border-emerald-100 shrink-0">
                                                                        {(() => {
                                                                            const d = new Date(item.created_at);
                                                                            return !isNaN(d.getTime()) ? d.toLocaleString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' }) : '';
                                                                        })()}
                                                                    </time>
                                                                </div>

                                                                {parsed.header_media_url && typeof parsed.header_media_url === 'string' && (
                                                                    <div className="rounded-xl overflow-hidden border border-emerald-200/80 bg-slate-950 w-full flex items-center justify-center relative shadow-sm">
                                                                        {parsed.header_format === 'VIDEO' || parsed.header_media_url.match(/\.(mp4|mov|webm)$/i) ? (
                                                                            <video src={parsed.header_media_url} controls className="w-full max-h-80 object-contain" />
                                                                        ) : (
                                                                            <img src={parsed.header_media_url} alt="Template Header" className="w-full max-h-80 object-contain bg-slate-900" />
                                                                        )}
                                                                    </div>
                                                                )}

                                                                <div className="bg-white p-3 rounded-xl border border-slate-200/80 text-xs font-medium text-slate-800 leading-relaxed whitespace-pre-wrap shadow-2xs space-y-1">
                                                                    {renderFormattedBody(parsed.body_text)}
                                                                </div>
                                                            </div>
                                                        </div>
                                                    )
                                                } catch (e) {}
                                            }

                                            return (
                                                <div key={item.id} className="relative flex items-start gap-3 sm:gap-4">
                                                    <div className={`flex items-center justify-center w-10 h-10 rounded-full border-[3px] border-white shrink-0 z-10 shadow-sm ${
                                                        item.action_type === 'REOPENED' ? 'bg-purple-100 text-purple-700 ring-2 ring-purple-300' :
                                                        isRemark ? 'bg-blue-100 text-blue-600' :
                                                        isReminder ? 'bg-amber-100 text-amber-600' :
                                                        item.action_type === 'DNP' ? 'bg-rose-100 text-rose-600' :
                                                        item.action_type === 'LEAD_CREATED' ? 'bg-emerald-100 text-emerald-600' :
                                                        item.action_type === 'SITE_VISIT' ? 'bg-purple-100 text-purple-600' :
                                                        item.action_type === 'MEETING' ? 'bg-indigo-100 text-indigo-600' :
                                                        'bg-slate-100 text-slate-600'
                                                    }`}>
                                                        {item.action_type === 'REOPENED' ? <RefreshCw size={15} className="text-purple-700" /> :
                                                         isRemark ? <MessageCircle size={15} /> :
                                                         isReminder ? <Clock size={15} /> :
                                                         item.action_type === 'DNP' ? <PhoneOff size={15} /> :
                                                         item.action_type === 'LEAD_CREATED' ? <Sparkles size={15} /> :
                                                         item.action_type === 'SITE_VISIT' ? <Building2 size={15} /> :
                                                         item.action_type === 'MEETING' ? <Users size={15} /> :
                                                         <CheckCircle2 size={15} />}
                                                    </div>
                                                    <div className={`flex-1 min-w-0 p-3.5 sm:p-4 rounded-2xl border mt-0.5 space-y-2 ${
                                                        item.action_type === 'REOPENED' 
                                                            ? 'bg-purple-50/60 border-purple-200/80' 
                                                            : 'bg-slate-50 border-slate-200/80'
                                                    }`}>
                                                        {/* Header: Actor Name, Action Badge, Time */}
                                                        {(() => {
                                                            const rawDesc = typeof item.description === 'string' ? item.description : String(item.description || '')
                                                            const byMatch = rawDesc.match(/\[by\s+([^\]]+)\]/i)
                                                            const isAiAutomation = rawDesc.startsWith('📱 [3-3-3') || 
                                                                                   rawDesc.startsWith('🎙️ [3-3-3') || 
                                                                                   rawDesc.startsWith('🤖') || 
                                                                                   rawDesc.startsWith('🎙️ CALL_JSON') || 
                                                                                   rawDesc.startsWith('📱 WA_JSON') || 
                                                                                   rawDesc.startsWith('💬 WA_JSON') || 
                                                                                   item.action_type === 'AUTO_ASSIGNED' || 
                                                                                   item.action_type === 'SYSTEM';

                                                            const rawActor = byMatch 
                                                                ? byMatch[1].trim() 
                                                                : item.action_type === 'REOPENED'
                                                                    ? (rawDesc.toLowerCase().includes('facebook') || rawDesc.toLowerCase().includes('meta') ? 'System / Meta Ads' : (lead?.source ? `System / ${lead.source}` : 'System / Ads'))
                                                                    : isAiAutomation 
                                                                        ? 'AI Assistant' 
                                                                        : (item.actor_name || (lead as any)?.assigned_agent_name || (lead?.assigned_to ? 'Assigned Agent' : 'System'));
                                                            const actorName = String(rawActor || 'System');

                                                            const displayAction = item.action_type === 'STATUS_CHANGE'
                                                                ? 'Stage Update'
                                                                : item.action_type === 'LEAD_CREATED'
                                                                ? 'New Lead Created'
                                                                : item.action_type === 'REOPENED'
                                                                ? '🔄 Lead Reopened'
                                                                : item.action_type === 'DNP'
                                                                ? 'Call Not Picked (DNP)'
                                                                : item.action_type === 'CALL_FEEDBACK'
                                                                ? 'Call Feedback'
                                                                : item.action_type === 'SITE_VISIT'
                                                                ? 'Site Visit'
                                                                : (item.action_type || 'Activity').replace('_', ' ')

                                                            return (
                                                                <div className="flex flex-wrap items-center justify-between gap-1 pb-1.5 border-b border-slate-200/60">
                                                                    <div className="flex items-center gap-2 min-w-0">
                                                                        <div className={`w-5 h-5 rounded-full font-black text-[10px] flex items-center justify-center border shrink-0 ${
                                                                            actorName === 'AI Assistant' || actorName === 'Nobogent AI' 
                                                                                ? 'bg-purple-100 text-purple-800 border-purple-300' 
                                                                                : 'bg-amber-100 text-amber-800 border-amber-300'
                                                                        }`}>
                                                                            {actorName === 'AI Assistant' || actorName === 'Nobogent AI' ? '🤖' : (actorName.charAt(0) || 'A').toUpperCase()}
                                                                        </div>
                                                                        <span className="font-bold text-xs text-slate-800 truncate">{actorName}</span>
                                                                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-white border border-slate-200 text-slate-700">{displayAction}</span>
                                                                    </div>
                                                                    <time className="text-[10px] font-bold text-slate-400 bg-white px-1.5 py-0.5 rounded-md border border-slate-100 shrink-0">
                                                                        {(() => {
                                                                            const d = new Date(item.created_at);
                                                                            return !isNaN(d.getTime()) ? d.toLocaleString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric', year: 'numeric' }) : '';
                                                                        })()}
                                                                    </time>
                                                                </div>
                                                            )
                                                        })()}

                                                        {/* Body content */}
                                                        <div className="text-xs text-slate-700 leading-relaxed font-medium">
                                                            {(() => {
                                                                if (!item.description) return null
                                                                const desc = typeof item.description === 'string' ? item.description : (typeof item.description === 'object' && item.description !== null ? JSON.stringify(item.description) : String(item.description))

                                                                if (desc.startsWith('🎙️ CALL_JSON:')) {
                                                                    try {
                                                                        const parsed = JSON.parse(desc.replace('🎙️ CALL_JSON:', '').trim())
                                                                        return (
                                                                            <div className="space-y-2">
                                                                                <span className="font-extrabold text-indigo-600 block">🎙️ AI Voice Call Summary:</span>
                                                                                <p className="font-semibold text-slate-700">{parsed.summary}</p>
                                                                                {parsed.recording_url && (
                                                                                     <div className="my-1.5 flex items-center gap-2">
                                                                                         <audio 
                                                                                             key={parsed.recording_url}
                                                                                             controls 
                                                                                             preload="metadata"
                                                                                             // @ts-ignore
                                                                                             playsInline
                                                                                             src={parsed.recording_url} 
                                                                                             className="w-full h-8 outline-none" 
                                                                                         />
                                                                                         <a 
                                                                                             href={parsed.recording_url} 
                                                                                             target="_blank" 
                                                                                             rel="noopener noreferrer" 
                                                                                             download
                                                                                             className="p-1 text-slate-400 hover:text-indigo-600 transition-colors cursor-pointer"
                                                                                             title="Download audio"
                                                                                         >
                                                                                             <Download size={14} />
                                                                                         </a>
                                                                                     </div>
                                                                                 )}
                                                                                <button 
                                                                                    onClick={() => {
                                                                                        setSelectedHistoryCall(parsed)
                                                                                        setIsHistoryModalOpen(true)
                                                                                    }}
                                                                                    className="text-xs text-indigo-600 hover:text-indigo-800 font-extrabold flex items-center gap-1 mt-1 underline transition-colors"
                                                                                >
                                                                                    Listen & View Transcript
                                                                                </button>
                                                                            </div>
                                                                        )
                                                                    } catch (e) {
                                                                        return <span className="text-slate-800 font-medium">{desc}</span>
                                                                    }
                                                                }

                                                                const audioUrlMatch = desc.match(/(https?:\/\/[^\s]+\.(mp3|m4a|wav|aac|ogg|3gp)|https?:\/\/[^\s]+\/call-recordings\/[^\s]+)/i)
                                                                
                                                                if (audioUrlMatch) {
                                                                    const audioUrl = audioUrlMatch[0]
                                                                    const cleanText = desc.replace(audioUrl, '').replace(/\[by\s+[^\]]+\]/i, '').trim()
                                                                    return (
                                                                        <div className="space-y-2">
                                                                            {cleanText && <p className="text-slate-800 whitespace-pre-wrap font-medium">{cleanText}</p>}
                                                                            <div className="mt-2 p-2.5 bg-white rounded-xl border border-slate-200 shadow-xs space-y-1">
                                                                                <div className="flex items-center gap-1.5 text-[11px] font-bold text-blue-700">
                                                                                    <Phone size={13} />
                                                                                    <span>Call Recording</span>
                                                                                </div>
                                                                                <div className="flex items-center gap-2">
                                                                                    <audio 
                                                                                        key={audioUrl}
                                                                                        controls 
                                                                                        preload="metadata"
                                                                                        // @ts-ignore
                                                                                        playsInline
                                                                                        src={audioUrl} 
                                                                                        className="w-full h-8 outline-none" 
                                                                                    />
                                                                                    <a 
                                                                                        href={audioUrl} 
                                                                                        target="_blank" 
                                                                                        rel="noopener noreferrer" 
                                                                                        download
                                                                                        className="p-1 text-slate-400 hover:text-indigo-600 transition-colors cursor-pointer"
                                                                                        title="Download audio"
                                                                                    >
                                                                                        <Download size={14} />
                                                                                    </a>
                                                                                </div>
                                                                            </div>
                                                                        </div>
                                                                    )
                                                                }

                                                                // Clean trailing [by Name] tag since shown in header
                                                                const cleanText = desc.replace(/\[by\s+[^\]]+\]/gi, '').trim()
                                                                
                                                                // Format key-value lines nicely
                                                                const lines = cleanText.split('\n')
                                                                return (
                                                                    <div className="space-y-1 bg-white p-3 rounded-xl border border-slate-200/80 shadow-2xs">
                                                                        {lines.map((line: string, lIdx: number) => {
                                                                            const kvMatch = line.match(/^([^:]+?)\s*:\s*(.+)$/)
                                                                            if (kvMatch && !line.startsWith('http') && kvMatch[1].length < 30) {
                                                                                return (
                                                                                    <div key={lIdx} className="flex items-start gap-1.5">
                                                                                        <span className="font-bold text-slate-900 shrink-0">{kvMatch[1].trim()}:</span>
                                                                                        <span className="text-slate-700 break-words">{kvMatch[2].trim()}</span>
                                                                                    </div>
                                                                                )
                                                                            }
                                                                            return line.trim() ? (
                                                                                <p key={lIdx} className="text-slate-800 font-medium whitespace-pre-wrap leading-relaxed">{line}</p>
                                                                            ) : <div key={lIdx} className="h-1" />
                                                                        })}
                                                                    </div>
                                                                )
                                                            })()}
                                                        </div>
                                                    </div>
                                                </div>
                                            )
                                        })}
                                    </div>
                                </div>

                                {/* Note Footer */}
                                <div className="p-4 bg-white border-t border-slate-100 shrink-0 sticky bottom-0 z-10 pb-28 lg:pb-4">
                                    <div className="flex gap-2">
                                        <input type="text" value={remarkInput} onChange={e => setRemarkInput(e.target.value)} onKeyDown={e => e.key === 'Enter' && handleAddRemark()} placeholder="Type a note or remark..." className="flex-1 bg-slate-50 hover:bg-slate-100 focus:bg-white border border-slate-200 focus:border-blue-400 focus:ring-4 focus:ring-blue-500/10 rounded-full px-5 text-sm outline-none transition-all" />
                                        <button onClick={handleAddRemark} disabled={!remarkInput.trim()} className="w-12 h-12 rounded-full bg-slate-900 text-white flex items-center justify-center disabled:opacity-50 hover:bg-slate-800 active:scale-95 transition-all shadow-md shrink-0"><Send size={18} className="ml-1 -mt-0.5" /></button>
                                    </div>
                                </div>
                            </>
                        ) : (
                            <>
                                {/* WhatsApp Chat Messages View */}
                                <div className="p-4 flex-1 overflow-y-auto max-h-[50vh] lg:max-h-[calc(100vh-350px)] custom-scrollbar space-y-3 bg-[#efeae2]/30">
                                    {whatsappMessages.length === 0 ? (
                                        <div className="text-center py-10 px-4 space-y-2">
                                            <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-2">
                                                <MessageCircle size={24} />
                                            </div>
                                            <p className="text-sm font-bold text-slate-800">No Direct WhatsApp Messages Yet</p>
                                            <p className="text-xs text-slate-500 max-w-xs mx-auto">
                                                Send an approved template to start a 24-hour interactive WhatsApp conversation window with {lead?.name || 'this lead'}.
                                            </p>
                                            <button
                                                onClick={() => setIsSendTemplateOpen(true)}
                                                className="mt-3 inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-md transition-all active:scale-95 cursor-pointer"
                                            >
                                                <Send size={13} />
                                                Send WhatsApp Template
                                            </button>
                                        </div>
                                    ) : (
                                        whatsappMessages.map((msg, mIdx) => {
                                            const isInbound = msg.direction === 'inbound'
                                            return (
                                                <div key={msg.id || mIdx} className={`flex flex-col ${isInbound ? 'items-start' : 'items-end'}`}>
                                                    <div className={`max-w-[85%] rounded-2xl p-3.5 shadow-2xs space-y-1.5 ${
                                                        isInbound
                                                            ? 'bg-white text-slate-800 rounded-tl-xs border border-slate-200/80'
                                                            : 'bg-[#d9fdd3] text-slate-900 rounded-tr-xs border border-emerald-200/60'
                                                    }`}>
                                                        {msg.media_url && (
                                                            <div className="rounded-xl overflow-hidden mb-1">
                                                                <img src={msg.media_url} alt="Media" className="max-h-48 object-cover rounded-lg" />
                                                            </div>
                                                        )}
                                                        <p className="text-xs whitespace-pre-wrap leading-relaxed font-medium">
                                                            {msg.message_text}
                                                        </p>
                                                        <div className={`flex items-center gap-1 text-[9.5px] font-bold ${isInbound ? 'text-slate-400' : 'text-emerald-700 justify-end'}`}>
                                                            <span>
                                                                {(() => {
                                                                    const d = new Date(msg.created_at);
                                                                    return !isNaN(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
                                                                })()}
                                                            </span>
                                                            {!isInbound && <span>✓✓</span>}
                                                        </div>
                                                    </div>
                                                </div>
                                            )
                                        })
                                    )}
                                </div>

                                {/* Direct WhatsApp Quick Reply Footer */}
                                <div className="p-3.5 bg-white border-t border-slate-100 shrink-0 sticky bottom-0 z-10 pb-28 lg:pb-3.5 space-y-2">
                                    <div className="flex gap-2">
                                        <input
                                            type="text"
                                            value={directMsgText}
                                            onChange={e => setDirectMsgText(e.target.value)}
                                            onKeyDown={e => e.key === 'Enter' && handleSendDirectWhatsapp()}
                                            placeholder="Type direct WhatsApp message..."
                                            className="flex-1 bg-slate-50 hover:bg-slate-100 focus:bg-white border border-slate-200 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-500/10 rounded-full px-4 text-xs outline-none transition-all font-medium"
                                        />
                                        <button
                                            onClick={handleSendDirectWhatsapp}
                                            disabled={!directMsgText.trim() || isSendingDirectMsg}
                                            className="w-10 h-10 rounded-full bg-emerald-600 text-white flex items-center justify-center disabled:opacity-50 hover:bg-emerald-700 active:scale-95 transition-all shadow-md shrink-0 cursor-pointer"
                                        >
                                            {isSendingDirectMsg ? <RefreshCw size={14} className="animate-spin" /> : <Send size={15} className="ml-0.5" />}
                                        </button>
                                    </div>
                                    <div className="flex items-center justify-between px-2 text-[10px] text-slate-400 font-bold">
                                        <span>💬 WhatsApp Direct Mode</span>
                                        <button
                                            onClick={() => setIsSendTemplateOpen(true)}
                                            className="text-emerald-600 hover:text-emerald-700 underline cursor-pointer"
                                        >
                                            Send Template
                                        </button>
                                    </div>
                                </div>
                            </>
                        )}
                    </div>
                </div>
            </div>

            {/* SEND WHATSAPP TEMPLATE MODAL */}
            {isSendTemplateOpen && (
                <div className="fixed inset-0 z-[100] bg-slate-900/50 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300">
                    <div className="bg-white w-full max-w-lg max-h-[85vh] sm:max-h-[80vh] rounded-t-[1.75rem] xs:rounded-t-[2rem] sm:rounded-[2.5rem] shadow-2xl animate-in slide-in-from-bottom-10 sm:zoom-in-95 duration-300 flex flex-col overflow-hidden">
                        <div className="flex justify-between items-center p-5 sm:p-6 border-b border-slate-100 bg-white shrink-0">
                            <h2 className="text-lg sm:text-xl font-bold text-slate-900 flex items-center gap-2">
                                <MessageCircle size={22} className="text-[#25D366]" />
                                Send WhatsApp Template
                            </h2>
                            <button onClick={() => setIsSendTemplateOpen(false)} className="bg-slate-100 p-2.5 rounded-full text-slate-500 hover:bg-slate-200 transition-colors"><X size={18} /></button>
                        </div>

                        <div className="p-5 sm:p-6 space-y-4 overflow-y-auto custom-scrollbar flex-1">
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
                                                                                                    <span className="text-[9px] text-slate-400 font-semibold">
                                                                                                        {current.field === 'name' ? `Preview: "${lead?.name || 'Valued Customer'}"` : 
                                                                                                         current.field === 'property_title' ? `Preview: "${lead?.custom_fields?.property_title || 'Premium Listing'}"` : 
                                                                                                         current.field === 'business_name' ? `Preview: "${userBusinessName}"` : ''}
                                                                                                    </span>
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
                                                                                                        <option value="name">Lead Name ({lead?.name || 'Valued Customer'})</option>
                                                                                                        <option value="property_title">Project / Property Title ({lead?.custom_fields?.property_title || 'Premium Property'})</option>
                                                                                                        <option value="business_name">Business Name ({userBusinessName})</option>
                                                                                                        <option value="phone">Lead Phone ({lead?.phone || ''})</option>
                                                                                                        <option value="email">Lead Email ({lead?.email || ''})</option>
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

                                                            {selectedTemplateName && (
                                                                <div className="space-y-1.5 pt-3 border-t border-slate-200/80">
                                                                    <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block text-center">Live Message Preview</span>
                                                                    <WhatsAppLivePreview
                                                                        headerType={selectedHeaderFormat}
                                                                        headerMediaUrl={selectedHeaderMediaUrl}
                                                                        bodyText={selectedTemplateBody}
                                                                        sampleLeadName={lead?.name || 'Valued Customer'}
                                                                        samplePropertyTitle={lead?.custom_fields?.property_title || 'Premium Property'}
                                                                        sampleBusinessName={userBusinessName}
                                                                    />
                                                                </div>
                                                            )}


                            <button
                                onClick={handleSendTemplate}
                                disabled={isSendingTemplate || !selectedTemplateName}
                                className="w-full bg-slate-900 hover:bg-slate-800 text-white py-4 rounded-[1.5rem] text-sm font-bold flex items-center justify-center gap-2 active:scale-95 transition-all shadow-lg shadow-slate-900/20 disabled:opacity-50 disabled:scale-100 mt-2"
                            >
                                {isSendingTemplate ? <Loader2 className="animate-spin" size={18} /> : <Send size={18} />}
                                {isSendingTemplate ? 'Sending Message...' : 'Send Message'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* SINGLE CALL HISTORY LOG DETAIL MODAL */}
            {isHistoryModalOpen && selectedHistoryCall && (
                <div className="fixed inset-0 z-[100] bg-slate-900/40 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300">
                    <div className="bg-white w-full max-w-2xl rounded-t-[1.75rem] xs:rounded-t-[2rem] sm:rounded-[2.5rem] shadow-2xl animate-in slide-in-from-bottom-10 sm:zoom-in-95 duration-300 flex flex-col overflow-hidden max-h-[85vh]">
                        <div className="flex justify-between items-center p-6 border-b border-slate-100 bg-white">
                            <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
                                🎙️ Call Record Detail
                            </h2>
                            <button onClick={() => setIsHistoryModalOpen(false)} className="bg-slate-100 p-2.5 rounded-full text-slate-500 hover:bg-slate-200 transition-colors"><X size={18} /></button>
                        </div>

                        <div className="p-6 space-y-6 overflow-y-auto custom-scrollbar">
                            {/* Summary */}
                            <div className="bg-slate-50 p-4.5 rounded-2xl border border-slate-100">
                                <span className="block text-[10px] font-black text-slate-400 uppercase tracking-wider mb-2">AI Summary</span>
                                <p className="text-xs font-semibold text-slate-700 leading-relaxed">{selectedHistoryCall.summary}</p>
                            </div>

                            {/* Audio Player */}
                            {selectedHistoryCall.recording_url && (
                                <div className="space-y-2">
                                    <div className="flex items-center justify-between ml-1">
                                        <span className="block text-[10px] font-black text-slate-400 uppercase tracking-wider">Call Recording</span>
                                        <a 
                                            href={selectedHistoryCall.recording_url} 
                                            target="_blank" 
                                            rel="noopener noreferrer" 
                                            download="call_recording.mp3"
                                            className="text-[11px] font-bold text-indigo-600 hover:text-indigo-800 flex items-center gap-1 hover:underline cursor-pointer"
                                        >
                                            <Download size={12} />
                                            <span>Download / Open</span>
                                        </a>
                                    </div>
                                    <audio 
                                        key={selectedHistoryCall.recording_url}
                                        controls 
                                        preload="metadata"
                                        // @ts-ignore
                                        playsInline
                                        src={selectedHistoryCall.recording_url} 
                                        className="w-full h-10 rounded-xl outline-none bg-slate-50" 
                                    />
                                </div>
                            )}

                            {/* Transcript */}
                            {selectedHistoryCall.transcript && Array.isArray(selectedHistoryCall.transcript) && selectedHistoryCall.transcript.length > 0 ? (
                                <div className="space-y-3">
                                    <span className="block text-[10px] font-black text-slate-400 uppercase tracking-wider ml-1">Conversation Transcript</span>
                                    <div className="bg-slate-50 border border-slate-200/60 p-4 rounded-2xl space-y-3.5 max-h-[35vh] overflow-y-auto custom-scrollbar">
                                        {selectedHistoryCall.transcript.map((t: any, idx: number) => {
                                            const isAgent = t.role === 'agent'
                                            return (
                                                <div key={idx} className={`flex ${isAgent ? 'justify-start' : 'justify-end'}`}>
                                                    <div className={`max-w-[80%] p-3.5 rounded-2xl text-xs leading-relaxed font-semibold ${isAgent ? 'bg-white text-slate-800 border border-slate-100' : 'bg-indigo-600 text-white'}`}>
                                                        <span className="block text-[8px] font-bold uppercase opacity-60 mb-1">{isAgent ? 'Agent' : 'Lead'}</span>
                                                        {t.message || t.text || ''}
                                                    </div>
                                                </div>
                                            )
                                        })}
                                    </div>
                                </div>
                            ) : (
                                <div className="text-center text-xs font-bold text-slate-400 py-6">No transcript details available for this call.</div>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* ALL CALL HISTORY LIST MODAL */}
            {isAllHistoryModalOpen && (
                <div className="fixed inset-0 z-[100] bg-slate-900/40 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-300">
                    <div className="bg-white w-full max-w-xl rounded-t-[1.75rem] xs:rounded-t-[2rem] sm:rounded-[2.5rem] shadow-2xl animate-in slide-in-from-bottom-10 sm:zoom-in-95 duration-300 flex flex-col overflow-hidden max-h-[80vh]">
                        <div className="flex justify-between items-center p-6 border-b border-slate-100 bg-white">
                            <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
                                📜 Call History Log
                            </h2>
                            <button onClick={() => setIsAllHistoryModalOpen(false)} className="bg-slate-100 p-2.5 rounded-full text-slate-500 hover:bg-slate-200 transition-colors"><X size={18} /></button>
                        </div>

                        <div className="p-6 space-y-4 overflow-y-auto custom-scrollbar">
                            {visibleLeadHistory
                                .filter(h => typeof h.description === 'string' && h.description.startsWith('🎙️ CALL_JSON:'))
                                .map((item) => {
                                    let parsed: any = {}
                                    try {
                                        parsed = JSON.parse(item.description.replace('🎙️ CALL_JSON:', ''))
                                    } catch (e) {
                                        return null
                                    }
                                    return (
                                        <div key={item.id} className="bg-slate-50 p-4.5 rounded-2xl border border-slate-200/60 flex flex-col gap-3">
                                            <div className="flex justify-between items-center">
                                                <time className="text-[10px] font-bold text-slate-400 bg-white px-2 py-0.5 rounded-md border border-slate-150">
                                                    {(() => {
                                                        const d = new Date(item.created_at || Date.now());
                                                        return !isNaN(d.getTime()) ? d.toLocaleString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' }) : '';
                                                    })()}
                                                </time>
                                                <button 
                                                    onClick={() => {
                                                        setSelectedHistoryCall(parsed)
                                                        setIsHistoryModalOpen(true)
                                                    }}
                                                    className="bg-indigo-50 text-indigo-700 hover:bg-indigo-100 text-[10px] font-black px-3.5 py-1.5 rounded-lg transition-all"
                                                >
                                                    Open Details
                                                </button>
                                            </div>
                                            <p className="text-xs font-semibold text-slate-700 leading-relaxed">{parsed.summary}</p>
                                            {parsed.recording_url && (
                                                <div className="mt-2">
                                                    <audio controls src={parsed.recording_url} className="w-full h-8 outline-none" />
                                                </div>
                                            )}
                                        </div>
                                    )
                                })
                            }
                        </div>
                    </div>
                </div>
            )}

            {/* Enlargeable Ad Creative Lightbox Modal */}
            {activeMediaModal && (
                <div className="fixed inset-0 bg-black/80 backdrop-blur-md z-[9999] flex items-center justify-center p-4">
                    <div className="bg-slate-900 border border-slate-800 text-white rounded-3xl max-w-2xl w-full p-6 shadow-2xl relative space-y-4 max-h-[92vh] overflow-y-auto">
                        {/* Modal Header */}
                        <div className="flex justify-between items-center border-b border-slate-800 pb-3.5">
                            <div className="flex items-center gap-2.5">
                                <span className="p-2 bg-indigo-600 rounded-xl text-sm font-black text-white shadow-md">🎯</span>
                                <div>
                                    <h3 className="font-extrabold text-base text-white">Meta Ad Creative & Product Mapping</h3>
                                    <p className="text-[11px] text-slate-400">View enlarged ad creative media</p>
                                </div>
                            </div>
                            <button 
                                onClick={() => setActiveMediaModal(null)} 
                                className="w-9 h-9 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center text-base font-extrabold transition-colors"
                            >
                                ✕
                            </button>
                        </div>

                        {/* Media Player / Photo */}
                        <div className="bg-black rounded-2xl overflow-hidden border border-slate-800 flex items-center justify-center min-h-[260px] max-h-[62vh] shadow-inner">
                            {activeMediaModal.origin?.video_url ? (
                                <video 
                                    src={fixR2Url(activeMediaModal.origin.video_url)} 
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

            {/* CALL FEEDBACK MODAL */}
            <CallFeedbackModal
                isOpen={isFeedbackOpen}
                lead={lead}
                onClose={() => setIsFeedbackOpen(false)}
                onSuccess={() => { fetchLeadData(); fetchLeadHistory(); }}
                currentUserId={impersonateId || undefined}
            />

            {/* UPDATE FOLLOWUP MODAL */}
            <UpdateFollowupModal
                isOpen={isUpdateFollowupOpen}
                lead={lead}
                onClose={() => setIsUpdateFollowupOpen(false)}
                onSuccess={() => {
                    setIsUpdateFollowupOpen(false)
                    setTimeout(() => {
                        fetchLeadData()
                        fetchLeadHistory()
                    }, 30)
                }}
                properties={properties}
            />

            {/* IN-APP SOFTPHONE VOIP CALLING MODAL */}
            <VoipCallingModal
                isOpen={isVoipModalOpen}
                recipientPhone={lead?.phone || lead?.custom_fields?.whatsapp_number || lead?.custom_fields?.phone_number || ''}
                recipientName={lead?.name}
                leadId={lead?.id}
                profileId={currentUserId || lead?.user_id}
                onClose={() => setIsVoipModalOpen(false)}
                onCallFinished={() => {
                    fetchLeadData()
                    fetchLeadHistory()
                }}
            />
        </div>
        </div>
    )
}

export default function LeadProfilePage() {
    return (
        <CRMErrorBoundary fallbackTitle="Lead Detail Workspace">
            <Suspense fallback={
                <div className="min-h-screen bg-[#F8FAFC] flex flex-col items-center justify-center">
                    <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
                </div>
            }>
                <LeadProfilePageContent />
            </Suspense>
        </CRMErrorBoundary>
    )
}