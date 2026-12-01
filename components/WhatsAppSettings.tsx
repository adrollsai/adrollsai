'use client'

import { useState, useEffect, useRef } from 'react'
import { 
  MessageCircle, 
  CalendarClock, 
  BellRing, 
  ArrowLeft, 
  Loader2, 
  Info, 
  Copy, 
  ExternalLink, 
  CheckCircle2, 
  AlertCircle,
  HelpCircle,
  Plus,
  Send,
  Trash2,
  Clock,
  ChevronDown,
  Layers,
  Settings,
  ListChecks,
  GripVertical,
  Pencil,
  Link2,
  BarChart2,
  Search,
  RefreshCw,
  X,
  Download,
  Users,
  Eye
} from 'lucide-react'
import { createClient } from '@/utils/supabase/client'
import { getPropertyDisplayLabel } from '@/utils/property-helper'
import { toast } from 'sonner'
import WhatsAppLivePreview from '@/components/WhatsAppLivePreview'
import WhatsAppTemplateMediaPicker from '@/components/WhatsAppTemplateMediaPicker'
import BroadcastComposerModal from '@/components/whatsapp/BroadcastComposerModal'

// Map template icon names to actual Lucide Icon components
const iconMap: Record<string, any> = {
  'MessageCircle': MessageCircle,
  'CalendarClock': CalendarClock,
  'BellRing': BellRing
}

type WhatsAppFlow = {
  id: string
  title: string
  description: string
  icon_name: string
  is_active: boolean
  template_name: string
  template_body: string
  delay_minutes: number
  campaign_name?: string
  variables_mapping?: Record<string, string>
  header_media_url?: string
}

type MetaTemplate = {
  name: string
  status: string
  category: string
  language: string
  components: any[]
}

type BroadcastCampaign = {
  id: string
  title: string
  template_name: string
  recipient_stage: string
  recipient_property_id: string | null
  scheduled_at: string | null
  sent_at: string | null
  status: string
  created_at: string
  stats?: { total: number; sent: number; failed: number }
}

interface WhatsAppSettingsProps {
  userId: string | null
  onBack: () => void
}

export default function WhatsAppSettings({ userId, onBack }: WhatsAppSettingsProps) {
  const supabase = createClient()
  const buildUrl = (path: string) => userId ? `${path}${path.includes('?') ? '&' : '?'}impersonate=${userId}` : path
  const [activeTab, setActiveTab] = useState<'drips' | 'templates' | 'broadcasts' | 'qualification'>('broadcasts')
  
  // Qualification Flows state
  type QuestionFlow = {
    id: string
    name: string
    questions: { question: string; field_name: string }[]
    is_active: boolean
    linked_campaign_id: string | null
    created_at: string
  }
  const [questionFlows, setQuestionFlows] = useState<QuestionFlow[]>([])
  const [isCreateQFlowOpen, setIsCreateQFlowOpen] = useState(false)
  const [editingQFlowId, setEditingQFlowId] = useState<string | null>(null)
  const [qFlowForm, setQFlowForm] = useState({
    name: '',
    questions: [{ question: '', field_name: '' }] as { question: string; field_name: string }[],
    linked_campaign_id: '',
    is_active: false
  })
  
  // Data lists
  const [flows, setFlows] = useState<WhatsAppFlow[]>([])
  const [templates, setTemplates] = useState<MetaTemplate[]>([])
  const [broadcasts, setBroadcasts] = useState<BroadcastCampaign[]>([])
  const [properties, setProperties] = useState<{ id: string; title: string }[]>([])
  
  // Loading states
  const [loading, setLoading] = useState(true)
  const [loadingTemplates, setLoadingTemplates] = useState(false)
  const [loadingBroadcasts, setLoadingBroadcasts] = useState(false)
  
  // Meta credentials state
  const [whatsappConnected, setWhatsappConnected] = useState(false)
  const [whatsappNumber, setWhatsappNumber] = useState('')
  const [whatsappWabaId, setWhatsappWabaId] = useState('')
  const [whatsappPhoneId, setWhatsappPhoneId] = useState('')
  const [isDisconnecting, setIsDisconnecting] = useState(false)
  const [isConnecting, setIsConnecting] = useState(false)

  // Custom catalogue button text state
  const [catalogueButtonText, setCatalogueButtonText] = useState('View Products')
  const [whatsappButtons, setWhatsappButtons] = useState<{ text: string; url: string }[]>([
    { text: 'View Products', url: '' }
  ])
  const [savingButtonText, setSavingButtonText] = useState(false)

  // Live Campaign Stats Modal State
  const [selectedStatsBroadcast, setSelectedStatsBroadcast] = useState<any>(null)
  const [loadingStats, setLoadingStats] = useState(false)
  const [statsData, setStatsData] = useState<any>(null)
  /**
   * Account health as Meta reports it, shown before the launch form.
   *
   * A campaign launched into an account Meta is refusing produced a 16,317-recipient queue, 122
   * deliveries and 2,022 failures on 19 Nov. This is the one read that would have said so first.
   */
  const [broadcastHealth, setBroadcastHealth] = useState<any>(null)
  const loadBroadcastHealth = async () => {
    try {
      const res = await fetch(buildUrl('/api/whatsapp/health'))
      const data = await res.json()
      if (res.ok && data?.success !== false) setBroadcastHealth(data)
    } catch {
      /* the banner is an aid, not a gate; the create route enforces the same check */
    }
  }
  useEffect(() => {
    void loadBroadcastHealth()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId])
  const [statsSearchQuery, setStatsSearchQuery] = useState('')
  const [statsFilterStatus, setStatsFilterStatus] = useState<'all' | 'clicked' | 'sent' | 'replied' | 'pending' | 'failed'>('all')
  /** Campaigns this screen has already restarted once, so an auto-heal cannot loop. */
  const healingRef = useRef<Set<string>>(new Set())
  const [resumingBroadcast, setResumingBroadcast] = useState(false)

  const fetchBroadcastStats = async (broadcastId: string, silent = false) => {
    if (!silent) setLoadingStats(true)
    try {
      const urlParams = new URLSearchParams(window.location.search)
      const impersonate = urlParams.get('impersonate')
      let url = buildUrl(`/api/whatsapp/broadcasts?broadcastId=${broadcastId}`)
      if (impersonate) url += `&impersonate=${impersonate}`

      const res = await fetch(url)
      const data = await res.json()
      if (data.success) {
        setStatsData(data)
        /**
         * SELF-HEALING: A CAMPAIGN THAT HAS STOPPED RESTARTS ITSELF WHEN YOU LOOK AT IT.
         *
         * The sender works through the queue on its own, but a run can be lost — a deploy in the
         * middle, a platform hiccup — and then the campaign sits still until somebody notices. Asking
         * the owner to press a button for that is asking them to babysit a job they already gave.
         *
         * So: if the queue has not moved for five minutes while messages remain, one restart request is
         * sent automatically (the sender claims rows atomically, so a restart can never double-send).
         * Once per campaign per minute, and never for a paused campaign — that one is waiting for a
         * decision, not for a nudge.
         */
        const stalled = Number(data?.stalledForMinutes ?? 0)
        const pendingLeft = Number(data?.stats?.pending ?? 0)
        if (
          String(data?.broadcast?.status) === 'processing' &&
          pendingLeft > 0 &&
          stalled >= 5 &&
          !healingRef.current.has(broadcastId)
        ) {
          healingRef.current.add(broadcastId)
          toast.loading(`Restarting the sender — ${pendingLeft.toLocaleString()} still to go`, { id: `heal-${broadcastId}` })
          void fetch('/api/whatsapp/broadcasts/worker', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ broadcastId }),
          })
            .then(() => toast.success('Sender restarted — the queue is moving again', { id: `heal-${broadcastId}` }))
            .catch(() => toast.error('Could not restart the sender automatically', { id: `heal-${broadcastId}` }))
            .finally(() => {
              // Allow another attempt if it stalls again later.
              setTimeout(() => healingRef.current.delete(broadcastId), 60_000)
            })
        }
      } else if (!silent) {
        toast.error('Failed to load campaign stats: ' + (data.error || ''))
      }
    } catch (e: any) {
      if (!silent) toast.error('Error fetching broadcast stats: ' + e.message)
    } finally {
      if (!silent) setLoadingStats(false)
    }
  }

  // Auto-refresh stats every 4s while modal is open and pending leads remain
  useEffect(() => {
    if (!selectedStatsBroadcast) return
    const hasPending = statsData?.stats?.pending && statsData.stats.pending > 0
    if (hasPending) {
      const timer = setInterval(() => {
        fetchBroadcastStats(selectedStatsBroadcast.id, true)
      }, 4000)
      return () => clearInterval(timer)
    }
  }, [selectedStatsBroadcast, statsData?.stats?.pending])

  const handleResumeBroadcast = async (broadcastId: string) => {
    try {
      setResumingBroadcast(true)
      toast.loading('Triggering background worker to dispatch remaining pending leads...', { id: 'resume-broadcast' })
      const res = await fetch('/api/whatsapp/broadcasts/worker', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ broadcastId })
      })
      const data = await res.json()
      if (data.success) {
        toast.success(`Dispatched ${data.sent} leads! (${data.remainingPending} remaining)`, { id: 'resume-broadcast' })
        fetchBroadcastStats(broadcastId, true)
      } else {
        toast.error('Resume error: ' + (data.error || 'Failed'), { id: 'resume-broadcast' })
      }
    } catch (err: any) {
      toast.error('Failed to trigger worker: ' + err.message, { id: 'resume-broadcast' })
    } finally {
      setResumingBroadcast(false)
    }
  }

  /**
   * The four things an owner can do to a campaign that has stopped.
   *
   * "Resume" used to just poke the worker, which left the blocked rows blocked and the reason in the
   * wrong place. These call the actions endpoint, which reports exactly what changed.
   */
  const handleBroadcastAction = async (broadcastId: string, action: 'pause' | 'resume' | 'retry_failed' | 'cancel') => {
    const labels: Record<string, string> = {
      pause: 'Pausing…',
      resume: 'Resuming…',
      retry_failed: 'Retrying failures…',
      cancel: 'Cancelling…',
    }
    setResumingBroadcast(true)
    toast.loading(labels[action], { id: 'broadcast-action' })
    try {
      const res = await fetch(buildUrl('/api/whatsapp/broadcasts/actions'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ broadcastId, action }),
      })
      const data = await res.json()
      if (res.ok && data.success) {
        toast.success(data.message || 'Done', { id: 'broadcast-action' })
      } else {
        toast.error(data.error || 'That action failed', { id: 'broadcast-action' })
      }
      fetchBroadcastStats(broadcastId, true)
      void fetchBroadcasts?.()
    } catch (error: any) {
      toast.error(String(error?.message || error), { id: 'broadcast-action' })
    } finally {
      setResumingBroadcast(false)
    }
  }

  const downloadFilteredCSV = () => {
    if (!statsData || !statsData.recipients) return

    const filtered = (statsData.recipients || []).filter((r: any) => {
      const matchesSearch = !statsSearchQuery || 
        r.name.toLowerCase().includes(statsSearchQuery.toLowerCase()) || 
        r.phone.includes(statsSearchQuery)
      
      if (!matchesSearch) return false
      if (statsFilterStatus === 'clicked') return r.is_button_click || r.status === 'clicked'
      if (statsFilterStatus === 'sent') return r.status === 'sent'
      if (statsFilterStatus === 'replied') return r.has_replied
      if (statsFilterStatus === 'pending') return r.status === 'pending'
      if (statsFilterStatus === 'failed') return r.status === 'failed'
      return true
    })

    if (filtered.length === 0) {
      toast.error('No recipients match current filter to download.')
      return
    }

    const escapeCsv = (str: string) => `"${(str || '').replace(/"/g, '""')}"`

    const headers = ['Lead Name', 'Phone Number', 'Delivery Status', 'Response Status', 'Clicked Interested', 'Last Response / Button', 'Sent Time']
    const rows = filtered.map((r: any) => [
      escapeCsv(r.name),
      escapeCsv(r.phone),
      escapeCsv(r.status),
      escapeCsv(r.has_replied ? 'Replied' : 'No Reply'),
      escapeCsv((r.is_button_click || r.status === 'clicked') ? 'Yes (Clicked Interested!)' : 'No'),
      escapeCsv(r.last_message || r.error_message || ''),
      escapeCsv(r.sent_at ? new Date(r.sent_at).toLocaleString() : '')
    ])

    const csvContent = [headers.join(','), ...rows.map((row: string[]) => row.join(','))].join('\n')
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    const safeTitle = (selectedStatsBroadcast?.title || 'broadcast').replace(/[^a-z0-9]/gi, '_')
    link.href = url
    link.setAttribute('download', `${safeTitle}_${statsFilterStatus}_leads.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    toast.success(`Downloaded CSV with ${filtered.length} leads! 📥`)
  }

  // WhatsApp API Business Profile state
  const [waProfile, setWaProfile] = useState<any>({
    about: '',
    address: '',
    description: '',
    email: '',
    vertical: 'OTHER',
    websites: [''],
    profile_picture_url: ''
  })
  const [loadingWaProfile, setLoadingWaProfile] = useState(false)
  const [savingWaProfile, setSavingWaProfile] = useState(false)
  const [uploadingPhoto, setUploadingPhoto] = useState(false)

  const fetchWaProfile = async () => {
    try {
      setLoadingWaProfile(true)
      const res = await fetch(buildUrl('/api/whatsapp/profile'))
      const data = await res.json()
      if (data.success && data.profile) {
        setWaProfile({
          about: data.profile.about || '',
          address: data.profile.address || '',
          description: data.profile.description || '',
          email: data.profile.email || '',
          vertical: data.profile.vertical || 'OTHER',
          websites: data.profile.websites || [''],
          profile_picture_url: data.profile.profile_picture_url || ''
        })
      }
    } catch (e) {
      console.error('Failed to fetch WA profile:', e)
    } finally {
      setLoadingWaProfile(false)
    }
  }

  const handleUpdateWaProfile = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      setSavingWaProfile(true)
      const res = await fetch(buildUrl('/api/whatsapp/profile'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(waProfile)
      })
      const data = await res.json()
      if (data.success) {
        toast.success("WhatsApp profile updated successfully! ✨")
        fetchWaProfile()
      } else {
        toast.error(data.error || "Failed to update profile.")
      }
    } catch (err: any) {
      toast.error("Failed to save changes.")
    } finally {
      setSavingWaProfile(false)
    }
  }

  const handleUploadPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    if (!file.type.startsWith('image/')) {
      toast.error("Please upload an image file.")
      return
    }

    try {
      setUploadingPhoto(true)
      const formData = new FormData()
      formData.append('file', file)

      const res = await fetch(buildUrl('/api/whatsapp/profile'), {
        method: 'POST',
        body: formData
      })

      const data = await res.json()
      if (res.ok && data.success) {
        toast.success("Profile photo updated successfully! 📸")
        fetchWaProfile()
      } else {
        toast.error(data.error || "Failed to upload profile photo.")
      }
    } catch (err) {
      toast.error("Failed to upload photo.")
    } finally {
      setUploadingPhoto(false)
    }
  }

  // Modals & New Form states
  // Modals & New Form states
  const [isCreateFlowOpen, setIsCreateFlowOpen] = useState(false)
  const [newFlow, setNewFlow] = useState({
    title: '',
    description: '',
    template_name: '',
    template_body: '',
    delay_minutes: 2,
    campaign_name: 'All',
    variables_mapping: {} as Record<string, string>,
    header_media_url: ''
  })
  const [campaigns, setCampaigns] = useState<string[]>([])
  const [templateQuery, setTemplateQuery] = useState('')
  const [filteredTemplates, setFilteredTemplates] = useState<any[]>([])
  
  const [isCreateTemplateOpen, setIsCreateTemplateOpen] = useState(false)
  const [newTemplate, setNewTemplate] = useState({
    name: '',
    category: 'MARKETING',
    headerType: 'NONE' as 'NONE' | 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT',
    headerText: '',
    bodyText: '',
    buttonsType: 'NONE' as 'NONE' | 'QUICK_REPLY' | 'CALL_TO_ACTION',
    quickReplyButtons: ['', '', ''],
    ctaUrlText: 'Visit Website',
    ctaUrl: '',
    ctaPhoneText: 'Call Us Now',
    ctaPhone: '',
    buttons: ['', '']
  })
  const [submittingTemplate, setSubmittingTemplate] = useState(false)

  const [csvAudiences, setCsvAudiences] = useState<string[]>([])
  const [leadSources, setLeadSources] = useState<string[]>([])
  const [broadcastTargetAudienceType, setBroadcastTargetAudienceType] = useState<'all' | 'custom' | 'audience_group'>('all')
  const [selectedBroadcastAudienceGroup, setSelectedBroadcastAudienceGroup] = useState<string>('')
  const [audienceGroups, setAudienceGroups] = useState<any[]>([])
  const [loadingAudienceGroups, setLoadingAudienceGroups] = useState(false)

  const fetchAudienceGroups = async () => {
    if (!userId) return
    try {
      setLoadingAudienceGroups(true)
      const res = await fetch(`/api/audiences?impersonate=${userId}`)
      if (res.ok) {
        const data = await res.json()
        if (data.success && Array.isArray(data.audiences)) {
          setAudienceGroups(data.audiences)
        }
      }
    } catch (err) {
      console.error('Failed to load fresh audience groups:', err)
    } finally {
      setLoadingAudienceGroups(false)
    }
  }

  const [campaignsWithCounts, setCampaignsWithCounts] = useState<{ name: string; count: number }[]>([])
  // Normalised names of Meta campaigns whose status is ACTIVE, so the broadcast audience
  // filter can mark live campaigns (the audience metadata endpoint only returns names).
  const [activeMetaCampaignNames, setActiveMetaCampaignNames] = useState<Set<string>>(new Set())
  const [broadcastCampaignSearch, setBroadcastCampaignSearch] = useState('')
  const [selectedBroadcastSources, setSelectedBroadcastSources] = useState<string[]>([])
  const [selectedBroadcastMetaCampaigns, setSelectedBroadcastMetaCampaigns] = useState<string[]>([])
  const [selectedBroadcastCsvAudiences, setSelectedBroadcastCsvAudiences] = useState<string[]>([])
  const [selectedBroadcastStages, setSelectedBroadcastStages] = useState<string[]>([])
  const [selectedBroadcastProperties, setSelectedBroadcastProperties] = useState<string[]>([])

  const [isCreateBroadcastOpen, setIsCreateBroadcastOpen] = useState(false)
  const [newBroadcast, setNewBroadcast] = useState({
    title: '',
    templateName: '',
    headerMediaUrl: '',
    recipientStage: 'All',
    recipientPropertyId: '',
    recipientCsvAudience: '',
    scheduledAt: '',
    variableMappings: {} as Record<string, string>
  })
  const [submittingBroadcast, setSubmittingBroadcast] = useState(false)

  // Audience size preview state
  const [audiencePreview, setAudiencePreview] = useState<{
    totalMatching: number
    validPhoneCount: number
    missingPhoneCount: number
    sampleLeads: any[]
  } | null>(null)
  const [loadingAudiencePreview, setLoadingAudiencePreview] = useState(false)
  const [showSampleLeadsModal, setShowSampleLeadsModal] = useState(false)

  const fetchAudiencePreview = async () => {
    if (!userId) return
    try {
      setLoadingAudiencePreview(true)
      const res = await fetch(buildUrl('/api/whatsapp/broadcasts/preview'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audienceFilter: {
            targetType: broadcastTargetAudienceType,
            audienceGroupName: selectedBroadcastAudienceGroup,
            sources: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastSources,
            metaCampaigns: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastMetaCampaigns,
            csvAudiences: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastCsvAudiences,
            pipelineStages: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastStages,
            propertyIds: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastProperties,
          },
          recipientPropertyId: newBroadcast.recipientPropertyId || null,
          recipientCsvAudience: newBroadcast.recipientCsvAudience || null,
          impersonateId: userId
        })
      })
      const data = await res.json()
      if (data.success) {
        setAudiencePreview({
          totalMatching: data.totalMatching,
          validPhoneCount: data.validPhoneCount,
          missingPhoneCount: data.missingPhoneCount,
          sampleLeads: data.sampleLeads || []
        })
      }
    } catch (err) {
      console.error('Failed to preview audience size:', err)
    } finally {
      setLoadingAudiencePreview(false)
    }
  }

  useEffect(() => {
    if (isCreateBroadcastOpen && userId) {
      const timer = setTimeout(() => {
        fetchAudiencePreview()
      }, 250)
      return () => clearTimeout(timer)
    }
  }, [
    isCreateBroadcastOpen,
    broadcastTargetAudienceType,
    selectedBroadcastAudienceGroup,
    selectedBroadcastSources,
    selectedBroadcastMetaCampaigns,
    selectedBroadcastCsvAudiences,
    selectedBroadcastStages,
    selectedBroadcastProperties,
    newBroadcast.recipientPropertyId,
    newBroadcast.recipientCsvAudience,
    userId
  ])

  const getTemplateHeaderType = (templateName: string): 'IMAGE' | 'VIDEO' | 'DOCUMENT' | 'TEXT' | null => {
    const tpl = templates.find(t => t.name === templateName)
    if (tpl) {
      const headerObj = tpl.components?.find((c: any) => c.type === 'HEADER' || c.type === 'header')
      if (headerObj) {
        const fmt = (headerObj.format || headerObj.type || '').toUpperCase()
        if (['IMAGE', 'VIDEO', 'DOCUMENT', 'TEXT'].includes(fmt)) {
          return fmt as any
        }
      }
    }
    const lower = templateName.toLowerCase()
    if (lower.includes('video') || lower.includes('reel')) return 'VIDEO'
    if (lower.includes('pdf') || lower.includes('doc') || lower.includes('brochure')) return 'DOCUMENT'
    if (lower.includes('offer') || lower.includes('promo') || lower.includes('image') || lower.includes('photo') || lower.includes('banner')) return 'IMAGE'
    return null
  }

  const getDetectedTemplateVars = (tplName: string): number[] => {
    const tpl = templates.find(t => t.name === tplName)
    if (!tpl) return []
    const bodyObj = tpl.components?.find((c: any) => c.type === 'BODY' || c.type === 'body')
    const bodyText = bodyObj?.text || ''
    const matches = bodyText.match(/\{\{(\d+)\}\}/g) || []
    const parsed = matches.map((m: string) => parseInt(m.replace(/\D/g, '')))
    const unique = Array.from<number>(new Set(parsed)).sort((a, b) => a - b)
    return unique
  }



  // Fetch initial profile & properties
  const fetchData = async () => {
    if (!userId) return

    try {
      // Fetch properties
      const { data: propData } = await supabase
        .from('properties')
        .select('id, title')
        .eq('user_id', userId)
      if (propData) setProperties(propData)

      // Fetch all campaigns, sources, csv_audiences, and audience groups across ALL leads (no 1000 row cutoff)
      try {
        const metaRes = await fetch(`/api/crm/audiences/metadata?impersonate=${userId}`)
        if (metaRes.ok) {
          const metaData = await metaRes.json()
          if (metaData.success) {
            if (metaData.campaigns) {
              setCampaignsWithCounts(metaData.campaigns)
              setCampaigns(metaData.campaignNames || metaData.campaigns.map((c: any) => c.name))
            }
            if (metaData.sourceNames) setLeadSources(metaData.sourceNames)
            if (metaData.csvAudienceNames) setCsvAudiences(metaData.csvAudienceNames)
            if (metaData.audienceGroups) setAudienceGroups(metaData.audienceGroups)
          }
        }
      } catch (err) {
        console.error('Failed to load audience metadata:', err)
      }

      // Which of those campaigns are currently ACTIVE in Meta (best effort; the filter
      // still works without it, the "Active" pill just won't render).
      try {
        const adsRes = await fetch(`/api/meta-ads/campaigns${userId ? `?impersonate=${userId}` : ''}`)
        if (adsRes.ok) {
          const adsData = await adsRes.json()
          if (Array.isArray(adsData?.campaigns)) {
            const activeNames = adsData.campaigns
              .filter((c: any) => String(c?.effective_status || c?.status || '').toUpperCase() === 'ACTIVE')
              .map((c: any) => String(c?.name || '').replace(/\s+/g, ' ').trim().toLowerCase())
              .filter(Boolean)
            setActiveMetaCampaignNames(new Set(activeNames))
          }
        }
      } catch (err) {
        console.warn('Could not load Meta campaign statuses:', err)
      }



      // Fetch profile credentials
      const { data: profileData } = await supabase
        .from('profiles')
        .select('whatsapp_access_token, whatsapp_phone_number, whatsapp_waba_id, whatsapp_phone_number_id, whatsapp_catalogue_button_text, whatsapp_buttons')
        .eq('id', userId)
        .single()

      if (profileData) {
        const isConnected = !!profileData.whatsapp_access_token
        setWhatsappConnected(isConnected)
        setWhatsappNumber(profileData.whatsapp_phone_number || '')
        setWhatsappWabaId(profileData.whatsapp_waba_id || '')
        setWhatsappPhoneId(profileData.whatsapp_phone_number_id || '')
        setCatalogueButtonText(profileData.whatsapp_catalogue_button_text || 'View Products')
        
        if (profileData.whatsapp_buttons && Array.isArray(profileData.whatsapp_buttons) && profileData.whatsapp_buttons.length > 0) {
          setWhatsappButtons(profileData.whatsapp_buttons)
        } else {
          setWhatsappButtons([
            { text: profileData.whatsapp_catalogue_button_text || 'View Products', url: '' }
          ])
        }
        
        if (isConnected) {
          fetchWaProfile()
        }
      }

      // Fetch flows
      await fetchFlows()

      // Fetch qualification flows
      try {
        const qfRes = await fetch(buildUrl('/api/whatsapp/question-flows'))
        const qfData = await qfRes.json()
        if (qfData.success) setQuestionFlows(qfData.flows || [])
      } catch (e) {
        console.error('Failed to fetch question flows:', e)
      }

      // Fetch Meta approved templates
      await fetchTemplates()
    } catch (err: any) {
      console.error('[WHATSAPP SETTINGS] Init Fetch Error:', err)
    } finally {
      setLoading(false)
    }
  }

  // Fetch flows from CRUD API
  const fetchFlows = async () => {
    try {
      const res = await fetch(buildUrl('/api/whatsapp/flows'))
      const data = await res.json()
      if (data.success) {
        setFlows(data.flows)
      }
    } catch (e) {
      console.error('Failed to fetch custom flows:', e)
    }
  }

  // Fetch templates from Meta API
  const fetchTemplates = async () => {
    setLoadingTemplates(true)
    try {
      const res = await fetch(buildUrl('/api/whatsapp/templates'))
      const data = await res.json()
      if (data.success) {
        setTemplates(data.templates)
        if (data.warning) {
          toast.warning(data.warning)
        }
      }
    } catch (e) {
      console.error('Failed to fetch Meta templates:', e)
    } finally {
      setLoadingTemplates(false)
    }
  }

  const handleSelectTemplate = (template: any) => {
    const bodyComponent = template.components?.find((c: any) => c.type === 'BODY');
    const bodyText = bodyComponent?.text || '';
    
    const headerComponent = template.components?.find((c: any) => c.type === 'HEADER');
    const hasMediaHeader = headerComponent?.format === 'IMAGE' || headerComponent?.format === 'VIDEO';
    
    const matches = bodyText.match(/{{\s*(\d+)\s*}}/g) || [];
    const vars = Array.from(new Set(matches.map((m: string) => m.replace(/\D/g, '')))) as string[];
    
    const initialMapping: Record<string, string> = {};
    vars.forEach((v: string) => {
      if (v === '1') initialMapping[v] = 'lead_name';
      else if (v === '2') initialMapping[v] = 'campaign_name';
      else if (v === '3') initialMapping[v] = 'company_name';
      else initialMapping[v] = 'custom_text';
    });

    setNewFlow({
      ...newFlow,
      template_name: template.name,
      template_body: bodyText,
      variables_mapping: initialMapping,
      header_media_url: hasMediaHeader ? (newFlow.header_media_url || '') : ''
    });
    setTemplateQuery(template.name);
    setFilteredTemplates([]);
  };

  // Fetch broadcasts from scheduler API
  const fetchBroadcasts = async () => {
    setLoadingBroadcasts(true)
    try {
      const res = await fetch(`/api/whatsapp/broadcasts?impersonate=${userId || ''}`)
      const data = await res.json()
      if (data.success) {
        setBroadcasts(data.broadcasts)
      }
    } catch (e) {
      console.error('Failed to fetch broadcasts:', e)
    } finally {
      setLoadingBroadcasts(false)
    }
  }

  useEffect(() => {
    fetchData()
  }, [userId])

  // Refetch lists depending on active tab
  useEffect(() => {
    if (activeTab === 'templates') fetchTemplates()
    if (activeTab === 'broadcasts') {
      fetchBroadcasts()
      fetchAudienceGroups()
    }
    if (activeTab === 'drips') fetchFlows()
  }, [activeTab])

  // Refetch audience groups when window refocuses (e.g. returning from audience maker tab)
  useEffect(() => {
    const handleFocus = () => {
      if (userId) fetchAudienceGroups()
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [userId])

  // Facebook SDK Load (Standard Onboarding)
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (!document.getElementById('facebook-jssdk')) {
      const js = document.createElement('script')
      js.id = 'facebook-jssdk'
      js.src = 'https://connect.facebook.net/en_US/sdk.js'
      const fjs = document.getElementsByTagName('script')[0]
      if (fjs && fjs.parentNode) {
        fjs.parentNode.insertBefore(js, fjs)
      } else {
        document.head.appendChild(js)
      }
    }
    (window as any).fbAsyncInit = function () {
      (window as any).FB.init({
        appId: process.env.NEXT_PUBLIC_FACEBOOK_APP_ID,
        cookie: true,
        xfbml: true,
        version: 'v20.0'
      })
    }
  }, [])

  const handleWhatsAppConnect = () => {
    if (!(window as any).FB) {
      toast.error("Facebook SDK is loading. Try again in a moment.")
      return
    }

    setIsConnecting(true)
    let code: string | null = null
    let metadata: { wabaId?: string; phone_number_id?: string } | null = null
    let submitted = false

    const checkAndSubmit = async (forceSubmit = false) => {
      if (submitted) return
      if (code && (metadata || forceSubmit)) {
        submitted = true
        window.removeEventListener('message', messageListener)
        const finalMetadata = metadata || {}
        try {
          const res = await fetch(buildUrl('/api/whatsapp/onboard'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              code,
              wabaId: finalMetadata.wabaId,
              phone_number_id: finalMetadata.phone_number_id,
              targetUserId: userId
            })
          })

          const result = await res.json()
          if (res.ok) {
            setWhatsappConnected(true)
            setWhatsappNumber(result.phone || 'Connected')
            setWhatsappWabaId(result.wabaId || finalMetadata.wabaId || '')
            setWhatsappPhoneId(result.phone_number_id || finalMetadata.phone_number_id || '')
            toast.success("WhatsApp Business connected! ✨")
            fetchData()
          } else {
            toast.error(`Onboarding failed: ${result.error}`)
            submitted = false
          }
        } catch (err: any) {
          toast.error("Onboarding failed completely.")
          submitted = false
        } finally {
          setIsConnecting(false)
        }
      }
    }

    const messageListener = (event: MessageEvent) => {
      if (event.origin !== 'https://www.facebook.com' && event.origin !== 'https://web.facebook.com') return
      try {
        const data = JSON.parse(event.data)
        let wabaId = ''
        let phone_number_id = ''
        if (data.type === 'WA_EMBEDDED_SIGNUP' && data.event === 'FINISH') {
          wabaId = data.data?.waba_id || ''
          phone_number_id = data.data?.phone_number_id || ''
        } else if (data.action === 'whatsapp-embedded-signup-complete') {
          wabaId = data.payload?.wabaId || ''
          phone_number_id = data.payload?.phone_number_id || ''
        }
        if (wabaId || phone_number_id) {
          metadata = { wabaId, phone_number_id }
          checkAndSubmit()
        }
      } catch (e) {}
    }

    window.addEventListener('message', messageListener);

    const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || window.innerWidth < 768;

    (window as any).FB.login((response: any) => {
      if (response.authResponse) {
        code = response.authResponse.code
        checkAndSubmit()
        setTimeout(() => checkAndSubmit(true), 4000)
      } else {
        window.removeEventListener('message', messageListener)
        setIsConnecting(false)
      }
    }, {
      config_id: process.env.NEXT_PUBLIC_FACEBOOK_LOGIN_CONFIG_ID || '4311232925804423',
      response_type: 'code',
      override_default_response_type: true,
      display: isMobile ? 'touch' : 'popup',
      // REQUIRED for WhatsApp Embedded Signup: without `extras` Meta never posts the
      // WA_EMBEDDED_SIGNUP session info (waba_id + phone_number_id) back to this page,
      // so the connect silently completes with no account data and whatsapp_waba_id stays null.
      extras: {
        feature: 'whatsapp_embedded_signup',
        sessionInfoVersion: 3,
        setup: {}
      }
    })
  }

  const handleDisconnect = async () => {
    if (!userId) return
    if (!confirm("Are you sure you want to disconnect WhatsApp? Drips will stop triggering.")) return

    setIsDisconnecting(true)
    try {
      const { error } = await supabase
        .from('profiles')
        .update({
          whatsapp_access_token: null,
          whatsapp_waba_id: null,
          whatsapp_phone_number_id: null,
          whatsapp_phone_number: null,
          whatsapp_connected_at: null
        })
        .eq('id', userId)

      if (error) throw error
      setWhatsappConnected(false)
      setWhatsappNumber('')
      setWhatsappWabaId('')
      setWhatsappPhoneId('')
      toast.success("Disconnected successfully.")
    } catch (err: any) {
      toast.error("Disconnection failed.")
    } finally {
      setIsDisconnecting(false)
    }
  }

  // Toggle drip campaign active state
  const toggleFlow = async (id: string, currentStatus: boolean) => {
    setFlows(prev => prev.map(f => f.id === id ? { ...f, is_active: !currentStatus } : f))
    try {
      const res = await fetch(buildUrl('/api/whatsapp/flows'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, is_active: !currentStatus })
      })
      if (!res.ok) throw new Error()
      toast.success(`Flow updated successfully!`)
    } catch {
      toast.error("Failed to toggle flow state")
      setFlows(prev => prev.map(f => f.id === id ? { ...f, is_active: currentStatus } : f))
    }
  }

  // Update drip delay minutes
  const handleSaveDelay = async (id: string, newDelay: number) => {
    try {
      const res = await fetch(buildUrl('/api/whatsapp/flows'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, delay_minutes: newDelay })
      })
      if (res.ok) {
        toast.success("Timing delay updated!")
        setFlows(prev => prev.map(f => f.id === id ? { ...f, delay_minutes: newDelay } : f))
      }
    } catch {
      toast.error("Failed to update timing delay")
    }
  }

  // Update drip campaign mapping
  const updateFlowCampaign = async (id: string, campaignName: string) => {
    try {
      const res = await fetch(buildUrl('/api/whatsapp/flows'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, campaign_name: campaignName })
      })
      if (res.ok) {
        toast.success("Campaign association updated!")
        await fetchFlows()
      }
    } catch {
      toast.error("Failed to update campaign mapping")
    }
  }

  // Create custom flow
  const handleCreateFlow = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      const res = await fetch(buildUrl('/api/whatsapp/flows'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...newFlow,
          campaign_name: newFlow.campaign_name || 'All',
          variables_mapping: newFlow.variables_mapping,
          header_media_url: newFlow.header_media_url || null
        })
      })
      const data = await res.json()
      if (data.success) {
        toast.success("Custom Flow created!")
        setIsCreateFlowOpen(false)
        setNewFlow({ 
          title: '', 
          description: '', 
          template_name: '', 
          template_body: '', 
          delay_minutes: 2, 
          campaign_name: 'All',
          variables_mapping: {},
          header_media_url: ''
        })
        setTemplateQuery('')
        await fetchFlows()
      } else {
        toast.error(data.error || "Failed to create flow")
      }
    } catch {
      toast.error("Failed to create custom flow")
    }
  }

  // Delete custom flow
  const handleDeleteFlow = async (id: string) => {
    if (!confirm("Are you sure you want to delete this custom flow?")) return
    try {
      const res = await fetch(buildUrl(`/api/whatsapp/flows?id=${id}`), { method: 'DELETE' })
      if (res.ok) {
        toast.success("Flow deleted")
        await fetchFlows()
      }
    } catch {
      toast.error("Failed to delete flow")
    }
  }

  // Submit template to Meta for approval
  const handleCreateTemplate = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmittingTemplate(true)
    try {
      const cleanButtons = (newTemplate.buttons || []).map(b => b.trim()).filter(Boolean)
      const res = await fetch(buildUrl('/api/whatsapp/templates'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...newTemplate,
          buttons: cleanButtons
        })
      })
      const data = await res.json()
      if (data.success) {
        toast.success("Template submitted to Meta successfully! 🎉")
        setIsCreateTemplateOpen(false)
        setNewTemplate({
          name: '',
          category: 'MARKETING',
          headerType: 'NONE',
          headerText: '',
          bodyText: '',
          buttonsType: 'NONE',
          quickReplyButtons: ['', '', ''],
          ctaUrlText: 'Visit Website',
          ctaUrl: '',
          ctaPhoneText: 'Call Us Now',
          ctaPhone: '',
          buttons: ['', '']
        })
        await fetchTemplates()
      } else {
        toast.error(data.error || "Submission failed.")
      }
    } catch {
      toast.error("Failed to submit template.")
    } finally {
      setSubmittingTemplate(false)
    }
  }

  // Trigger broadcast campaign
  const handleCreateBroadcast = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmittingBroadcast(true)
    try {
      const res = await fetch(buildUrl('/api/whatsapp/broadcasts'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...newBroadcast,
          variableMappings: newBroadcast.variableMappings,
          audienceFilter: {
            targetType: broadcastTargetAudienceType,
            audienceGroupName: selectedBroadcastAudienceGroup,
            sources: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastSources,
            metaCampaigns: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastMetaCampaigns,
            csvAudiences: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastCsvAudiences,
            pipelineStages: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastStages,
            propertyIds: broadcastTargetAudienceType === 'all' ? [] : selectedBroadcastProperties,
          },
          recipientPropertyId: newBroadcast.recipientPropertyId || null,
          recipientCsvAudience: newBroadcast.recipientCsvAudience || null,
          scheduledAt: newBroadcast.scheduledAt || null,
          impersonateId: userId
        })
      })
      const data = await res.json()
      if (data.success) {
        toast.success(data.message || "Broadcast campaign scheduled successfully!")
        setIsCreateBroadcastOpen(false)
        setNewBroadcast({
          title: '',
          templateName: '',
          headerMediaUrl: '',
          recipientStage: 'All',
          recipientPropertyId: '',
          recipientCsvAudience: '',
          scheduledAt: '',
          variableMappings: {}
        })
        setBroadcastTargetAudienceType('all')
        setSelectedBroadcastSources([])
        setSelectedBroadcastMetaCampaigns([])
        setSelectedBroadcastCsvAudiences([])
        setSelectedBroadcastStages([])
        setSelectedBroadcastProperties([])
        await fetchBroadcasts()
      } else {
        toast.error(data.error || "Failed to create campaign")
      }
    } catch {
      toast.error("Failed to create campaign")
    } finally {
      setSubmittingBroadcast(false)
    }
  }


  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text)
    toast.success("Copied to clipboard!")
  }

  const handleSaveCatalogueButtons = async () => {
    if (!userId) return
    
    if (whatsappButtons.length === 0) {
      toast.error("You must have at least one button!")
      return
    }
    
    // Validate buttons
    for (let i = 0; i < whatsappButtons.length; i++) {
      const btn = whatsappButtons[i];
      if (!btn.text.trim()) {
        toast.error(`Button ${i + 1} display text cannot be empty!`)
        return
      }
      if (btn.text.length > 20) {
        toast.error(`Button ${i + 1} display text cannot exceed 20 characters!`)
        return
      }
      if (btn.url.trim() && !btn.url.startsWith('http://') && !btn.url.startsWith('https://')) {
        toast.error(`Button ${i + 1} URL must start with http:// or https://`)
        return
      }
    }
    
    setSavingButtonText(true)
    try {
      const primaryText = whatsappButtons[0].text.trim()
      const { error } = await supabase
        .from('profiles')
        .update({
          whatsapp_catalogue_button_text: primaryText,
          whatsapp_buttons: whatsappButtons.map(btn => ({
            text: btn.text.trim(),
            url: btn.url.trim()
          }))
        })
        .eq('id', userId)

      if (error) throw error
      setCatalogueButtonText(primaryText)
      toast.success("WhatsApp action buttons saved successfully! 🚀")
    } catch (err: any) {
      toast.error("Failed to save buttons: " + err.message)
    } finally {
      setSavingButtonText(false)
    }
  }

  // Render template preview bubble
  const renderMockBubble = (templateBody: string, title: string, mapping: Record<string, string> = {}, headerUrl: string = '') => {
    let replacedText = templateBody || '';

    const displayMap: Record<string, string> = {
      lead_name: '[Lead Name]',
      lead_phone: '[Lead Phone]',
      campaign_name: '[Campaign Name]',
      company_name: '[Business Name]'
    };

    const maxVarIndex = 20;
    for (let i = 1; i <= maxVarIndex; i++) {
      const variablePlaceholder = `{{${i}}}`;
      if (replacedText.includes(variablePlaceholder)) {
        const field = mapping[String(i)];
        let replacement = `[Var ${i}]`;
        if (field) {
          replacement = displayMap[field] || field;
        } else {
          if (i === 1) replacement = '[Lead Name]';
          else if (i === 2) replacement = '[Campaign Name]';
          else if (i === 3) replacement = '[Business Name]';
        }
        replacedText = replacedText.replaceAll(variablePlaceholder, replacement);
      }
    }

    return (
      <div className="bg-[#E2F4C5] text-slate-800 p-4 rounded-3xl rounded-tr-none max-w-[95%] self-end text-[11px] sm:text-xs leading-relaxed font-medium shadow-sm ml-auto border border-emerald-100/50 relative flex flex-col gap-2.5">
        {headerUrl && (
          <div className="w-full h-28 rounded-2xl overflow-hidden relative border border-slate-200/50 bg-white">
            <img src={headerUrl} alt="Header Preview" className="w-full h-full object-cover" onError={(e) => {
              (e.target as HTMLImageElement).src = 'https://images.unsplash.com/photo-1560518883-ce09059eeffa?auto=format&fit=crop&w=400&q=80';
            }} />
          </div>
        )}
        <p className="whitespace-pre-wrap">{replacedText}</p>
        <span className="text-[9px] text-emerald-700/80 font-black float-right uppercase self-end tracking-wider">Preview</span>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[40vh] text-slate-400 gap-4">
        <Loader2 className="animate-spin text-slate-300" size={32} />
        <p className="text-sm font-medium animate-pulse">Syncing WhatsApp settings...</p>
      </div>
    )
  }

  return (
    <div className="animate-in fade-in slide-in-from-bottom-2 duration-300">
      
      {/* Back Button */}
      <button
        onClick={onBack}
        className="flex items-center gap-2 mb-6 text-xs font-bold text-slate-500 hover:text-slate-900 transition-colors uppercase tracking-wider bg-white px-4 py-2.5 rounded-full shadow-sm border border-slate-200"
      >
        <ArrowLeft size={14} /> Back to Settings
      </button>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start">
        
        {/* Left Column: Connection Status & Developer Sandbox */}
        <div className="lg:col-span-4 space-y-6">
          
          {/* Connection Card */}
          <div className="bg-white border border-slate-200 rounded-[2rem] p-6 shadow-sm hover:shadow-md transition-all">
            <div className="flex items-center gap-4 mb-6">
              <div className={`p-3.5 rounded-2xl flex items-center justify-center shadow-sm ${whatsappConnected ? 'bg-emerald-50 text-emerald-600 border border-emerald-100' : 'bg-slate-50 text-slate-400 border border-slate-200'}`}>
                <MessageCircle size={24} />
              </div>
              <div>
                <h3 className="font-extrabold text-base text-slate-950">WhatsApp Connection</h3>
                <p className="text-xs text-slate-500 mt-0.5 font-medium leading-normal">
                  Connect your business line to configure auto drip agents
                </p>
              </div>
            </div>

            {whatsappConnected ? (
              <div className="space-y-4">
                <div className="bg-emerald-50/40 border border-emerald-100 rounded-3xl p-4 space-y-3">
                  <div className="flex justify-between items-center pb-2 border-b border-emerald-100/50">
                    <span className="text-[10px] text-emerald-800 font-bold uppercase tracking-wider">Status</span>
                    <span className="text-xs text-emerald-600 font-black flex items-center gap-1">● Connected</span>
                  </div>
                  {whatsappNumber && (
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-[10px] text-slate-400 font-bold uppercase">Number</span>
                      <span className="font-bold text-slate-700">{whatsappNumber}</span>
                    </div>
                  )}
                  {whatsappWabaId && (
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-[10px] text-slate-400 font-bold uppercase">WABA ID</span>
                      <div className="flex items-center gap-1 font-mono text-[9px] bg-slate-100 px-1.5 py-0.5 rounded">
                        <span>{whatsappWabaId}</span>
                        <button onClick={() => copyToClipboard(whatsappWabaId)} className="text-slate-400 hover:text-slate-600"><Copy size={10} /></button>
                      </div>
                    </div>
                  )}
                  {whatsappPhoneId && (
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-[10px] text-slate-400 font-bold uppercase">Phone ID</span>
                      <div className="flex items-center gap-1 font-mono text-[9px] bg-slate-100 px-1.5 py-0.5 rounded">
                        <span>{whatsappPhoneId}</span>
                        <button onClick={() => copyToClipboard(whatsappPhoneId)} className="text-slate-400 hover:text-slate-600"><Copy size={10} /></button>
                      </div>
                    </div>
                  )}
                </div>
                <button
                  onClick={handleDisconnect}
                  disabled={isDisconnecting}
                  className="w-full py-3.5 px-4 rounded-full border border-red-100 text-red-600 hover:bg-red-50 text-xs font-bold transition-all flex items-center justify-center gap-2"
                >
                  {isDisconnecting && <Loader2 size={12} className="animate-spin" />}
                  Disconnect Integration
                </button>
              </div>
            ) : (
              <button
                onClick={handleWhatsAppConnect}
                disabled={isConnecting}
                className="w-full py-3.5 px-4 rounded-full bg-slate-950 text-white hover:bg-slate-900 text-xs font-black transition-all flex items-center justify-center gap-2 shadow-md"
              >
                {isConnecting ? <Loader2 size={14} className="animate-spin text-white" /> : <MessageCircle size={14} />}
                Connect business account
              </button>
            )}
          </div>

          {/* WhatsApp API Business Profile Card */}
          {whatsappConnected && (
            <div className="bg-white border border-slate-200 rounded-[2rem] p-6 shadow-sm hover:shadow-md transition-all space-y-4">
              <div className="flex items-center gap-4">
                <div className="p-3 bg-slate-50 border border-slate-100 rounded-2xl flex items-center justify-center text-slate-800 shadow-sm">
                  <Settings size={20} />
                </div>
                <div>
                  <h4 className="font-extrabold text-sm text-slate-950">WhatsApp API Profile</h4>
                  <p className="text-[10px] text-slate-500 font-medium">Manage your WhatsApp Business Profile info</p>
                </div>
              </div>

              {loadingWaProfile ? (
                <div className="flex flex-col items-center justify-center py-6 text-slate-400 gap-2">
                  <Loader2 className="animate-spin text-slate-300" size={20} />
                  <span className="text-[10px] font-bold">Syncing profile info...</span>
                </div>
              ) : (
                <form onSubmit={handleUpdateWaProfile} className="space-y-3.5">
                  
                  {/* Profile Photo */}
                  <div className="flex items-center gap-4 bg-slate-50/50 p-3 rounded-2xl border border-slate-100">
                    <div className="relative w-12 h-12 rounded-full bg-slate-100 border border-slate-200 overflow-hidden flex items-center justify-center flex-shrink-0">
                      {waProfile.profile_picture_url ? (
                        <img src={waProfile.profile_picture_url} alt="Profile Photo" className="w-full h-full object-cover animate-in fade-in" />
                      ) : (
                        <MessageCircle size={20} className="text-slate-400" />
                      )}
                      {uploadingPhoto && (
                        <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                          <Loader2 size={14} className="animate-spin text-white" />
                        </div>
                      )}
                    </div>
                    <div className="flex-1">
                      <div className="text-[10px] font-black text-slate-800">Profile Photo</div>
                      <label className="mt-1 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-slate-200 text-slate-600 bg-white hover:bg-slate-50 text-[9px] font-black cursor-pointer transition-colors shadow-sm">
                        <Pencil size={10} /> {waProfile.profile_picture_url ? 'Change Photo' : 'Upload Photo'}
                        <input type="file" accept="image/jpeg,image/png" onChange={handleUploadPhoto} className="hidden" />
                      </label>
                    </div>
                  </div>

                  {/* Description */}
                  <div>
                    <label className="text-[9px] font-black text-slate-500 uppercase tracking-wider block mb-1 ml-0.5">Business Description</label>
                    <textarea 
                      value={waProfile.description} 
                      onChange={(e) => setWaProfile({ ...waProfile, description: e.target.value })}
                      placeholder="About your business..."
                      rows={3}
                      className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:ring-1 focus:ring-slate-900 bg-slate-50/20 font-medium resize-none"
                    />
                  </div>

                  {/* Address */}
                  <div>
                    <label className="text-[9px] font-black text-slate-500 uppercase tracking-wider block mb-1 ml-0.5">Business Address</label>
                    <input 
                      type="text" 
                      value={waProfile.address} 
                      onChange={(e) => setWaProfile({ ...waProfile, address: e.target.value })}
                      placeholder="e.g. 123 Main St, New York, NY"
                      className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:ring-1 focus:ring-slate-900 bg-slate-50/20 font-medium"
                    />
                  </div>

                  {/* Email */}
                  <div>
                    <label className="text-[9px] font-black text-slate-500 uppercase tracking-wider block mb-1 ml-0.5">Business Email</label>
                    <input 
                      type="email" 
                      value={waProfile.email} 
                      onChange={(e) => setWaProfile({ ...waProfile, email: e.target.value })}
                      placeholder="e.g. info@mybusiness.com"
                      className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:ring-1 focus:ring-slate-900 bg-slate-50/20 font-medium"
                    />
                  </div>

                  {/* Websites */}
                  <div>
                    <label className="text-[9px] font-black text-slate-500 uppercase tracking-wider block mb-1 ml-0.5">Websites</label>
                    {(waProfile?.websites || ['']).map((web: string, idx: number) => (
                      <div key={idx} className="flex gap-1.5 items-center mb-1">
                        <input 
                          type="text" 
                          value={web} 
                          onChange={(e) => {
                            const newWebs = [...(waProfile?.websites || [''])]
                            newWebs[idx] = e.target.value
                            setWaProfile({ ...waProfile, websites: newWebs })
                          }}
                          placeholder="e.g. https://www.mybusiness.com"
                          className="flex-1 px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:ring-1 focus:ring-slate-900 bg-slate-50/20 font-medium"
                        />
                        {(waProfile?.websites || []).length > 1 && (
                          <button 
                            type="button" 
                            onClick={() => {
                              const newWebs = (waProfile?.websites || []).filter((_: any, i: number) => i !== idx)
                              setWaProfile({ ...waProfile, websites: newWebs })
                            }}
                            className="p-2 text-red-500 hover:bg-red-50 rounded-xl transition-colors"
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    ))}
                    {(waProfile?.websites || []).length < 2 && (
                      <button 
                        type="button" 
                        onClick={() => setWaProfile({ ...waProfile, websites: [...(waProfile?.websites || []), ''] })}
                        className="mt-1 flex items-center gap-1 text-[9px] font-black text-slate-600 hover:text-slate-950 uppercase tracking-wider cursor-pointer"
                      >
                        <Plus size={10} /> Add Website
                      </button>
                    )}
                  </div>

                  {/* Vertical */}
                  <div>
                    <label className="text-[9px] font-black text-slate-500 uppercase tracking-wider block mb-1 ml-0.5">Business Category</label>
                    <select 
                      value={waProfile.vertical}
                      onChange={(e) => setWaProfile({ ...waProfile, vertical: e.target.value })}
                      className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:ring-1 focus:ring-slate-900 bg-slate-50/20 font-bold"
                    >
                      <option value="OTHER">Other / General</option>
                      <option value="AUTO">Automotive</option>
                      <option value="BEAUTY">Beauty & Spa</option>
                      <option value="APPAREL">Apparel & Fashion</option>
                      <option value="EDU">Education</option>
                      <option value="ENTERTAIN">Entertainment & Recreation</option>
                      <option value="EVENT">Event Planning & Services</option>
                      <option value="FINANCE">Finance & Banking</option>
                      <option value="GROCERY">Grocery & Food Retail</option>
                      <option value="GOVT">Government</option>
                      <option value="HOTEL">Hotels & Lodging</option>
                      <option value="HEALTH">Healthcare & Medical</option>
                      <option value="NONPROFIT">Non-Profit Organization</option>
                      <option value="PROF_SERVICES">Professional Services (e.g. Real Estate)</option>
                      <option value="RETAIL">Retail Store</option>
                      <option value="TRAVEL">Travel & Tourism</option>
                      <option value="RESTAURANT">Restaurant & Catering</option>
                    </select>
                  </div>

                  <button
                    type="submit"
                    disabled={savingWaProfile}
                    className="w-full mt-2 py-3 px-4 rounded-full bg-slate-950 text-white hover:bg-slate-900 text-xs font-black transition-all flex items-center justify-center gap-2 shadow-md cursor-pointer disabled:opacity-50"
                  >
                    {savingWaProfile ? <Loader2 size={12} className="animate-spin text-white" /> : 'Save Profile Changes'}
                  </button>
                </form>
              )}
            </div>
          )}

          {/* Action Buttons Settings Card */}
          {whatsappConnected && (
            <div className="bg-white border border-slate-200 rounded-[2rem] p-6 shadow-sm hover:shadow-md transition-all space-y-4">
              <div className="flex items-center gap-4">
                <div className="p-3 bg-emerald-50 border border-emerald-100 rounded-2xl flex items-center justify-center text-emerald-600 shadow-sm animate-pulse">
                  <MessageCircle size={20} />
                </div>
                <div>
                  <h4 className="font-extrabold text-sm text-slate-950">WhatsApp Buttons</h4>
                  <p className="text-[10px] text-slate-500 font-medium">Configure interactive CTA buttons (up to 3)</p>
                </div>
              </div>

              <div className="space-y-4">
                {whatsappButtons.map((btn, index) => (
                  <div key={index} className="p-4 bg-slate-50/50 rounded-2xl border border-slate-100 space-y-3 relative group">
                    <div className="flex justify-between items-center">
                      <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider">
                        Button {index + 1} {index === 0 ? "(Primary)" : ""}
                      </span>
                      {index > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            setWhatsappButtons(prev => prev.filter((_, i) => i !== index));
                          }}
                          className="text-red-500 hover:text-red-700 transition-colors p-1 rounded-lg hover:bg-red-50 cursor-pointer"
                          title="Remove Button"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>

                    <div className="space-y-2">
                      <div>
                        <label className="text-[9px] font-bold text-slate-500 uppercase tracking-wider block mb-1">
                          Button Display Text
                        </label>
                        <input
                          type="text"
                          value={btn.text}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val.length <= 20) {
                              setWhatsappButtons(prev => prev.map((b, i) => i === index ? { ...b, text: val } : b));
                            } else {
                              toast.error("Button text cannot exceed 20 characters!");
                            }
                          }}
                          placeholder="e.g. View Products"
                          className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:ring-1 focus:ring-slate-900 bg-white font-bold text-slate-800"
                        />
                        <div className="flex justify-between mt-1 text-[8px] text-slate-400 font-semibold px-0.5">
                          <span>Max 20 characters</span>
                          <span className={btn.text.length > 18 ? "text-red-500" : ""}>{btn.text.length}/20</span>
                        </div>
                      </div>

                      <div>
                        <label className="text-[9px] font-bold text-slate-500 uppercase tracking-wider block mb-1">
                          Button Destination Link (URL)
                        </label>
                        <input
                          type="text"
                          value={btn.url}
                          onChange={(e) => {
                            const val = e.target.value;
                            setWhatsappButtons(prev => prev.map((b, i) => i === index ? { ...b, url: val } : b));
                          }}
                          placeholder={index === 0 ? "Shared Catalogue Link (Default)" : "https://your-custom-link.com"}
                          className="w-full px-3 py-2 text-xs rounded-xl border border-slate-200 focus:outline-none focus:ring-1 focus:ring-slate-900 bg-white font-bold text-slate-800"
                        />
                        {index === 0 && !btn.url && (
                          <p className="text-[8px] text-emerald-600 font-semibold mt-1 px-0.5">
                            Active default link: Shared Business Catalogue
                          </p>
                        )}
                      </div>
                    </div>
                  </div>
                ))}

                {whatsappButtons.length < 3 && (
                  <button
                    type="button"
                    onClick={() => {
                      setWhatsappButtons(prev => [...prev, { text: '', url: '' }]);
                    }}
                    className="w-full py-2 px-4 rounded-xl border-2 border-dashed border-slate-200 hover:border-slate-300 hover:bg-slate-50/50 text-slate-500 hover:text-slate-700 text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Plus size={14} /> Add Action Button ({3 - whatsappButtons.length} remaining)
                  </button>
                )}

                <button
                  onClick={handleSaveCatalogueButtons}
                  disabled={savingButtonText}
                  className="w-full py-2.5 px-4 rounded-full bg-slate-950 text-white hover:bg-slate-900 text-xs font-black transition-all flex items-center justify-center gap-2 shadow-md cursor-pointer disabled:opacity-50"
                >
                  {savingButtonText ? <Loader2 size={12} className="animate-spin text-white" /> : 'Save Buttons Configuration'}
                </button>
              </div>
            </div>
          )}

          {/* Sandbox Testing Guide Banner */}
          <div className="bg-indigo-50/60 border border-indigo-100 rounded-[2rem] p-6 shadow-sm">
            <h4 className="font-extrabold text-sm text-indigo-900 flex items-center gap-2 mb-2">
              <HelpCircle size={16} className="text-indigo-600" /> Developer Sandbox Guide
            </h4>
            <p className="text-[11px] text-indigo-950 leading-relaxed font-semibold opacity-90">
              When in Sandbox Mode:
            </p>
            <ul className="space-y-2 mt-2 text-[10px] text-indigo-900 font-bold list-decimal pl-4">
              <li>Must register and verify recipients on Meta console first.</li>
              <li>Only standard mock templates deliver instantly without prior Meta review.</li>
            </ul>
          </div>

        </div>

        {/* Right Column: Tabbed Settings Control */}
        <div className="lg:col-span-8 space-y-6">
          
          {/* Tabs Navigation Header */}
          <div className="bg-white border border-slate-200 rounded-3xl p-2 flex gap-1 shadow-sm">
            {(['broadcasts', 'templates'] as const).map(tabId => {
              // Drips and Flows now live in the automation builder. This screen sends campaigns and
              // manages templates; keeping half-built copies of the automation editor here meant
              // three places to fix the same bug.
              const label = tabId === 'templates' ? 'Templates' : 'Broadcasts';
              const Icon = tabId === 'templates' ? CheckCircle2 : Send;
              const active = activeTab === tabId;
              return (
                <button
                  key={tabId}
                  onClick={() => setActiveTab(tabId)}
                  className={`flex-1 py-3 px-4 rounded-2xl text-xs font-black transition-all flex items-center justify-center gap-2 cursor-pointer ${active ? 'bg-slate-950 text-white shadow-sm' : 'text-slate-500 hover:bg-slate-50'}`}
                >
                  <Icon size={14} />
                  <span className="hidden sm:inline">{label}</span>
                </button>
              )
            })}
          </div>

          {/* TAB CONTENT: DRIP AUTOMATIONS */}
          

          {/* TAB CONTENT: TEMPLATE APPROVALS */}
          {activeTab === 'templates' && (
            <div className="bg-white border border-slate-200 rounded-[2rem] p-6 sm:p-8 shadow-sm space-y-6">
              <div className="flex justify-between items-center border-b border-slate-100 pb-4">
                <div>
                  <h3 className="font-extrabold text-base text-slate-900">Meta Template Approvals</h3>
                  <p className="text-xs text-slate-500 font-medium">Verify verification states or register new message templates directly</p>
                </div>
                <button 
                  onClick={() => setIsCreateTemplateOpen(!isCreateTemplateOpen)}
                  className="bg-slate-950 hover:bg-slate-900 text-white rounded-full p-2.5 text-xs font-bold transition-all flex items-center gap-1.5 shadow-sm animate-pulse"
                >
                  <Plus size={14} /> Register Template
                </button>
              </div>

              {isCreateTemplateOpen && (
                <form onSubmit={handleCreateTemplate} className="bg-slate-50 border border-slate-200 rounded-3xl p-5 sm:p-6 space-y-6 max-h-[85vh] overflow-y-auto custom-scrollbar animate-in fade-in slide-in-from-top-2 duration-300">
                  <div className="flex justify-between items-center border-b border-slate-200 pb-2">
                    <span className="text-xs font-black text-slate-800 uppercase tracking-widest">Register New WhatsApp Template</span>
                    <button type="button" onClick={() => setIsCreateTemplateOpen(false)} className="text-xs text-red-500 font-bold hover:underline">Cancel</button>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                    {/* Left Column: Form Configuration */}
                    <div className="lg:col-span-6 space-y-4">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className="space-y-1.5">
                          <label className="text-[10px] font-black text-slate-400 uppercase tracking-wider block ml-1">Template Name</label>
                          <input 
                            type="text" 
                            value={newTemplate.name}
                            onChange={(e) => setNewTemplate({ ...newTemplate, name: e.target.value })}
                            placeholder="e.g. project_visit_invite" 
                            className="w-full bg-white border border-slate-200 py-2.5 px-4 rounded-xl text-xs font-mono outline-none focus:border-blue-400"
                            required
                          />
                          <span className="text-[9px] text-slate-400 block ml-1 font-semibold leading-normal">Use lowercase letters, numbers, and underscores only.</span>
                        </div>
                        <div className="space-y-1.5">
                          <label className="text-[10px] font-black text-slate-400 uppercase tracking-wider block ml-1">Template Category</label>
                          <select 
                            value={newTemplate.category}
                            onChange={(e) => setNewTemplate({ ...newTemplate, category: e.target.value })}
                            className="w-full bg-white border border-slate-200 py-2.5 px-4 rounded-xl text-xs font-bold outline-none cursor-pointer"
                          >
                            <option value="MARKETING">Marketing Campaign</option>
                            <option value="UTILITY">Utility / Reminders</option>
                          </select>
                        </div>
                      </div>

                      {/* Header Format Selection */}
                      <div className="space-y-1.5 pt-1">
                        <label className="text-[10px] font-black text-slate-500 uppercase tracking-wider block ml-1">Header Media / Format (Optional)</label>
                        <div className="grid grid-cols-5 gap-1.5 bg-white p-1.5 rounded-2xl border border-slate-200">
                          {(['NONE', 'TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'] as const).map(fmt => (
                            <button
                              key={fmt}
                              type="button"
                              onClick={() => setNewTemplate({ ...newTemplate, headerType: fmt })}
                              className={`py-2 px-1 text-[10px] font-black rounded-xl transition-all uppercase truncate ${
                                newTemplate.headerType === fmt 
                                  ? 'bg-slate-900 text-white shadow-sm' 
                                  : 'text-slate-500 hover:bg-slate-100'
                              }`}
                            >
                              {fmt === 'NONE' ? 'None' : fmt === 'DOCUMENT' ? 'PDF' : fmt}
                            </button>
                          ))}
                        </div>

                        {newTemplate.headerType === 'TEXT' && (
                          <div className="pt-1">
                            <input
                              type="text"
                              value={newTemplate.headerText}
                              onChange={(e) => setNewTemplate({ ...newTemplate, headerText: e.target.value })}
                              placeholder="e.g. 🎉 Special Launch Offer"
                              className="w-full bg-white border border-slate-200 py-2 px-3 rounded-xl text-xs font-bold outline-none focus:border-blue-400"
                              maxLength={60}
                            />
                          </div>
                        )}

                        {['IMAGE', 'VIDEO', 'DOCUMENT'].includes(newTemplate.headerType) && (
                          <div className="bg-emerald-50 border border-emerald-200/80 p-2.5 rounded-xl text-[10px] text-emerald-800 font-medium">
                            📌 <strong>Meta Requirement:</strong> You are registering an approved <strong>{newTemplate.headerType}</strong> header template. When sending this template in CRM or Broadcasts, you will select or upload your specific {newTemplate.headerType === 'IMAGE' ? 'Image' : newTemplate.headerType === 'VIDEO' ? 'Video' : 'PDF Document'} asset.
                          </div>
                        )}
                      </div>

                      {/* Body Text Content */}
                      <div className="space-y-1.5">
                        <div className="flex justify-between items-center">
                          <label className="text-[10px] font-black text-slate-400 uppercase tracking-wider block ml-1">Body Text Content</label>
                          <div className="flex gap-1 text-[9px] font-bold">
                            <button type="button" onClick={() => setNewTemplate(prev => ({ ...prev, bodyText: prev.bodyText + ' {{1}}' }))} className="px-1.5 py-0.5 bg-blue-50 text-blue-600 rounded border border-blue-200 hover:bg-blue-100">+ {"{{1}}"} Name</button>
                            <button type="button" onClick={() => setNewTemplate(prev => ({ ...prev, bodyText: prev.bodyText + ' {{2}}' }))} className="px-1.5 py-0.5 bg-blue-50 text-blue-600 rounded border border-blue-200 hover:bg-blue-100">+ {"{{2}}"} Property</button>
                            <button type="button" onClick={() => setNewTemplate(prev => ({ ...prev, bodyText: prev.bodyText + ' {{3}}' }))} className="px-1.5 py-0.5 bg-blue-50 text-blue-600 rounded border border-blue-200 hover:bg-blue-100">+ {"{{3}}"} Business</button>
                          </div>
                        </div>
                        <textarea 
                          value={newTemplate.bodyText}
                          onChange={(e) => setNewTemplate({ ...newTemplate, bodyText: e.target.value })}
                          placeholder="Hi {{1}}, thanks for booking a site visit to {{2}} tomorrow with {{3}}." 
                          rows={4}
                          className="w-full bg-white border border-slate-200 py-2.5 px-4 rounded-xl text-xs font-bold outline-none focus:border-blue-400 transition-all resize-none"
                          required
                        />
                        <span className="text-[9px] text-slate-400 block ml-1 font-semibold leading-normal">{"Use {{1}}, {{2}} for variables. Dynamic values are assigned when triggering sends."}</span>
                      </div>

                      {/* Buttons Type Selector */}
                      <div className="space-y-3 pt-2 border-t border-slate-200">
                        <label className="text-[10px] font-black text-slate-500 uppercase tracking-wider block ml-1">
                          Interactive Buttons (Optional)
                        </label>
                        <div className="grid grid-cols-3 gap-2 bg-white p-1.5 rounded-2xl border border-slate-200">
                          <button
                            type="button"
                            onClick={() => setNewTemplate({ ...newTemplate, buttonsType: 'NONE' })}
                            className={`py-2 px-2 text-[10px] font-black rounded-xl transition-all uppercase ${
                              newTemplate.buttonsType === 'NONE' ? 'bg-slate-900 text-white shadow-sm' : 'text-slate-500 hover:bg-slate-100'
                            }`}
                          >
                            No Buttons
                          </button>
                          <button
                            type="button"
                            onClick={() => setNewTemplate({ ...newTemplate, buttonsType: 'QUICK_REPLY' })}
                            className={`py-2 px-2 text-[10px] font-black rounded-xl transition-all uppercase ${
                              newTemplate.buttonsType === 'QUICK_REPLY' ? 'bg-slate-900 text-white shadow-sm' : 'text-slate-500 hover:bg-slate-100'
                            }`}
                          >
                            Quick Reply (1-3)
                          </button>
                          <button
                            type="button"
                            onClick={() => setNewTemplate({ ...newTemplate, buttonsType: 'CALL_TO_ACTION' })}
                            className={`py-2 px-2 text-[10px] font-black rounded-xl transition-all uppercase ${
                              newTemplate.buttonsType === 'CALL_TO_ACTION' ? 'bg-slate-900 text-white shadow-sm' : 'text-slate-500 hover:bg-slate-100'
                            }`}
                          >
                            Call To Action
                          </button>
                        </div>

                        {/* Quick Reply Form Inputs */}
                        {newTemplate.buttonsType === 'QUICK_REPLY' && (
                          <div className="space-y-2 bg-white p-3.5 rounded-2xl border border-slate-200 animate-in fade-in duration-200">
                            <span className="text-[10px] font-black text-slate-500 uppercase tracking-wider block">
                              Quick Reply Button Texts (Max 25 chars each)
                            </span>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                              {[0, 1, 2].map((bIdx) => (
                                <div key={bIdx} className="space-y-1">
                                  <label className="text-[9px] font-bold text-slate-400 block ml-1">Button {bIdx + 1}:</label>
                                  <input 
                                    type="text" 
                                    value={newTemplate.quickReplyButtons[bIdx] || ''}
                                    onChange={(e) => {
                                      const updated = [...(newTemplate.quickReplyButtons || ['', '', ''])]
                                      updated[bIdx] = e.target.value
                                      setNewTemplate({ ...newTemplate, quickReplyButtons: updated })
                                    }}
                                    placeholder={bIdx === 0 ? "Yes, Interested" : bIdx === 1 ? "Book Call" : "Not Now"}
                                    className="w-full bg-slate-50 border border-slate-200 py-1.5 px-2.5 rounded-xl text-xs font-bold outline-none focus:border-blue-400"
                                    maxLength={25}
                                  />
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Call To Action Form Inputs */}
                        {newTemplate.buttonsType === 'CALL_TO_ACTION' && (
                          <div className="space-y-3 bg-white p-3.5 rounded-2xl border border-slate-200 animate-in fade-in duration-200">
                            <span className="text-[10px] font-black text-slate-500 uppercase tracking-wider block">
                              Call To Action Buttons (Website Link & Phone Number)
                            </span>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              {/* Website URL Button */}
                              <div className="space-y-1.5 p-2.5 bg-slate-50 rounded-xl border border-slate-200">
                                <span className="text-[10px] font-black text-blue-600 uppercase tracking-wider block">🌐 Link Button (URL)</span>
                                <input 
                                  type="text" 
                                  value={newTemplate.ctaUrlText}
                                  onChange={(e) => setNewTemplate({ ...newTemplate, ctaUrlText: e.target.value })}
                                  placeholder="Button Text (e.g. Visit Website)"
                                  className="w-full bg-white border border-slate-200 py-1.5 px-2.5 rounded-lg text-xs font-bold outline-none"
                                  maxLength={25}
                                />
                                <input 
                                  type="text" 
                                  value={newTemplate.ctaUrl}
                                  onChange={(e) => setNewTemplate({ ...newTemplate, ctaUrl: e.target.value })}
                                  placeholder="https://yourwebsite.com/offer"
                                  className="w-full bg-white border border-slate-200 py-1.5 px-2.5 rounded-lg text-xs font-medium outline-none"
                                />
                              </div>

                              {/* Phone Call Button */}
                              <div className="space-y-1.5 p-2.5 bg-slate-50 rounded-xl border border-slate-200">
                                <span className="text-[10px] font-black text-emerald-600 uppercase tracking-wider block">📞 Phone Call Button</span>
                                <input 
                                  type="text" 
                                  value={newTemplate.ctaPhoneText}
                                  onChange={(e) => setNewTemplate({ ...newTemplate, ctaPhoneText: e.target.value })}
                                  placeholder="Button Text (e.g. Call Us Now)"
                                  className="w-full bg-white border border-slate-200 py-1.5 px-2.5 rounded-lg text-xs font-bold outline-none"
                                  maxLength={25}
                                />
                                <input 
                                  type="text" 
                                  value={newTemplate.ctaPhone}
                                  onChange={(e) => setNewTemplate({ ...newTemplate, ctaPhone: e.target.value })}
                                  placeholder="+919877161216"
                                  className="w-full bg-white border border-slate-200 py-1.5 px-2.5 rounded-lg text-xs font-mono outline-none"
                                />
                              </div>
                            </div>
                          </div>
                        )}
                      </div>

                      <button 
                        type="submit"
                        disabled={submittingTemplate}
                        className="w-full py-3 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs shadow-sm flex items-center justify-center gap-2 disabled:opacity-50"
                      >
                        {submittingTemplate && <Loader2 size={12} className="animate-spin" />}
                        Submit for Approval
                      </button>
                    </div>

                    {/* Right Column: Live Real-Time WhatsApp Preview */}
                    <div className="lg:col-span-6 sticky top-4 space-y-2.5 flex flex-col items-center justify-start w-full">
                      <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block text-center">Live WhatsApp Message Preview</span>
                      <WhatsAppLivePreview
                        headerType={newTemplate.headerType}
                        headerText={newTemplate.headerText}
                        bodyText={newTemplate.bodyText}
                        buttonsType={newTemplate.buttonsType}
                        quickReplyButtons={newTemplate.quickReplyButtons}
                        ctaUrlText={newTemplate.ctaUrlText}
                        ctaUrl={newTemplate.ctaUrl}
                        ctaPhoneText={newTemplate.ctaPhoneText}
                        ctaPhone={newTemplate.ctaPhone}
                      />
                    </div>
                  </div>
                </form>
              )}

              {loadingTemplates ? (
                <div className="py-12 flex justify-center"><Loader2 size={24} className="animate-spin text-slate-300" /></div>
              ) : templates.length === 0 ? (
                <div className="py-12 text-center text-slate-400 font-medium text-xs flex flex-col items-center justify-center gap-2 border border-dashed border-slate-200 rounded-3xl">
                  <AlertCircle size={28} className="text-slate-300" />
                  <p>No Meta templates found. Connect credentials or submit a new one.</p>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {templates.map(t => {
                    const isApproved = t.status === 'APPROVED';
                    const isPending = t.status === 'PENDING';
                    const isRejected = t.status === 'REJECTED';
                    const bodyText = t.components?.find((c: any) => c.type === 'BODY')?.text || '';
                    return (
                      <div key={t.name} className="border border-slate-100 rounded-3xl p-4 bg-slate-50 flex flex-col justify-between gap-3 relative shadow-sm">
                        <div>
                          <div className="flex justify-between items-start gap-2 mb-2">
                            <span className="font-mono text-xs font-black text-slate-800 truncate pr-2" title={t.name}>{t.name}</span>
                            <span className={`text-[9px] font-black px-2 py-0.5 rounded-full shrink-0 ${
                              isApproved ? 'bg-emerald-100 text-emerald-700' : isPending ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700'
                            }`}>
                              {t.status}
                            </span>
                          </div>
                          <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-1">{t.category} • {t.language}</p>
                          <p className="text-[11px] font-medium text-slate-600 leading-normal line-clamp-3 bg-white p-2 rounded-xl border border-slate-200/50">{bodyText}</p>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB CONTENT: BULK BROADCASTS */}
          {activeTab === 'broadcasts' && (
            <div className="bg-white border border-slate-200 rounded-[2rem] p-6 sm:p-8 shadow-sm space-y-6">
              <div className="flex justify-between items-center border-b border-slate-100 pb-4">
                <div>
                  <h3 className="font-extrabold text-base text-slate-900">Broadcast Campaigns</h3>
                  <p className="text-xs text-slate-500 font-medium">Send templates manual bursts or schedule broadcasts to lead segments</p>
                </div>
                <button 
                  onClick={() => setIsCreateBroadcastOpen(!isCreateBroadcastOpen)}
                  className="bg-slate-950 hover:bg-slate-900 text-white rounded-full p-2.5 text-xs font-bold transition-all flex items-center gap-1.5 shadow-sm"
                >
                  <Plus size={14} /> New Broadcast
                </button>
              </div>

              {isCreateBroadcastOpen && (
                <BroadcastComposerModal
                  userId={userId || ''}
                  templates={templates}
                  health={broadcastHealth}
                  onClose={() => setIsCreateBroadcastOpen(false)}
                  onLaunched={() => {
                    void fetchBroadcasts()
                  }}
                />
              )}

              {loadingBroadcasts ? (
                <div className="py-12 flex justify-center"><Loader2 size={24} className="animate-spin text-slate-300" /></div>
              ) : broadcasts.length === 0 ? (
                <div className="py-12 text-center text-slate-400 font-medium text-xs flex flex-col items-center justify-center gap-2 border border-dashed border-slate-200 rounded-3xl">
                  <AlertCircle size={28} className="text-slate-300" />
                  <p>No broadcast campaigns found. Create one to send template blasts.</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {broadcasts.map(b => {
                    const stats: any = b.stats || { total: 0, sent: 0, failed: 0, pending: 0, blocked: 0, clicked: 0 }
                    const percent =
                      stats.total > 0
                        ? Math.round(((stats.sent + (stats.failed || 0) + ((stats as any).blocked || 0)) / stats.total) * 100)
                        : 0
                    return (
                      <div key={b.id} className="border border-slate-100 rounded-3xl p-5 bg-slate-50 space-y-3 shadow-sm">
                        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                          <div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <h4 className="font-extrabold text-sm text-slate-900">{b.title}</h4>
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-violet-100 text-violet-800 text-[10px] font-black border border-violet-200">
                                🔥 {(stats as any).clicked || 0} Clicked ({(stats as any).clickRate || '0'}% CTR)
                              </span>
                            </div>
                            <p className="text-[10px] text-slate-400 font-black uppercase mt-1">
                              Template: {b.template_name} • Audience: {b.recipient_stage}
                            </p>
                          </div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <a
                              href={`/api/whatsapp/broadcasts?broadcastId=${b.id}&export=csv&filter=clicked${userId ? `&impersonate=${userId}` : ''}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200/80 text-[10px] font-black px-3 py-1.5 rounded-full transition-all flex items-center gap-1.5 shadow-xs cursor-pointer active:scale-95"
                              title="Download list of leads who clicked button"
                            >
                              <Download size={12} className="text-emerald-600" /> Download Clicked CSV
                            </a>
                            <button
                              onClick={() => {
                                setSelectedStatsBroadcast(b)
                                fetchBroadcastStats(b.id)
                              }}
                              className="bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200/80 text-[10px] font-black px-3 py-1.5 rounded-full transition-all flex items-center gap-1.5 shadow-xs cursor-pointer active:scale-95"
                            >
                              <BarChart2 size={12} className="text-indigo-600" /> View Live Stats
                            </button>

                            {/**
                             * NO ONE SHOULD HAVE TO PRESS "SEND THE REST".
                             *
                             * A campaign that is simply working through its queue used to show a
                             * "Dispatch Remaining (936)" button, which made an automatic job look like a
                             * manual one — and taught the owner to babysit it. The queue drains on its
                             * own now (the sender requests the next slice as it finishes one), so this
                             * control only appears when the campaign actually STOPPED and needs a
                             * decision: it was paused with a reason, or Meta blocked the remainder.
                             */}
                            {b.status === 'paused' && (
                              <button
                                onClick={() => handleBroadcastAction(b.id, 'resume')}
                                disabled={resumingBroadcast}
                                className="bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 text-[10px] font-black px-3 py-1.5 rounded-full transition-all flex items-center gap-1 shadow-xs cursor-pointer active:scale-95 disabled:opacity-50"
                                title="Put the remaining and previously blocked recipients back in the queue and start sending"
                              >
                                <Send size={11} className={resumingBroadcast ? 'animate-spin' : ''} />
                                Resume sending ({Math.max(0, (stats.pending || 0) + ((stats as any).blocked || 0))})
                              </button>
                            )}

                            {b.status === 'processing' && (stats.pending || 0) > 0 && (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] font-bold text-blue-700 bg-blue-50 border border-blue-200 px-2.5 py-1.5 rounded-full"
                                title="The sender works through the queue on its own; no action is needed"
                              >
                                <Loader2 size={11} className="animate-spin" /> sending {stats.pending} remaining
                              </span>
                            )}

                            <span className={`text-[9px] font-black px-2 py-0.5 rounded-full uppercase ${
                              b.status === 'sent'
                                ? 'bg-emerald-100 text-emerald-700'
                                : b.status === 'processing'
                                ? 'bg-blue-100 text-blue-700'
                                : b.status === 'failed'
                                ? 'bg-rose-100 text-rose-700'
                                : b.status === 'partial'
                                ? 'bg-amber-100 text-amber-800'
                                : b.status === 'cancelled'
                                ? 'bg-slate-200 text-slate-600'
                                : 'bg-amber-100 text-amber-700'
                            }`}>
                              {b.status}
                            </span>
                          </div>
                        </div>

                        {/* Progress Bar */}
                        {stats.total > 0 && (
                          <div className="space-y-1">
                            <div className="flex justify-between items-center text-[10px] font-bold text-slate-500">
                              <span>
                                Delivered {stats.sent} of {stats.total}
                                {(stats.failed || 0) > 0 && <span className="text-rose-600"> · {stats.failed} failed</span>}
                                {((stats as any).blocked || 0) > 0 && <span className="text-amber-600"> · {(stats as any).blocked} blocked</span>}
                                {(stats.pending || 0) > 0 && <span className="text-blue-600"> · {stats.pending} waiting</span>}
                              </span>
                              <span>{percent}% Complete</span>
                            </div>
                            <div className="w-full bg-slate-200 h-2 rounded-full overflow-hidden flex">
                              <div className="bg-emerald-500 h-full transition-all" style={{ width: `${stats.total ? (stats.sent / stats.total) * 100 : 0}%` }} />
                              <div className="bg-rose-400 h-full transition-all" style={{ width: `${stats.total ? ((stats.failed || 0) / stats.total) * 100 : 0}%` }} />
                              <div className="bg-amber-300 h-full transition-all" style={{ width: `${stats.total ? (((stats as any).blocked || 0) / stats.total) * 100 : 0}%` }} />
                            </div>
                          </div>
                        )}

                        {/* Why it stopped — the reason Meta gave, on the campaign itself.
                            A campaign that was PAUSED is a red problem. A campaign that finished with
                            losses is amber at most: most of those refusals are Meta's marketing
                            frequency cap, which nobody can fix and which needs no action at all. Painting
                            that red is how a normal outcome reads as a broken product. */}
                        {(b as any).pause_reason && (() => {
                          const alarm = b.status === 'paused' || b.status === 'failed'
                          return (
                            <div className={`flex items-start gap-2 rounded-2xl border px-3 py-2 ${alarm ? 'border-rose-200 bg-rose-50' : 'border-amber-200 bg-amber-50'}`}>
                              <span className={`mt-0.5 ${alarm ? 'text-rose-500' : 'text-amber-500'}`}>{alarm ? '⚠' : 'ℹ'}</span>
                              <p className={`text-[11px] font-semibold leading-relaxed ${alarm ? 'text-rose-800' : 'text-amber-800'}`}>{(b as any).pause_reason}</p>
                            </div>
                          )
                        })()}

                        <div className="flex justify-between items-center text-[10px] text-slate-400 font-bold">
                          <span>Created at: {new Date(b.created_at).toLocaleDateString()}</span>
                          {b.sent_at && <span>Executed: {new Date(b.sent_at).toLocaleTimeString()}</span>}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

      {/* SAMPLE AUDIENCE CONTACTS INSPECTION MODAL */}
      

      {/* LIVE CAMPAIGN STATS MODAL */}
      {selectedStatsBroadcast && (
        <div className="fixed inset-0 z-[999] bg-slate-900/70 backdrop-blur-md flex items-center justify-center p-4 pb-24 animate-in fade-in duration-200">
          <div className="bg-white border border-slate-200 rounded-[2.5rem] w-full max-w-4xl max-h-[78vh] overflow-hidden shadow-2xl flex flex-col animate-in zoom-in-95 duration-200">
            
            {/* Modal Header */}
            <div className="p-6 border-b border-slate-100 bg-slate-50/50 flex justify-between items-center shrink-0">
              <div>
                <div className="flex items-center gap-2">
                  <span className="bg-indigo-100 text-indigo-700 text-[10px] font-black px-2.5 py-0.5 rounded-md uppercase tracking-wider">
                    📊 Live Analytics
                  </span>
                  <span className="text-[11px] font-bold text-slate-400">ID: {selectedStatsBroadcast.id.slice(0, 8)}</span>
                </div>
                <h3 className="text-lg font-black text-slate-900 mt-1">{selectedStatsBroadcast.title}</h3>
                <p className="text-xs text-slate-500 font-semibold mt-0.5">
                  Template: <span className="font-mono text-slate-700">{selectedStatsBroadcast.template_name}</span> • Audience: {selectedStatsBroadcast.recipient_stage}
                </p>
                {/**
                 * WHICH PICTURE WENT OUT.
                 *
                 * The header media is required by the template and is now stored on the campaign, but the
                 * owner had no way to see what was actually attached — a campaign went out with the wrong
                 * illustration and nothing on this screen said so.
                 */}
                {(selectedStatsBroadcast as any).header_media_url ? (
                  <div className="mt-1.5 flex items-center gap-2">
                    <img
                      src={(selectedStatsBroadcast as any).header_media_url}
                      alt="Header media used for this campaign"
                      className="h-10 w-10 rounded-lg object-cover border border-slate-200"
                    />
                    <span className="text-[10px] font-semibold text-slate-500">
                      Header picture used
                    </span>
                  </div>
                ) : getTemplateHeaderType(selectedStatsBroadcast.template_name) ? (
                  <p className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] font-bold text-amber-800">
                    No header picture was recorded for this campaign — this template needs one. Launch it again with a picture.
                  </p>
                ) : null}
              </div>

              <div className="flex items-center gap-2">
                {/* The four things that can be done to a campaign that has stopped. Each one reports
                    exactly what it changed, so "Resume" cannot be mistaken for "Resent". */}
                {/**
                  * A WORKING CAMPAIGN SAYS SO; IT DOES NOT ASK TO BE PUSHED.
                  *
                  * The owner's rule: "if I said send to 1,000, just do it". A queue that is draining says
                  * that it is draining. Resume appears only when the campaign actually STOPPED — paused
                  * with a reason, or Meta blocked the remainder — because then there is a decision to make.
                  */}
                {statsData?.broadcast?.status === 'processing' && (
                  <button
                    onClick={() => handleBroadcastAction(selectedStatsBroadcast.id, 'pause')}
                    disabled={resumingBroadcast}
                    className="px-3 py-1.5 bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 rounded-full text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-all disabled:opacity-50"
                    title="Stop sending; the queue is kept and can be resumed"
                  >
                    Pause
                  </button>
                )}
                {statsData?.broadcast?.status === 'processing' && (statsData?.stats?.pending || 0) > 0 && (
                  <span className="px-3 py-1.5 bg-blue-50 text-blue-700 border border-blue-200 rounded-full text-xs font-bold flex items-center gap-1.5">
                    <Loader2 size={13} className="animate-spin" />
                    sending {(statsData?.stats?.pending || 0).toLocaleString()} on its own
                  </span>
                )}
                {statsData?.broadcast?.status === 'paused' && (
                  <button
                    onClick={() => handleBroadcastAction(selectedStatsBroadcast.id, 'resume')}
                    disabled={resumingBroadcast}
                    className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-full text-xs font-bold flex items-center gap-1.5 shadow-sm cursor-pointer transition-all disabled:opacity-50"
                    title="Put the remaining (and previously blocked) recipients back in the queue"
                  >
                    {resumingBroadcast ? (
                      <>
                        <Loader2 size={13} className="animate-spin" />
                        <span>Working…</span>
                      </>
                    ) : (
                      <>
                        <Send size={13} />
                        <span>Resume sending ({(statsData?.stats?.pending || 0) + (statsData?.stats?.blocked || 0)})</span>
                      </>
                    )}
                  </button>
                )}
                {(statsData?.stats?.failed || 0) > 0 && (
                  <button
                    onClick={() => handleBroadcastAction(selectedStatsBroadcast.id, 'retry_failed')}
                    disabled={resumingBroadcast}
                    className="px-3 py-1.5 bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 rounded-full text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-all disabled:opacity-50"
                    title="Give the failed recipients another attempt"
                  >
                    <RefreshCw size={12} /> Retry failed ({statsData?.stats?.failed})
                  </button>
                )}
                {statsData?.stats?.pending > 0 && (
                  <button
                    onClick={() => handleBroadcastAction(selectedStatsBroadcast.id, 'cancel')}
                    disabled={resumingBroadcast}
                    className="px-3 py-1.5 bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-full text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-all disabled:opacity-50"
                    title="Stop for good: unsent recipients will not be messaged"
                  >
                    Cancel
                  </button>
                )}
                <button
                  onClick={() => fetchBroadcastStats(selectedStatsBroadcast.id)}
                  disabled={loadingStats}
                  className="p-2 bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 rounded-full transition-all text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  title="Refresh Live Analytics"
                >
                  <RefreshCw size={14} className={loadingStats ? 'animate-spin text-indigo-600' : ''} />
                </button>
                <button
                  onClick={() => {
                    setSelectedStatsBroadcast(null)
                    setStatsData(null)
                  }}
                  className="p-2 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-full transition-colors cursor-pointer"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="p-6 overflow-y-auto space-y-6 flex-1 bg-slate-50/30">
              {/**
               * A STALLED CAMPAIGN MUST LOOK STALLED.
               *
               * The queue count dropping to a standstill looked exactly like a campaign that was busy.
               * Measured once: 936 recipients queued, last progress 17 minutes earlier, and the screen
               * said nothing — the owner's only clue was that the numbers had stopped moving.
               */}
              {(statsData as any)?.stalledForMinutes >= 5 && (statsData?.stats?.pending || 0) > 0 && (
                <div className="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3">
                  <p className="text-xs font-black text-amber-900">
                    Not sending: the queue has not moved for {(statsData as any).stalledForMinutes} minutes
                  </p>
                  <p className="mt-0.5 text-[11px] font-semibold text-amber-800">
                    {statsData?.stats?.pending?.toLocaleString()} recipient(s) are still waiting. Press{' '}
                    <strong>Resume</strong> to push the queue now — the sender is restarted automatically, and the
                    reasons for anything already refused are below.
                  </p>
                </div>
              )}
              {loadingStats ? (
                <div className="py-20 text-center text-xs font-bold text-slate-400 flex flex-col items-center justify-center gap-2">
                  <Loader2 size={28} className="animate-spin text-indigo-600" />
                  <span>Fetching live recipient responses and delivery stats...</span>
                </div>
              ) : statsData ? (
                <>
                  {/* KPI Cards Row */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                    <div className="bg-white border border-slate-200/80 p-3.5 rounded-2xl shadow-xs space-y-1">
                      <span className="text-[9px] font-black text-slate-400 uppercase tracking-wider block">Target Recipients</span>
                      <div className="text-xl font-black text-slate-900">{statsData.stats.total}</div>
                      <span className="text-[9px] font-extrabold text-slate-500 block">100% Total Segment</span>
                    </div>

                    <div className="bg-emerald-50/60 border border-emerald-100 p-3.5 rounded-2xl shadow-xs space-y-1">
                      <span className="text-[9px] font-black text-emerald-700 uppercase tracking-wider block">Delivered</span>
                      <div className="text-xl font-black text-emerald-900">{statsData.stats.sent}</div>
                      <span className="text-[9px] font-extrabold text-emerald-600 block">{statsData.stats.deliveryRate}% Delivery Rate</span>
                    </div>

                    <div className="bg-violet-50/70 border border-violet-200 p-3.5 rounded-2xl shadow-xs space-y-1">
                      <span className="text-[9px] font-black text-violet-700 uppercase tracking-wider block">🔥 Button Clicked</span>
                      <div className="text-xl font-black text-violet-950">{statsData.stats.buttonClickCount || 0}</div>
                      <span className="text-[9px] font-extrabold text-violet-600 block">{statsData.stats.clickRate || '0'}% CTR (Interested)</span>
                    </div>

                    <div className="bg-blue-50/60 border border-blue-100 p-3.5 rounded-2xl shadow-xs space-y-1">
                      <span className="text-[9px] font-black text-blue-700 uppercase tracking-wider block">Total Responses</span>
                      <div className="text-xl font-black text-blue-900">{statsData.stats.replyCount}</div>
                      <span className="text-[9px] font-extrabold text-blue-600 block">{statsData.stats.responseRate}% Response Rate</span>
                    </div>

                    <div className="bg-amber-50/60 border border-amber-100 p-3.5 rounded-2xl shadow-xs space-y-1">
                      <span className="text-[9px] font-black text-amber-700 uppercase tracking-wider block">Pending Queue</span>
                      <div className="text-xl font-black text-amber-900">{statsData.stats.pending || 0}</div>
                      <span className="text-[9px] font-extrabold text-amber-600 block">Sending in progress</span>
                    </div>

                    <div className="bg-rose-50/60 border border-rose-100 p-3.5 rounded-2xl shadow-xs space-y-1">
                      <span className="text-[9px] font-black text-rose-700 uppercase tracking-wider block">Failed / Rejected</span>
                      <div className="text-xl font-black text-rose-900">{statsData.stats.failed}</div>
                      <span className="text-[9px] font-extrabold text-rose-600 block">Delivery errors</span>
                    </div>
                  </div>

                  {/**
                   * WHY THEY FAILED.
                   *
                   * "36 failed" with no cause is the least useful shape a failure report can take — the
                   * reason was stored on every row but only visible as a tooltip on one. Meta's own codes
                   * are grouped and translated, so the owner reads "20 · they have had too many marketing
                   * messages recently" instead of a number.
                   */}
                  {(statsData.stats.failed || 0) > 0 && (
                    <div className="rounded-2xl border border-rose-200 bg-rose-50/50 p-4 shadow-xs">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="text-xs font-black uppercase tracking-wider text-rose-800">
                          Why {statsData.stats.failed} message{statsData.stats.failed === 1 ? '' : 's'} failed
                        </h4>
                        {(statsData as any).failures?.reasons?.length > 0 && (
                          <button
                            onClick={() => setStatsFilterStatus('failed')}
                            className="text-[10px] font-bold text-rose-700 hover:underline"
                          >
                            show only those
                          </button>
                        )}
                      </div>
                      {(statsData as any).failures?.reasons?.length ? (
                        <ul className="mt-2 space-y-1.5">
                      {(statsData as any).failures.reasons.map((reason: any) => (
                            <li key={reason.code} className="flex items-start gap-2 text-[11px] leading-relaxed">
                              <span className="mt-0.5 shrink-0 rounded bg-white px-1.5 py-0.5 text-[9px] font-black text-rose-700 border border-rose-200 tabular-nums">
                                {reason.count}
                              </span>
                              <span className="text-slate-700 font-semibold">{reason.reason}</span>
                              {reason.code && reason.code !== 'unknown' && (
                                <span className="ml-auto shrink-0 text-[9px] font-bold text-slate-400 tabular-nums">
                                  {reason.code}
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="mt-1 text-[11px] font-semibold text-slate-600">
                          The reasons were not recorded for this campaign (it was sent before they were kept). Newer
                          campaigns show Meta&apos;s own explanation here.
                        </p>
                      )}
                      <p className="mt-2 text-[10px] font-semibold text-rose-700/80">
                        Nothing is lost: <strong>Retry failed</strong> puts those people back in the queue once the cause is
                        fixed.
                      </p>
                    </div>
                  )}

                  {/* Recipient List & Search Filters */}
                  <div className="bg-white border border-slate-200/80 rounded-2xl p-4 shadow-xs space-y-4">
                    <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-3 border-b border-slate-100 pb-3">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-black text-slate-800 uppercase tracking-wider">Recipient Details Breakdown</span>
                        <span className="bg-slate-100 text-slate-600 text-[10px] font-bold px-2 py-0.5 rounded-full">
                          {statsData.recipients?.length || 0} Leads
                        </span>
                      </div>

                      {/* Download Filtered CSV Button & Filter Pills */}
                      <div className="flex flex-wrap items-center gap-2 w-full md:w-auto justify-between md:justify-end">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            onClick={() => setStatsFilterStatus('all')}
                            className={`text-[10px] font-bold px-2.5 py-1 rounded-full transition-all cursor-pointer ${
                              statsFilterStatus === 'all' ? 'bg-slate-900 text-white shadow-xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                            }`}
                          >
                            All ({statsData.recipients?.length || 0})
                          </button>
                          <button
                            onClick={() => setStatsFilterStatus('clicked')}
                            className={`text-[10px] font-bold px-2.5 py-1 rounded-full transition-all cursor-pointer flex items-center gap-1 ${
                              statsFilterStatus === 'clicked' ? 'bg-violet-600 text-white shadow-xs' : 'bg-violet-50 text-violet-700 hover:bg-violet-100'
                            }`}
                          >
                            <span>🔥 Clicked ({statsData.stats.buttonClickCount || 0})</span>
                          </button>
                          <button
                            onClick={() => setStatsFilterStatus('sent')}
                            className={`text-[10px] font-bold px-2.5 py-1 rounded-full transition-all cursor-pointer ${
                              statsFilterStatus === 'sent' ? 'bg-emerald-600 text-white shadow-xs' : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                            }`}
                          >
                            Delivered ({statsData.stats.sent})
                          </button>
                          <button
                            onClick={() => setStatsFilterStatus('replied')}
                            className={`text-[10px] font-bold px-2.5 py-1 rounded-full transition-all cursor-pointer ${
                              statsFilterStatus === 'replied' ? 'bg-blue-600 text-white shadow-xs' : 'bg-blue-50 text-blue-700 hover:bg-blue-100'
                            }`}
                          >
                            Replied ({statsData.stats.replyCount})
                          </button>
                          <button
                            onClick={() => setStatsFilterStatus('pending')}
                            className={`text-[10px] font-bold px-2.5 py-1 rounded-full transition-all cursor-pointer ${
                              statsFilterStatus === 'pending' ? 'bg-amber-600 text-white shadow-xs' : 'bg-amber-50 text-amber-700 hover:bg-amber-100'
                            }`}
                          >
                            Pending ({statsData.stats.pending || 0})
                          </button>
                          <button
                            onClick={() => setStatsFilterStatus('failed')}
                            className={`text-[10px] font-bold px-2.5 py-1 rounded-full transition-all cursor-pointer ${
                              statsFilterStatus === 'failed' ? 'bg-red-600 text-white shadow-xs' : 'bg-red-50 text-red-700 hover:bg-red-100'
                            }`}
                          >
                            Failed ({statsData.stats.failed})
                          </button>
                        </div>

                        <button
                          onClick={downloadFilteredCSV}
                          className="bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] font-black px-3 py-1.5 rounded-full transition-all flex items-center gap-1.5 shadow-sm cursor-pointer active:scale-95 shrink-0"
                          title="Download leads matching the currently selected filter as CSV"
                        >
                          <Download size={12} /> Download Filtered CSV
                        </button>
                      </div>
                    </div>

                    {/* Search Bar */}
                    <div className="relative">
                      <Search size={14} className="absolute left-3 top-2.5 text-slate-400" />
                      <input
                        type="text"
                        value={statsSearchQuery}
                        onChange={(e) => setStatsSearchQuery(e.target.value)}
                        placeholder="Search recipient by name or phone..."
                        className="w-full pl-9 pr-4 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold outline-none focus:border-indigo-400"
                      />
                    </div>

                    {/* Recipient Table */}
                    <div className="overflow-x-auto max-h-72 overflow-y-auto border border-slate-100 rounded-xl">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="bg-slate-50 text-[9px] font-black text-slate-400 uppercase tracking-widest border-b border-slate-100 sticky top-0 bg-slate-50 z-10">
                            <th className="p-3">Lead Name & Phone</th>
                            <th className="p-3">Delivery Status</th>
                            <th className="p-3">Response Activity</th>
                            <th className="p-3">Sent Time</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 text-xs">
                          {(() => {
                            const filtered = (statsData.recipients || []).filter((r: any) => {
                              const matchesSearch = !statsSearchQuery || 
                                r.name.toLowerCase().includes(statsSearchQuery.toLowerCase()) || 
                                r.phone.includes(statsSearchQuery);
                              
                              if (!matchesSearch) return false;
                              if (statsFilterStatus === 'clicked') return r.is_button_click || r.status === 'clicked';
                              if (statsFilterStatus === 'sent') return r.status === 'sent';
                              if (statsFilterStatus === 'replied') return r.has_replied;
                              if (statsFilterStatus === 'pending') return r.status === 'pending';
                              if (statsFilterStatus === 'failed') return r.status === 'failed';
                              return true;
                            });

                            if (filtered.length === 0) {
                              return (
                                <tr>
                                  <td colSpan={4} className="p-6 text-center text-xs text-slate-400 font-medium">
                                    No recipients match the selected criteria.
                                  </td>
                                </tr>
                              );
                            }

                            return filtered.map((r: any) => (
                              <tr key={r.id} className="hover:bg-slate-50/80 transition-colors">
                                <td className="p-3">
                                  <div className="font-bold text-slate-800">{r.name}</div>
                                  <div className="text-[10px] text-slate-400 font-semibold">{r.phone}</div>
                                </td>
                                <td className="p-3">
                                  {r.status === 'sent' ? (
                                    <span className="inline-flex items-center gap-1 text-[9px] font-black text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200/60">
                                      ✓ Delivered
                                    </span>
                                  ) : r.status === 'pending' ? (
                                    <span className="inline-flex items-center gap-1 text-[9px] font-black text-amber-700 bg-amber-50 px-2 py-0.5 rounded-md border border-amber-200/60">
                                      ⏳ Pending
                                    </span>
                                  ) : (
                                    <div className="space-y-0.5">
                                      <span className="inline-flex items-center gap-1 text-[9px] font-black text-red-700 bg-red-50 px-2 py-0.5 rounded-md border border-red-200/60" title={r.error_message}>
                                        ✕ Failed
                                      </span>
                                      {/* The reason belongs on the row, not in a tooltip nobody hovers. */}
                                      {r.error_message && (
                                        <p className="text-[10px] font-semibold text-red-700/80 max-w-[22rem] line-clamp-2">
                                          {r.error_message}
                                        </p>
                                      )}
                                    </div>
                                  )}
                                </td>
                                <td className="p-3">
                                  {r.is_button_click || r.status === 'clicked' ? (
                                    <div className="space-y-0.5">
                                      <span className="inline-flex items-center gap-1 text-[9px] font-black text-violet-800 bg-violet-100 px-2 py-0.5 rounded-md border border-violet-200">
                                        🔥 Clicked Interested!
                                      </span>
                                      {r.last_message && (
                                        <p className="text-[10px] text-slate-500 font-semibold truncate max-w-xs">{r.last_message}</p>
                                      )}
                                    </div>
                                  ) : r.has_replied ? (
                                    <div className="space-y-0.5">
                                      <span className="inline-flex items-center gap-1 text-[9px] font-black text-blue-700 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-200/60">
                                        💬 Replied
                                      </span>
                                      {r.last_message && (
                                        <p className="text-[10px] text-slate-500 font-semibold truncate max-w-xs">{r.last_message}</p>
                                      )}
                                    </div>
                                  ) : (
                                    <span className="text-[10px] text-slate-400 font-medium">No reply yet</span>
                                  )}
                                </td>
                                <td className="p-3 text-[10px] text-slate-400 font-semibold">
                                  {r.sent_at ? new Date(r.sent_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}
                                </td>
                              </tr>
                            ));
                          })()}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

          {/* TAB CONTENT: QUALIFICATION FLOWS */}
          
        </div>
      </div>
    </div>
  )
}

// Timing delay input sub-component
interface DelayInputProps {
  initialDelay: number | null | undefined
  onSave: (newDelay: number) => void
}

function DelayInput({ initialDelay, onSave }: DelayInputProps) {
  const safeDelay = initialDelay ?? 0
  const [val, setVal] = useState(safeDelay.toString())

  useEffect(() => {
    setVal((initialDelay ?? 0).toString())
  }, [initialDelay])

  const handleBlur = () => {
    const parsed = parseInt(val)
    if (isNaN(parsed) || parsed < 0) {
      setVal((initialDelay ?? 0).toString())
    } else if (parsed !== (initialDelay ?? 0)) {
      onSave(parsed)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      (e.target as HTMLInputElement).blur()
    }
  }

  return (
    <div className="flex items-center gap-2 text-[10px] sm:text-xs font-bold text-slate-500 bg-slate-50 border border-slate-200/60 py-1.5 px-3 rounded-2xl">
      <span>Trigger Delay:</span>
      <input 
        type="number" 
        value={val}
        min={0}
        onChange={(e) => setVal(e.target.value)}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        className="w-10 text-center bg-white border border-slate-200 rounded-lg py-0.5 text-slate-800 font-extrabold focus:border-blue-500 outline-none transition-all"
      />
      <span className="text-slate-400">minutes</span>
    </div>
  )
}

// Credentials manual setup sub-form
interface DevOverrideFormProps {
  userId: string | null
  onSave: () => void
}

function DevOverrideForm({ userId, onSave }: DevOverrideFormProps) {
  const supabase = createClient()
  const [token, setToken] = useState('')
  const [wabaId, setWabaId] = useState('')
  const [phoneId, setPhoneId] = useState('')
  const [phoneNumber, setPhoneNumber] = useState('')
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!userId) return

    if (!token.trim() || !wabaId.trim() || !phoneId.trim() || !phoneNumber.trim()) {
      toast.error("All fields are required")
      return
    }

    setLoading(true)
    try {
      const { error } = await supabase
        .from('profiles')
        .update({
          whatsapp_access_token: token.trim(),
          whatsapp_waba_id: wabaId.trim(),
          whatsapp_phone_number_id: phoneId.trim(),
          whatsapp_phone_number: phoneNumber.trim(),
          whatsapp_connected_at: new Date().toISOString()
        })
        .eq('id', userId)

      if (error) throw error

      toast.success("Sandbox credentials saved! ✨")
      
      // Trigger default templates auto-seeding in the background
      fetch('/api/whatsapp/templates/auto-seed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId })
      })
      .then(res => res.json())
      .then(data => {
        if (data.success && data.submitted > 0) {
          toast.success(`Registered ${data.submitted} default WhatsApp templates for Meta approval! 🚀`)
        }
      })
      .catch(err => console.error('[AUTO SEED] Failed:', err))

      onSave()
      setToken('')
      setWabaId('')
      setPhoneId('')
      setPhoneNumber('')
    } catch (err: any) {
      toast.error(`Override failed: ${err.message}`)
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3 bg-white border border-slate-200/60 p-4 rounded-2xl">
      <div className="space-y-1">
        <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider block ml-0.5">Temporary Access Token</label>
        <textarea 
          rows={2}
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="EAAMa..."
          className="w-full bg-slate-50 hover:bg-slate-100/50 focus:bg-white border border-slate-200 py-1.5 px-3 rounded-xl text-xs font-mono outline-none text-slate-800 focus:border-indigo-500 transition-all resize-none"
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider block ml-0.5">WABA ID</label>
          <input 
            type="text" 
            value={wabaId}
            onChange={(e) => setWabaId(e.target.value)}
            placeholder="177739..."
            className="w-full bg-slate-50 hover:bg-slate-100/50 focus:bg-white border border-slate-200 py-1.5 px-3 rounded-xl text-xs font-mono outline-none text-slate-800 focus:border-indigo-500 transition-all"
          />
        </div>
        <div className="space-y-1">
          <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider block ml-0.5">Phone ID</label>
          <input 
            type="text" 
            value={phoneId}
            onChange={(e) => setPhoneId(e.target.value)}
            placeholder="114095..."
            className="w-full bg-slate-50 hover:bg-slate-100/50 focus:bg-white border border-slate-200 py-1.5 px-3 rounded-xl text-xs font-mono outline-none text-slate-800 focus:border-indigo-500 transition-all"
          />
        </div>
      </div>

      <div className="space-y-1">
        <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider block ml-0.5">Sender Number</label>
        <input 
          type="text" 
          value={phoneNumber}
          onChange={(e) => setPhoneNumber(e.target.value)}
          placeholder="+1 555 663 3659"
          className="w-full bg-slate-50 hover:bg-slate-100/50 focus:bg-white border border-slate-200 py-1.5 px-3 rounded-xl text-xs font-bold outline-none text-slate-800 focus:border-indigo-500 transition-all"
        />
      </div>

      <button
        type="submit"
        disabled={loading}
        className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs py-2.5 px-4 rounded-xl transition-all flex items-center justify-center gap-2 active:scale-95"
      >
        {loading && <Loader2 size={12} className="animate-spin" />}
        Save Sandbox Credentials
      </button>
    </form>
  )
}
