'use client'

import { useState, useEffect, useRef, useMemo } from 'react'
import { MessageCircle, UserPlus, CalendarClock, BellRing, LucideIcon, Send, Inbox, User, Loader2, ArrowLeft, ChevronDown, ChevronUp, Pencil, Save, FileText, X, Package, RefreshCw, CreditCard, Target, Check, CheckCheck, Eye, SlidersHorizontal, Sparkles, Tag, Search, AlertTriangle, ExternalLink, Phone, CornerDownLeft } from 'lucide-react'
import { createClient } from '@/utils/supabase/client'
import { getPropertyDisplayLabel } from '@/utils/property-helper'
import { getPropertyTags } from '@/utils/property-tags'
import { toast } from 'sonner'
import WhatsAppTemplateMediaPicker from '@/components/WhatsAppTemplateMediaPicker'
import WhatsAppLivePreview from '@/components/WhatsAppLivePreview'
import WhatsAppGrowthTools from '@/components/whatsapp/WhatsAppGrowthTools'

const TEMPLATE_BODY_MAP: Record<string, string> = {
  hello_world: 'Hello! This is a standard welcome message from Meta Sandbox.',
  lead_intake_welcome_1: 'Hi {{1}}, thanks for reaching out to {{2}}! We received your inquiry regarding {{3}}. Would you like to schedule a quick call or have the brochure sent over?',
  booking_confirmation_generic: 'Hi {{1}}, this is a confirmation for your appointment with {{2}} regarding {{3}}. Please let us know if you need to reschedule.',
  universal_followup_v2: 'Hi {{1}}, just following up from {{2}} regarding your inquiry for {{3}}. We have some exciting updates and new details to share with you. When would be a good time to connect?',
  universal_breakup_followup: 'Hi {{1}}, we haven\'t heard back from you regarding {{2}} for {{3}}. We will pause our follow-ups for now to respect your time. Feel free to reach back out whenever you\'re ready!',
  quick_followup: 'Hi {{1}}, following up on your inquiry with {{2}}. Let us know if you have any questions!',
  sakhsi: 'Hi! Sakshi here, your Dubai property advisor. You had enquired about Dubai properties with us earlier.\n\n*Best time to look again:* homes from just 5% down payment, easy monthly plans, tax-free rental income.\n*Offers closing this month ‼️*\nClick "Interested" and I\'ll send you the best options',
  marq: '*✨ Pay 40% now, 60% on possession.*\n\nStop renting ordinary. Own Aerocity’s finest G+22 luxury living! 🚀\n\nThe Marq, PR-7 Airport Rd: 3, 4 & 5 BHKs (2525-5050 sqft).\n\n📞 Call HOMCOM REALTORS: +919779278117'
}

// Map String names to Actual Icons
const iconMap: Record<string, LucideIcon> = {
  'UserPlus': UserPlus,
  'CalendarClock': CalendarClock,
  'BellRing': BellRing,
  'MessageCircle': MessageCircle
}

type Automation = {
  id: string
  title: string
  description: string
  icon_name: string
  is_active: boolean
  stats: string
}

type Chat = {
  id: string
  recipient_phone: string
  recipient_name?: string
  last_message_text?: string
  unread_count: number
  updated_at: string
  lead_id?: string | null
  flow_completed?: boolean
  flow_answers?: any
}

type Message = {
  id: string
  chat_id: string
  direction: 'inbound' | 'outbound'
  message_text: string
  created_at: string
  media_url?: string | null
  media_type?: string | null
}

export default function AutomationPage() {
  const supabase = createClient()
  
  // Get impersonate ID from URL for super-admin sub-account viewing
  const getImpersonateId = () => {
    if (typeof window === 'undefined') return null
    return new URLSearchParams(window.location.search).get('impersonate')
  }
  const buildApiUrl = (base: string, extraParams?: Record<string, string>) => {
    const impersonateId = getImpersonateId()
    const params = new URLSearchParams()
    if (impersonateId) params.set('impersonate', impersonateId)
    if (extraParams) Object.entries(extraParams).forEach(([k, v]) => params.set(k, v))
    const qs = params.toString()
    return qs ? `${base}?${qs}` : base
  }
  
  // Helper to resolve media URLs (bypassing media proxy for direct public URLs like Cloudflare R2 or standard web images)
  const getResolvedMediaUrl = (url: string | null | undefined): string | null => {
    if (!url) return null;
    const cleanUrl = url.trim();
    if (cleanUrl.startsWith('http://') || cleanUrl.startsWith('https://')) {
      if (!cleanUrl.includes('graph.facebook.com') && !cleanUrl.includes('lookaside.fbsbx.com')) {
        return cleanUrl;
      }
    }
    return `/api/whatsapp/media-proxy?url=${encodeURIComponent(cleanUrl)}`;
  }

  // Helper to extract image URL from message text if media_url is missing in DB
  const extractImageFromText = (text: string | null | undefined): string | null => {
    if (!text) return null;
    // 1. Direct image link (jpg, png, webp, gif, r2, supabase storage)
    const imgRegex = /(https?:\/\/[^\s<>'"]+\.(?:jpg|jpeg|png|webp|gif)(\?[^\s<>'"]*)?|https?:\/\/[^\s<>'"]+\/storage\/v1\/object\/public\/[^\s<>'"]+|https?:\/\/pub-[^\s<>'"]+\.[^\s<>'"]+)/i;
    const match = text.match(imgRegex);
    if (match) return match[0];

    // 2. Match property ID in URL (e.g. property=31f442a8-971d-4ead-9e05-a8eccc1a0f43)
    const propMatch = text.match(/property=([a-f0-9-]{36})/i);
    if (propMatch && propMatch[1]) {
      const propId = propMatch[1];
      const matchedProp = properties.find(p => p.id === propId);
      if (matchedProp) {
        const propImg = matchedProp.image_url || (matchedProp.images && matchedProp.images.length > 0 ? matchedProp.images[0] : null);
        if (propImg) return propImg;
      }
    }

    // 3. Match property title if message contains [Image Product Card], [IMAGE], or 🏷️
    if (text.includes('[Image Product Card]') || text.includes('[IMAGE]') || text.includes('🏷️')) {
      for (const p of properties) {
        if (p.title && text.toLowerCase().includes(p.title.toLowerCase())) {
          const propImg = p.image_url || (p.images && p.images.length > 0 ? p.images[0] : null);
          if (propImg) return propImg;
        }
      }
    }

    return null;
  }

  // Pre-approved template text map for fallback expansion
  const TEMPLATE_BODY_MAP: Record<string, string> = {
    'auto_lead_welcome': 'Hi {{1}}, thank you for reaching out to {{2}}. We have received your inquiry and our team will get back to you shortly. In the meantime, if you have any questions, feel free to reply directly to this message!',
    'auto_drip_followup_24h': 'Hi {{1}}, just checking in on your request with {{2}} from yesterday. Do you have any questions or would you like to schedule a quick call to discuss how we can help you?',
    'auto_drip_followup_48h': 'Hello {{1}}, we\'d love to help you get started at {{2}}. Let us know if you\'d like to book a demo slot or speak with one of our representatives.',
    'auto_reminder_24h': 'Hi {{1}}, this is a quick reminder of your scheduled appointment with {{2}} tomorrow. We look forward to speaking with you!',
    'auto_reminder_4h': 'Hi {{1}}, looking forward to our appointment today in 4 hours. Please let us know if you need to reschedule.',
    'auto_reminder_1h': 'Hi {{1}}, our meeting starts in 1 hour. We look forward to connecting with you shortly!',
    'auto_reminder_15m': 'Hi {{1}}, we are starting in 15 minutes! Please get ready for our call.',
    'universal_followup_v2': 'Hi {{1}}, hope you\'re having a good day! Following up from {{2}} regarding {{3}}. {{4}} Would you like me to share more details or arrange a quick call?',
    'universal_breakup_followup': 'Hi {{1}}, hope you\'re doing well! Following up from {{2}} regarding {{3}}. Should we keep your inquiry active, or are you all sorted for now?',
    'hello_world': 'Welcome and thank you for choosing {{2}}. How can we help you today?',
    'lead_auto_response': 'Thank you for reaching out to {{2}}! We have received your request and our team will connect with you shortly.',
    'sakhsi': "Hi! Sakshi here, your Dubai property advisor. You had enquired about Dubai properties with us earlier.\n\n*Best time to look again:* homes from just 5% down payment, easy monthly plans, tax-free rental income.\n*Offers closing this month ‼️*\nClick \"Interested\" and I'll send you the best options",
    'marq': "*✨ Pay 40% now, 60% on possession.*\n\nStop renting ordinary. Own Aerocity’s finest G+22 luxury living! 🚀\n\nThe Marq, PR-7 Airport Rd: 3, 4 & 5 BHKs (2525-5050 sqft).\n\n📞 Call HOMCOM REALTORS: +919779278117"
  };

  // Pre-approved template buttons map for fallback expansion
  const TEMPLATE_BUTTONS_MAP: Record<string, string[]> = {
    'investment_inquiry': ['View Properties'],
    'auto_drip_followup_48h': ['Connect with Expert'],
    'sakhsi': ['Interested!'],
    'marq': ['View Payment Plan']
  };

  // Helper to resolve full template content, body text, and interactive buttons
  const resolveTemplateContent = (text: string, leadName?: string, bizName?: string) => {
    if (!text) return null;
    let templateName = '';

    if (text.startsWith('Sent Template:')) {
      templateName = text.replace('Sent Template:', '').trim();
    } else if (text.startsWith('📋 Template:')) {
      templateName = text.replace('📋 Template:', '').trim();
    } else {
      // Check if text matches any loaded template body or name
      const foundTpl = templates.find(t => {
        const bodyComp = t.components?.find((c: any) => c.type === 'BODY' || c.type === 'body');
        if (bodyComp?.text) {
          const cleanTplBody = bodyComp.text.replace(/\{\{\d+\}\}/g, '').trim();
          if (!cleanTplBody) return false;
          // Short template bodies (e.g. "test") must match the full message, not a substring like "latest".
          if (cleanTplBody.length < 15) return text.trim() === cleanTplBody;
          if (text.includes(cleanTplBody.slice(0, 35))) return true;
        }
        return false;
      });
      if (foundTpl) {
        templateName = foundTpl.name;
      }
    }

    if (!templateName) return null;
    
    // Check Meta API templates loaded in state first
    const metaMatch = templates.find(t => t.name === templateName);
    let rawBody = '';
    let templateButtons: string[] = [];

    if (metaMatch && metaMatch.components) {
      const bodyComp = metaMatch.components.find((c: any) => c.type === 'BODY' || c.type === 'body');
      if (bodyComp && bodyComp.text) rawBody = bodyComp.text;

      const btnComp = metaMatch.components.find((c: any) => c.type === 'BUTTONS' || c.type === 'buttons');
      if (btnComp && btnComp.buttons && Array.isArray(btnComp.buttons)) {
        templateButtons = btnComp.buttons.map((b: any) => b.text || b.payload || 'Action').filter(Boolean);
      }
    }

    if (!rawBody) {
      rawBody = TEMPLATE_BODY_MAP[templateName] || text;
    }

    if (templateButtons.length === 0 && TEMPLATE_BUTTONS_MAP[templateName]) {
      templateButtons = TEMPLATE_BUTTONS_MAP[templateName];
    }

    // Replace template parameters
    const filledText = rawBody
      .replace(/\{\{1\}\}/g, leadName || 'there')
      .replace(/\{\{2\}\}/g, bizName || 'our team')
      .replace(/\{\{3\}\}/g, 'your inquiry')
      .replace(/\{\{4\}\}/g, 'soon');

    return {
      templateName,
      bodyText: filledText,
      buttons: templateButtons
    };
  }

  // Helper to format WhatsApp markdown formatting (*bold*, _italic_, ~strike~, code, and links)
  const renderFormattedWhatsAppText = (text: string) => {
    if (!text) return null;
    const lines = text.split('\n');
    return lines.map((line, lIdx) => {
      const tokenRegex = /(https?:\/\/[^\s<>'"]+|\*[^*]+\*|_[^_]+_|~[^~]+~)/g;
      const parts = line.split(tokenRegex);

      return (
        <span key={lIdx} className="block min-h-[1.1em]">
          {parts.map((part, pIdx) => {
            if (!part) return null;
            if (part.startsWith('http://') || part.startsWith('https://')) {
              return (
                <a
                  key={pIdx}
                  href={part}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-600 hover:underline font-semibold break-all"
                  onClick={(e) => e.stopPropagation()}
                >
                  {part}
                </a>
              );
            }
            if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
              return <strong key={pIdx} className="font-bold text-[#111b21]">{part.slice(1, -1)}</strong>;
            }
            if (part.startsWith('_') && part.endsWith('_') && part.length > 2) {
              return <em key={pIdx} className="italic">{part.slice(1, -1)}</em>;
            }
            if (part.startsWith('~') && part.endsWith('~') && part.length > 2) {
              return <s key={pIdx} className="line-through">{part.slice(1, -1)}</s>;
            }
            return <span key={pIdx}>{part}</span>;
          })}
        </span>
      );
    });
  }

  // Helper to format date & time for chats and messages (e.g. Today, 10:45 AM | Yesterday, 4:30 PM | 25 Jul, 10:45 AM)
  const formatChatDate = (dateString?: string | null) => {
    if (!dateString) return ''
    const d = new Date(dateString)
    if (isNaN(d.getTime())) return ''

    const now = new Date()
    const isToday = d.toDateString() === now.toDateString()

    const yesterday = new Date(now)
    yesterday.setDate(yesterday.getDate() - 1)
    const isYesterday = d.toDateString() === yesterday.toDateString()

    const isSameYear = d.getFullYear() === now.getFullYear()
    const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

    if (isToday) {
      return `Today, ${timeStr}`
    }
    if (isYesterday) {
      return `Yesterday, ${timeStr}`
    }
    if (isSameYear) {
      const monthDay = d.toLocaleDateString([], { day: 'numeric', month: 'short' })
      return `${monthDay}, ${timeStr}`
    }
    const fullDate = d.toLocaleDateString([], { day: 'numeric', month: 'short', year: '2-digit' })
    return `${fullDate}, ${timeStr}`
  }

  // Helper to format date headers in message timeline (e.g. Today, Yesterday, Mon, Jul 27)
  const getMessageDateHeader = (dateString?: string | null) => {
    if (!dateString) return ''
    const d = new Date(dateString)
    if (isNaN(d.getTime())) return ''

    const now = new Date()
    if (d.toDateString() === now.toDateString()) return 'Today'

    const yesterday = new Date(now)
    yesterday.setDate(yesterday.getDate() - 1)
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday'

    const isSameYear = d.getFullYear() === now.getFullYear()
    if (isSameYear) {
      return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
  }
  
  // Live Chat Inbox states (Cached in localStorage)
  const [chats, setChats] = useState<Chat[]>(() => {
    if (typeof window !== 'undefined') {
      const cached = localStorage.getItem('wa_cached_chats')
      if (cached) return JSON.parse(cached)
    }
    return []
  })
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null)
  const [chatSearchQuery, setChatSearchQuery] = useState('')
  const [messages, setMessages] = useState<Message[]>([])
  const [newMessageText, setNewMessageText] = useState('')
  const [loadingChats, setLoadingChats] = useState(false)
  const [loadingMessages, setLoadingMessages] = useState(false)

  // Filter chats in real-time by recipient name, phone number, or last message text
  const filteredChats = useMemo(() => {
    if (!chatSearchQuery.trim()) return chats
    const q = chatSearchQuery.toLowerCase().trim()
    const cleanNum = q.replace(/\D/g, '')
    return chats.filter(c => {
      const nameMatch = (c.recipient_name || '').toLowerCase().includes(q)
      const phoneMatch = (c.recipient_phone || '').includes(q) || (cleanNum.length > 0 && (c.recipient_phone || '').replace(/\D/g, '').includes(cleanNum))
      const msgMatch = (c.last_message_text || '').toLowerCase().includes(q)
      return nameMatch || phoneMatch || msgMatch
    })
  }, [chats, chatSearchQuery])
  const [selectedTemplate, setSelectedTemplate] = useState('hello_world')
  const [customTemplateName, setCustomTemplateName] = useState('')
  const [customTemplateLang, setCustomTemplateLang] = useState('en_US')
  const [sendingMessage, setSendingMessage] = useState(false)
  const [showTemplateInput, setShowTemplateInput] = useState(false)
  const [showTemplateModal, setShowTemplateModal] = useState(false)
  const [sendingProducts, setSendingProducts] = useState(false)
  type Property = {
    id: string
    title: string
    price?: string
    address?: string
    configurations?: string
    image_url?: string
    images?: string[]
  }
  const [properties, setProperties] = useState<Property[]>([])
  const [selectedPropertyId, setSelectedPropertyId] = useState('')
  const [showProductDropdown, setShowProductDropdown] = useState(false)
  const [loadingProperties, setLoadingProperties] = useState(false)
  const [activeMediaModal, setActiveMediaModal] = useState<any>(null)
  const [showTemplatePreviewModal, setShowTemplatePreviewModal] = useState(false)

  type MetaTemplate = {
    name: string
    status: string
    category: string
    language: string
    components: any[]
  }
  const [templates, setTemplates] = useState<MetaTemplate[]>([])
  const [loadingTemplates, setLoadingTemplates] = useState(false)
  const [selectedHeaderFormat, setSelectedHeaderFormat] = useState<'IMAGE' | 'VIDEO' | 'DOCUMENT' | null>(null)
  const [selectedHeaderMediaUrl, setSelectedHeaderMediaUrl] = useState('')
  const [templateVarValues, setTemplateVarValues] = useState<Record<string, string>>({})

  // Resolve template body text and detected parameters
  const getSelectedTemplateBody = () => {
    if (selectedTemplate === 'custom') return ''
    const tpl = templates.find(x => x.name === selectedTemplate)
    const bodyComp = tpl?.components?.find((c: any) => c.type === 'BODY' || c.type === 'body')
    if (bodyComp?.text) return bodyComp.text
    return TEMPLATE_BODY_MAP[selectedTemplate] || ''
  }

  const detectedTemplateVars = useMemo<number[]>(() => {
    const body = getSelectedTemplateBody()
    if (!body) return []
    const matches = body.match(/\{\{(\d+)\}\}/g) || []
    const nums: number[] = matches.map((m: string) => parseInt(m.replace(/\D/g, ''), 10))
    return Array.from(new Set(nums)).sort((a: number, b: number) => a - b)
  }, [selectedTemplate, templates])

  const selectedTemplateBody = getSelectedTemplateBody()

  // Admin & Billing Check states
  const [isAdmin, setIsAdmin] = useState(false)
  const [profile, setProfile] = useState<any>(null)
  const [billingStatus, setBillingStatus] = useState<any>(null)
  const [loadingBilling, setLoadingBilling] = useState(false)
  
  // Lead info panel
  type LeadInfo = {
    id: string
    name: string
    phone: string
    email: string
    pipeline_stage: string
    remarks: string
    custom_fields: Record<string, any>
    source: string
    created_at: string
    ad_name?: string
    campaign_id?: string
  }
  const [leadInfo, setLeadInfo] = useState<LeadInfo | null>(null)
  const [showLeadPanel, setShowLeadPanel] = useState(false)
  /**
   * The template gallery and the broadcast composer.
   *
   * Closed by default: the tab's day-to-day job is conversations, and the two extra panels are opened
   * deliberately. Nothing in them sends a message — see components/whatsapp/WhatsAppGrowthTools.tsx.
   */
  const [showGrowthTools, setShowGrowthTools] = useState(false)
  const [editingLead, setEditingLead] = useState(false)
  const [leadEditForm, setLeadEditForm] = useState({ name: '', email: '', pipeline_stage: '', remarks: '' })
  const [savingLead, setSavingLead] = useState(false)
  
  const messagesEndRef = useRef<HTMLDivElement>(null)

  // Cache chats updates
  useEffect(() => {
    if (chats.length > 0) {
      try {
        localStorage.setItem('wa_cached_chats', JSON.stringify(chats))
      } catch (e) {
        console.error('[WhatsApp Cache] Error caching chats:', e)
      }
    }
  }, [chats])

  const fetchProfileAndBilling = async () => {
    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (user) {
        const urlParams = new URLSearchParams(window.location.search)
        const impersonateId = urlParams.get('impersonate')

        let targetId = user.id
        const { data: authProfile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
        const isAuthAdmin = ['super_admin', 'agency', 'admin'].includes(authProfile?.role || '')
        if (impersonateId && isAuthAdmin) {
          targetId = impersonateId
        }

        // Explicit columns only. `profiles` carries per-tenant credentials
        // (whatsapp_access_token, facebook_token, elevenlabs_api_key,
        // voice_twilio_*); selecting `*` shipped them all to the browser. This
        // screen only needs identity, role and the WhatsApp number for display.
        const { data: prof } = await supabase
          .from('profiles')
          .select('id, email, full_name, business_name, role, parent_id, agency_id, avatar_url, logo_url, whatsapp_phone_number, whatsapp_connected_at, client_features')
          .eq('id', targetId)
          .single()
        if (prof) {
          setProfile(prof)
          const adminRoles = ['super_admin', 'agency', 'admin']
          const isUserAdmin = adminRoles.includes(prof.role || '')
          setIsAdmin(isUserAdmin)

          // If they are an admin, fetch the WhatsApp Business Account billing/TOS status
          if (isUserAdmin) {
            setLoadingBilling(true)
            try {
              const res = await fetch(`/api/whatsapp/status${impersonateId ? `?impersonate=${impersonateId}` : ''}`)
              if (res.ok) {
                const billData = await res.json()
                setBillingStatus(billData)
              }
            } catch (billingErr) {
              console.error("Failed to fetch WABA billing status:", billingErr)
            } finally {
              setLoadingBilling(false)
            }
          }
        }
      }
    } catch (err) {
      console.error("Failed to load profile/billing:", err)
    }
  }

  // Fetch chats, templates, properties and profile in parallel on mount
  useEffect(() => {
    Promise.all([
      fetchChats(),
      fetchTemplates(),
      fetchProperties(),
      fetchProfileAndBilling()
    ]).catch(err => console.error('[WhatsApp Page Initial Load Error]:', err))

    // Handle direct lead/chat navigation from CRM (?leadId=... or ?phone=... or ?chatId=...)
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search)
      const targetChatId = params.get('chatId')
      const targetLeadId = params.get('leadId')
      const targetPhone = params.get('phone')

      if (targetChatId) {
        setSelectedChatId(targetChatId)
      } else if (targetLeadId || targetPhone) {
        const extraParams: Record<string, string> = {}
        if (targetLeadId) extraParams.leadId = targetLeadId
        if (targetPhone) extraParams.phone = targetPhone

        fetch(buildApiUrl('/api/whatsapp/chat', extraParams))
          .then(res => res.json())
          .then(data => {
            if (data.success && data.chat) {
              setChats(prev => {
                if (prev.some(c => c.id === data.chat.id)) return prev
                return [data.chat, ...prev]
              })
              setSelectedChatId(data.chat.id)
            }
          })
          .catch(e => console.warn('[WhatsApp URL Param Load Error]:', e))
      }
    }
  }, [])

  // Fetch messages (and load cache first) when a chat is selected
  useEffect(() => {
    if (selectedChatId) {
      if (typeof window !== 'undefined') {
        const cached = localStorage.getItem(`wa_cached_msgs_${selectedChatId}`)
        if (cached) {
          setMessages(JSON.parse(cached))
        }
      }
      fetchMessages(selectedChatId)
      // Fetch lead info if chat has a lead_id
      const chat = chats.find(c => c.id === selectedChatId)
      if (chat?.lead_id) {
        fetchLeadInfo(chat.lead_id)
      } else if (chat) {
        setLeadInfo({
          id: '',
          name: chat.recipient_name || '',
          phone: chat.recipient_phone || '',
          email: '',
          pipeline_stage: 'New',
          remarks: '',
          custom_fields: {},
          source: 'WhatsApp',
          created_at: new Date().toISOString()
        })
        setLeadEditForm({
          name: chat.recipient_name || '',
          email: '',
          pipeline_stage: 'New',
          remarks: ''
        })
      } else {
        setLeadInfo(null)
      }
    } else {
      setMessages([])
      setLeadInfo(null)
      setShowLeadPanel(false)
    }
  }, [selectedChatId])

  // Cache messages updates
  useEffect(() => {
    if (selectedChatId && messages.length > 0) {
      try {
        localStorage.setItem(`wa_cached_msgs_${selectedChatId}`, JSON.stringify(messages))
      } catch (e) {
        console.error(`[WhatsApp Cache] Error caching messages for ${selectedChatId}:`, e)
      }
    }
  }, [selectedChatId, messages])

  // Realtime Chats & Messages Subscriptions
  const selectedChatIdRef = useRef<string | null>(null)
  
  useEffect(() => {
    selectedChatIdRef.current = selectedChatId
  }, [selectedChatId])

  useEffect(() => {
    // 1. Global subscription to whatsapp_chats
    const chatsChannel = supabase
      .channel('whatsapp-chats-global-realtime')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'whatsapp_chats'
        },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const newChat = payload.new as Chat
            setChats(prev => {
              if (prev.some(c => c.id === newChat.id)) return prev
              return [newChat, ...prev].sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
            })
          } else if (payload.eventType === 'UPDATE') {
            const updatedChat = payload.new as Chat
            setChats(prev => {
              const idx = prev.findIndex(c => c.id === updatedChat.id)
              if (idx === -1) {
                return [updatedChat, ...prev].sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
              }
              const nextChats = [...prev]
              nextChats[idx] = { ...nextChats[idx], ...updatedChat }
              return nextChats.sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
            })
          } else if (payload.eventType === 'DELETE') {
            const deletedChat = payload.old as Chat
            setChats(prev => prev.filter(c => c.id !== deletedChat.id))
          }
        }
      )
      .subscribe()

    // 2. Global subscription to whatsapp_messages to stream active chat messages in real time
    const messagesChannel = supabase
      .channel('whatsapp-messages-global-realtime')
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'whatsapp_messages'
        },
        (payload) => {
          const newMsg = payload.new as Message
          if (selectedChatIdRef.current && newMsg.chat_id === selectedChatIdRef.current) {
            setMessages(prev => {
              if (prev.some(m => m.id === newMsg.id)) return prev
              return [...prev, newMsg]
            })
          }
        }
      )
      .subscribe()

    return () => {
      supabase.removeChannel(chatsChannel)
      supabase.removeChannel(messagesChannel)
    }
  }, [])

  // Scroll messages list to bottom
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  const fetchChats = async () => {
    setLoadingChats(true)
    try {
      const res = await fetch(buildApiUrl('/api/whatsapp/chat'))
      const data = await res.json()
      if (data.success) {
        setChats(data.chats || [])
      }
    } catch (e) {
      console.error(e)
    }
    setLoadingChats(false)
  }

  const fetchTemplates = async () => {
    setLoadingTemplates(true)
    try {
      const res = await fetch(buildApiUrl('/api/whatsapp/templates'))
      const data = await res.json()
      if (data.success) {
        setTemplates(data.templates || [])
      }
    } catch (e) {
      console.error('Failed to fetch Meta templates:', e)
    } finally {
      setLoadingTemplates(false)
    }
  }

  const fetchProperties = async () => {
    setLoadingProperties(true)
    try {
      const res = await fetch(buildApiUrl('/api/whatsapp/send-products'))
      const data = await res.json()
      if (data.success && data.properties && data.properties.length > 0) {
        setProperties(data.properties)
        setSelectedPropertyId(data.properties[0].id)
      } else {
        // Fallback to inventory API
        const invRes = await fetch(buildApiUrl('/api/inventory'))
        const invData = await invRes.json()
        if (invData && invData.properties && Array.isArray(invData.properties) && invData.properties.length > 0) {
          setProperties(invData.properties)
          setSelectedPropertyId(invData.properties[0].id)
        }
      }
    } catch (e) {
      console.error('Failed to fetch properties:', e)
    } finally {
      setLoadingProperties(false)
    }
  }

  const fetchMessages = async (chatId: string) => {
    setLoadingMessages(true)
    try {
      const res = await fetch(buildApiUrl('/api/whatsapp/chat', { chatId }))
      const data = await res.json()
      if (data.success) {
        setMessages(data.messages || [])
        // Mark as read in list
        setChats(prev => prev.map(c => c.id === chatId ? { ...c, unread_count: 0 } : c))
      }
    } catch (e) {
      console.error(e)
    }
    setLoadingMessages(false)
  }

  const fetchLeadInfo = async (leadId: string) => {
    try {
      const { data, error } = await supabase
        .from('leads')
        .select('id, name, phone, email, pipeline_stage, notes, custom_fields, source, created_at')
        .eq('id', leadId)
        .single()
      if (data && !error) {
        setLeadInfo({
          ...data,
          remarks: (data as any).notes || ''
        } as unknown as LeadInfo)
        setLeadEditForm({
          name: data.name || '',
          email: data.email || '',
          pipeline_stage: data.pipeline_stage || 'New',
          remarks: (data as any).notes || ''
        })
      }
    } catch (e) {
      console.error('Failed to fetch lead info:', e)
    }
  }

  const saveLeadInfo = async () => {
    if (!leadInfo) return
    setSavingLead(true)
    try {
      if (leadInfo.id) {
        const { error } = await supabase
          .from('leads')
          .update({
            name: leadEditForm.name,
            email: leadEditForm.email,
            pipeline_stage: leadEditForm.pipeline_stage,
            notes: leadEditForm.remarks
          })
          .eq('id', leadInfo.id)
        if (error) throw error
        setLeadInfo({ ...leadInfo, ...leadEditForm })
        setEditingLead(false)
        toast.success('Lead info updated!')
        // Also update the chat name if it changed
        if (leadEditForm.name !== leadInfo.name && selectedChatId) {
          await supabase
            .from('whatsapp_chats')
            .update({ recipient_name: leadEditForm.name })
            .eq('id', selectedChatId)
          setChats(prev => prev.map(c => c.id === selectedChatId ? { ...c, recipient_name: leadEditForm.name } : c))
        }
      } else {
        const finalLeadName = leadEditForm.name.trim() || leadInfo.phone || 'WhatsApp Lead';

        // 1. Create lead in CRM
        const { data: newLead, error: insertError } = await supabase
          .from('leads')
          .insert({
            user_id: profile?.id,
            name: finalLeadName,
            email: leadEditForm.email.trim(),
            phone: leadInfo.phone,
            pipeline_stage: leadEditForm.pipeline_stage || 'New',
            notes: leadEditForm.remarks,
            source: 'WhatsApp'
          })
          .select()
          .single()

        if (insertError) throw insertError

        // 2. Associate the new lead's ID with the whatsapp_chat record
        if (selectedChatId) {
          const { error: chatUpdateErr } = await supabase
            .from('whatsapp_chats')
            .update({ 
              lead_id: newLead.id,
              recipient_name: finalLeadName 
            })
            .eq('id', selectedChatId)

          if (chatUpdateErr) throw chatUpdateErr

          setChats(prev => prev.map(c => c.id === selectedChatId ? { ...c, lead_id: newLead.id, recipient_name: finalLeadName } : c))
        }

        // 3. Back-populate whatsapp chat messages to lead_history for this new lead
        if (selectedChatId) {
          try {
            const { data: messages } = await supabase
              .from('whatsapp_messages')
              .select('*')
              .eq('chat_id', selectedChatId)
              .order('created_at', { ascending: true })

            if (messages && messages.length > 0) {
              const historyItems: any[] = []
              let i = 0
              while (i < messages.length) {
                const current = messages[i]
                if (current.direction === 'inbound') {
                  const user_msg = current.message_text
                  let bot_reply = ''
                  const nextMsg = messages[i + 1]
                  if (nextMsg && nextMsg.direction === 'outbound') {
                    bot_reply = nextMsg.message_text
                    i += 2
                  } else {
                    i += 1
                  }
                  
                  historyItems.push({
                    lead_id: newLead.id,
                    action_type: 'WHATSAPP_CHAT',
                    description: `💬 WA_JSON:${JSON.stringify({ user_msg, bot_reply, booking_time: null })}`,
                    created_at: current.created_at
                  })
                } else {
                  historyItems.push({
                    lead_id: newLead.id,
                    action_type: 'WHATSAPP_CHAT',
                    description: `💬 WA_JSON:${JSON.stringify({ user_msg: '', bot_reply: current.message_text, booking_time: null })}`,
                    created_at: current.created_at
                  })
                  i += 1
                }
              }

              if (historyItems.length > 0) {
                await supabase.from('lead_history').insert(historyItems)
              }
            }
          } catch (historyErr) {
            console.error("Failed to backpopulate lead history:", historyErr)
          }
        }

        setLeadInfo({
          ...newLead,
          remarks: newLead.notes || ''
        } as any)
        setEditingLead(false)
        toast.success('Lead created and linked to chat!')
      }
    } catch (e: any) {
      toast.error('Failed to save lead: ' + (e.message || ''))
    }
    setSavingLead(false)
  }

  const toggleAiStatus = async (chatToToggle: Chat, enable: boolean) => {
    try {
      const currentAnswers = chatToToggle.flow_answers || {}
      const updatedAnswers = {
        ...currentAnswers,
        ai_disabled: !enable,
        ai_paused_until: enable ? null : new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
      }
      
      setChats(prev => prev.map(c => c.id === chatToToggle.id ? { ...c, flow_answers: updatedAnswers } : c))
      
      const { error } = await supabase
        .from('whatsapp_chats')
        .update({ flow_answers: updatedAnswers, updated_at: new Date().toISOString() })
        .eq('id', chatToToggle.id)
        
      if (error) throw error
      toast.success(enable ? '🤖 AI Bot resumed for this chat!' : '⏸️ AI Bot paused for 2 hours for human agent chat.')
    } catch (e: any) {
      toast.error('Failed to update AI Bot status: ' + e.message)
    }
  }

  const handleSendMessage = async () => {
    if (!selectedChatId || !newMessageText.trim() || sendingMessage) return
    setSendingMessage(true)
    try {
      const res = await fetch(buildApiUrl('/api/whatsapp/chat'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: selectedChatId, messageText: newMessageText })
      })
      const data = await res.json()
      if (data.success && data.message) {
        setMessages(prev => {
          if (prev.some(m => m.id === data.message.id)) return prev
          return [...prev, data.message]
        })
        setChats(prev => prev.map(c => {
          if (c.id === selectedChatId) {
            const currentAns = c.flow_answers || {};
            const updatedAns = { ...currentAns, ai_disabled: true, ai_paused_until: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() };
            return { ...c, last_message_text: newMessageText, flow_answers: updatedAns, updated_at: new Date().toISOString() };
          }
          return c;
        }))
        setNewMessageText('')
      } else {
        alert("Failed to send message: " + data.error)
      }
    } catch (e) {
      console.error(e)
      alert("Error sending message.")
    }
    setSendingMessage(false)
  }

  const handleSendTemplate = async () => {
    if (!selectedChatId || sendingMessage) return

    if (isAdmin && billingStatus) {
      if (billingStatus.tos_accepted === false) {
        alert(`Cannot send template: You must accept the WhatsApp Payments Terms of Service first.\n\nUse the link in the billing bar at the top or click here: ${billingStatus.pending_tos_url || 'https://fb.me/2bcZ0cOTE9VAxqQ'}`)
        return
      }
      if (billingStatus.has_payment_method === false) {
        alert("Cannot send template: Your WhatsApp Business Account is missing a valid payment method. Please connect a payment method first in your Meta Business Suite.")
        return
      }
    }

    setSendingMessage(true)

    const templateName = selectedTemplate === 'custom' ? customTemplateName.trim() : selectedTemplate
    const matchedTpl = templates.find(t => t.name === templateName)
    const language = selectedTemplate === 'custom' ? customTemplateLang.trim() : (matchedTpl?.language || 'en_US')

    if (!templateName) {
      alert("Please enter a valid template name.")
      setSendingMessage(false)
      return
    }

    const currentChat = chats.find(c => c.id === selectedChatId)
    const recipientName = currentChat?.recipient_name && currentChat.recipient_name.trim() !== 'Customer' ? currentChat.recipient_name.trim() : (leadInfo?.name || 'there')
    const bizName = profile?.business_name || 'our team'

    const varArray = detectedTemplateVars.map(vNum => {
      const val = templateVarValues[vNum.toString()]
      if (val !== undefined && val !== null && val.trim() !== '') return val.trim()
      if (vNum === 1) return recipientName
      if (vNum === 2) return bizName
      if (vNum === 3) return 'your inquiry'
      return 'details'
    })

    try {
      const res = await fetch(buildApiUrl('/api/whatsapp/chat'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: selectedChatId,
          templateName,
          language,
          headerMediaUrl: selectedHeaderMediaUrl,
          variableValues: varArray
        })
      })
      const data = await res.json()
      if (data.success && data.message) {
        setMessages(prev => {
          if (prev.some(m => m.id === data.message.id)) return prev
          return [...prev, data.message]
        })
        setChats(prev => prev.map(c => c.id === selectedChatId ? { ...c, last_message_text: `Sent Template: ${templateName}`, updated_at: new Date().toISOString() } : c))
        setCustomTemplateName('')
        setShowTemplateInput(false)
        setShowTemplateModal(false)
      } else {
        alert("Failed to send template: " + data.error)
      }
    } catch (e) {
      console.error(e)
      alert("Error sending template message.")
    }
    setSendingMessage(false)
  }

  const handleSendProducts = async () => {
    if (!selectedChatId || !selectedPropertyId || sendingProducts) return
    setSendingProducts(true)
    try {
      const res = await fetch(buildApiUrl('/api/whatsapp/send-products'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: selectedChatId, propertyId: selectedPropertyId })
      })
      const data = await res.json()
      if (data.success) {
        toast.success(`📦 Sent product successfully!`)
        // Refresh messages to show the new product messages
        fetchMessages(selectedChatId)
        setShowProductDropdown(false)
      } else {
        toast.error('Failed to send product: ' + (data.error || 'Unknown error'))
      }
    } catch (e) {
      console.error(e)
      toast.error('Error sending product.')
    }
    setSendingProducts(false)
  }

  const selectedChat = chats.find(c => c.id === selectedChatId)
  
  const lastInboundMessage = [...messages].reverse().find(m => m.direction === 'inbound')
  const isWindowActive = (() => {
    if (!lastInboundMessage) return false
    const lastInboundTime = new Date(lastInboundMessage.created_at).getTime()
    const now = Date.now()
    const elapsedMs = now - lastInboundTime
    const hours = elapsedMs / (1000 * 60 * 60)
    return hours < 24
  })()

  return (
    <div className="p-5 mx-auto min-h-screen pb-36 max-w-5xl mb-16">
      
      {/* Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">WhatsApp Portal</h1>
          <p className="text-slate-500 text-xs mt-1">Live customer and bot conversations</p>
          <div className="flex items-center gap-2 mt-2">
            <button
              type="button"
              onClick={() => setShowGrowthTools((v) => !v)}
              className={`inline-flex items-center gap-1.5 text-[11px] font-black uppercase tracking-wider px-2.5 py-1 rounded-lg border transition-colors ${
                showGrowthTools
                  ? 'bg-indigo-600 text-white border-indigo-600'
                  : 'bg-white text-slate-600 border-slate-200 hover:border-indigo-300 hover:text-indigo-700'
              }`}
            >
              <FileText size={12} />
              Templates &amp; broadcasts
            </button>
          </div>
        </div>

        {/* Billing Info (Admins Only) */}
        {isAdmin && (
          <div className="flex flex-wrap items-center gap-3 bg-white p-2 px-3 border border-slate-200/80 rounded-2xl shadow-sm text-xs">
            {loadingBilling ? (
              <div className="text-slate-400 font-semibold flex items-center gap-1.5 py-0.5">
                <Loader2 size={12} className="animate-spin text-indigo-600" />
                <span>Checking WABA status...</span>
              </div>
            ) : billingStatus && billingStatus.success !== false ? (
              <>
                {/* WABA Name & Currency */}
                <div className="flex items-center gap-1.5 pr-3 border-r border-slate-100">
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">WABA:</span>
                  <span className="font-extrabold text-slate-800">
                    {billingStatus.waba_name || 'Connected'} ({billingStatus.currency || 'INR'})
                  </span>
                </div>

                {/* TOS Status */}
                <div className="flex items-center gap-1.5 pr-3 border-r border-slate-100">
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">TOS Status:</span>
                  {billingStatus.tos_accepted ? (
                    <span className="text-[10px] font-black bg-emerald-50 text-emerald-600 border border-emerald-150 px-2 py-0.5 rounded-full uppercase tracking-wider">Accepted</span>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] font-black bg-amber-50 text-amber-600 border border-amber-150 px-2 py-0.5 rounded-full uppercase tracking-wider animate-pulse">Pending TOS</span>
                      {billingStatus.pending_tos_url && (
                        <a 
                          href={billingStatus.pending_tos_url} 
                          target="_blank" 
                          rel="noopener noreferrer"
                          className="text-[10px] font-bold text-blue-600 hover:text-blue-800 underline hover:underline transition-colors shrink-0"
                        >
                          Accept Terms ↗
                        </a>
                      )}
                    </div>
                  )}
                </div>

                {/* WABA Payment Configuration */}
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Payment Method:</span>
                  {billingStatus.has_payment_method ? (
                    <span className="text-[10px] font-black bg-emerald-50 text-emerald-600 border border-emerald-150 px-2 py-0.5 rounded-full uppercase tracking-wider">Connected</span>
                  ) : (
                    <span className="text-[10px] font-black bg-rose-50 text-rose-600 border border-rose-150 px-2 py-0.5 rounded-full uppercase tracking-wider animate-pulse">Missing Method</span>
                  )}
                </div>

                {/* Force Refresh */}
                <button 
                  onClick={fetchProfileAndBilling}
                  title="Refresh WABA Status"
                  className="p-1 hover:bg-slate-50 rounded-lg text-slate-400 hover:text-slate-600 transition-colors ml-1"
                >
                  <RefreshCw size={12} />
                </button>
              </>
            ) : (
              <div className="text-slate-400 font-semibold py-0.5 flex flex-wrap items-center gap-2">
                <span>{billingStatus?.error || 'WABA Status Check Failed'}</span>
                {billingStatus?.pending_tos_url && (
                  <a 
                    href={billingStatus.pending_tos_url} 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="text-[11px] font-bold text-blue-600 hover:underline inline-flex items-center gap-0.5"
                  >
                    Accept Payments TOS ↗
                  </a>
                )}
                <button onClick={fetchProfileAndBilling} className="text-indigo-600 hover:underline font-bold ml-1">Retry</button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Template gallery and broadcast composer. Neither sends anything: a bulk message still has
          to be approved in the agent conversation, which is where the review gate lives. */}
      {showGrowthTools && (
        <div className="mb-6">
          <WhatsAppGrowthTools
            impersonateId={getImpersonateId()}
            agentHref={
              getImpersonateId()
                ? `/dashboard/agent?impersonate=${encodeURIComponent(getImpersonateId() as string)}`
                : '/dashboard/agent'
            }
            onClose={() => setShowGrowthTools(false)}
          />
        </div>
      )}

      <div className="bg-white border border-slate-200/80 rounded-[2rem] shadow-xl overflow-hidden h-[calc(100vh-230px)] min-h-[500px] max-h-[620px] flex mb-12">
          
          {/* Chats Sidebar */}
          <div className={`${selectedChatId ? 'hidden md:flex' : 'flex'} w-full md:w-1/3 border-r border-slate-100 flex-col bg-slate-50/50`}>
            <div className="p-3.5 border-b border-slate-100 bg-white flex flex-col gap-2.5">
              <div className="flex justify-between items-center">
                <span className="text-xs font-bold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                  <MessageCircle size={13} className="text-emerald-600" /> Active Chats
                  {chatSearchQuery && (
                    <span className="text-[10px] font-normal text-slate-400">({filteredChats.length})</span>
                  )}
                </span>
                <button 
                  onClick={fetchChats}
                  className="text-[10px] bg-slate-100 text-slate-600 px-2 py-1 rounded-lg font-bold hover:bg-slate-200 transition-colors flex items-center gap-1"
                >
                  <RefreshCw size={10} /> Refresh
                </button>
              </div>

              {/* Search Box for Leads or Numbers */}
              <div className="relative flex items-center">
                <Search size={13} className="absolute left-2.5 text-slate-400 pointer-events-none" />
                <input
                  type="text"
                  value={chatSearchQuery}
                  onChange={(e) => setChatSearchQuery(e.target.value)}
                  placeholder="Search leads or numbers..."
                  className="w-full pl-8 pr-7 py-1.5 bg-slate-50 hover:bg-slate-100/70 focus:bg-white border border-slate-200/90 rounded-xl text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-emerald-500/30 focus:border-emerald-500 transition-all"
                />
                {chatSearchQuery && (
                  <button
                    onClick={() => setChatSearchQuery('')}
                    className="absolute right-2 text-slate-400 hover:text-slate-600 p-0.5"
                    title="Clear search"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>
            
            <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
              {loadingChats ? (
                <div className="p-8 text-center text-xs text-slate-400 flex items-center justify-center gap-1.5"><Loader2 className="animate-spin text-blue-600" size={14} /> Loading Inbox...</div>
              ) : chats.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400 flex flex-col items-center gap-2 mt-10">
                  <Inbox size={24} className="text-slate-300" />
                  <span>No active conversations yet</span>
                </div>
              ) : filteredChats.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-400 flex flex-col items-center gap-2 mt-6">
                  <Search size={22} className="text-slate-300" />
                  <span className="font-semibold text-slate-500">No matching conversations</span>
                  <span className="text-[11px] text-slate-400">No leads or numbers found for "{chatSearchQuery}"</span>
                  <button 
                    onClick={() => setChatSearchQuery('')}
                    className="text-[11px] font-bold text-emerald-600 hover:underline mt-1"
                  >
                    Clear search filter
                  </button>
                </div>
              ) : (
                filteredChats.map((c) => {
                  const isSelected = c.id === selectedChatId
                  return (
                    <div 
                      key={c.id}
                      onClick={() => setSelectedChatId(c.id)}
                      className={`p-3.5 flex items-center gap-3 cursor-pointer transition-all hover:bg-slate-100/50 ${isSelected ? 'bg-white shadow-sm ring-1 ring-blue-500/10' : ''}`}
                    >
                      <div className="w-10 h-10 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center font-black text-sm uppercase flex-shrink-0 border border-blue-100">
                        {c.recipient_name ? c.recipient_name.slice(0,2) : <User size={16} />}
                      </div>
                      
                      <div className="flex-1 min-w-0">
                        <div className="flex justify-between items-baseline mb-0.5">
                          <span className="text-xs font-bold text-slate-800 truncate">{c.recipient_name || c.recipient_phone}</span>
                          <span className="text-[9px] text-slate-400 font-medium whitespace-nowrap ml-1">{formatChatDate(c.updated_at)}</span>
                        </div>
                        <p className="text-[11px] text-slate-400 truncate leading-relaxed">
                          {c.last_message_text || 'No messages yet'}
                        </p>
                      </div>

                      {c.unread_count > 0 && (
                        <span className="w-5 h-5 rounded-full bg-emerald-500 text-white font-black text-[9px] flex items-center justify-center shadow-sm">
                          {c.unread_count}
                        </span>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          </div>

          {/* Chat Pane */}
          <div className={`${selectedChatId ? 'flex' : 'hidden md:flex'} flex-grow flex-shrink flex-col bg-slate-50/20 h-full min-w-0`}>
            {selectedChat ? (
              <>
                {/* Chat Pane Header */}
                <div className="p-4 border-b border-slate-100 bg-white flex justify-between items-center shadow-sm">
                  <div className="flex items-center gap-3">
                    <button 
                      onClick={() => setSelectedChatId(null)}
                      className="md:hidden p-1.5 hover:bg-slate-100 rounded-lg text-slate-400"
                    >
                      <ArrowLeft size={16} />
                    </button>
                    <div>
                      <h3 className="text-xs font-black text-slate-800">{selectedChat.recipient_name || selectedChat.recipient_phone}</h3>
                      <p className="text-[9px] font-bold text-emerald-600 mt-0.5">● Connected to {selectedChat.recipient_phone}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {/* AI Bot Toggle Button */}
                    {(() => {
                      const flowAns = selectedChat.flow_answers || {};
                      const isPaused = (() => {
                        if (!flowAns.ai_disabled) return false;
                        if (flowAns.ai_paused_until) {
                          return Date.now() < new Date(flowAns.ai_paused_until).getTime();
                        }
                        return true;
                      })();

                      return isPaused ? (
                        <button
                          onClick={() => toggleAiStatus(selectedChat, true)}
                          className="flex items-center gap-1.5 text-[10px] font-black bg-amber-50 text-amber-700 hover:bg-amber-100 border border-amber-200 px-3 py-1.5 rounded-full transition-all shadow-xs cursor-pointer"
                          title="AI Bot is paused for human agent chat. Click to resume AI Bot."
                        >
                          <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
                          ⏸️ AI Bot: PAUSED (Click to Resume)
                        </button>
                      ) : (
                        <button
                          onClick={() => toggleAiStatus(selectedChat, false)}
                          className="flex items-center gap-1.5 text-[10px] font-black bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 px-3 py-1.5 rounded-full transition-all shadow-xs cursor-pointer"
                          title="AI Bot is active. Click to pause AI for human agent chat."
                        >
                          <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                          🤖 AI Bot: ACTIVE
                        </button>
                      );
                    })()}

                    {leadInfo && (
                      <button
                        onClick={() => setShowLeadPanel(!showLeadPanel)}
                        className="flex items-center gap-1.5 text-[10px] font-bold bg-blue-50 text-blue-700 px-3 py-1.5 rounded-full hover:bg-blue-100 transition-colors border border-blue-100 cursor-pointer"
                      >
                        <User size={12} /> Lead Info
                        {showLeadPanel ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
                      </button>
                    )}
                  </div>
                </div>

                {/* Collapsible Lead Info Panel */}
                {showLeadPanel && leadInfo && (
                  <div className="bg-blue-50/40 border-b border-blue-100 p-4 animate-in slide-in-from-top-2 duration-200">
                    <div className="flex justify-between items-center mb-3">
                      <span className="text-[10px] font-black text-slate-800 uppercase tracking-widest">CRM Lead Details</span>
                      <div className="flex gap-2">
                        {editingLead ? (
                          <>
                            <button onClick={() => setEditingLead(false)} className="text-[10px] font-bold text-slate-500 hover:text-slate-700"><X size={12} /></button>
                            <button onClick={saveLeadInfo} disabled={savingLead} className="flex items-center gap-1 text-[10px] font-bold text-emerald-600 hover:text-emerald-700">
                              {savingLead ? <Loader2 size={10} className="animate-spin" /> : <Save size={10} />} Save
                            </button>
                          </>
                        ) : (
                          <button onClick={() => setEditingLead(true)} className="flex items-center gap-1 text-[10px] font-bold text-blue-600 hover:text-blue-700">
                            <Pencil size={10} /> Edit
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {editingLead ? (
                        <>
                          <div className="space-y-1">
                            <label className="text-[8px] font-black text-slate-400 uppercase">Name</label>
                            <input type="text" value={leadEditForm.name} onChange={(e) => setLeadEditForm({...leadEditForm, name: e.target.value})} className="w-full bg-white border border-slate-200 py-1.5 px-2.5 rounded-lg text-[11px] font-bold outline-none focus:border-blue-400" />
                          </div>
                          <div className="space-y-1">
                            <label className="text-[8px] font-black text-slate-400 uppercase">Email</label>
                            <input type="email" value={leadEditForm.email} onChange={(e) => setLeadEditForm({...leadEditForm, email: e.target.value})} className="w-full bg-white border border-slate-200 py-1.5 px-2.5 rounded-lg text-[11px] font-bold outline-none focus:border-blue-400" />
                          </div>
                          <div className="space-y-1">
                            <label className="text-[8px] font-black text-slate-400 uppercase">Stage</label>
                            <select value={leadEditForm.pipeline_stage} onChange={(e) => setLeadEditForm({...leadEditForm, pipeline_stage: e.target.value})} className="w-full bg-white border border-slate-200 py-1.5 px-2.5 rounded-lg text-[11px] font-bold outline-none cursor-pointer">
                              {['New', 'Contacted', 'Qualified', 'Negotiation', 'Won', 'Lost'].map(s => <option key={s} value={s}>{s}</option>)}
                            </select>
                          </div>
                          <div className="space-y-1">
                            <label className="text-[8px] font-black text-slate-400 uppercase">Remarks</label>
                            <input type="text" value={leadEditForm.remarks} onChange={(e) => setLeadEditForm({...leadEditForm, remarks: e.target.value})} placeholder="Add a note..." className="w-full bg-white border border-slate-200 py-1.5 px-2.5 rounded-lg text-[11px] font-bold outline-none focus:border-blue-400" />
                          </div>
                        </>
                      ) : (
                        <>
                          {/* Meta Ad Origin & Inventory Mapping Section */}
                          {(() => {
                            const origin = leadInfo.custom_fields?.meta_ad_origin || selectedChat?.flow_answers?.meta_ad_origin;
                            const adName = origin?.ad_name || leadInfo.ad_name;
                            const campaign = origin?.campaign_name || leadInfo.campaign_id;
                            const adset = origin?.adset_name;
                            const headline = origin?.headline;
                            const imageUrl = origin?.image_url;
                            const videoUrl = origin?.video_url;
                            const bodyText = origin?.body;
                            const productName = origin?.product_name || null;

                            const getLiveAdUrl = () => {
                              if (!origin) return 'https://www.facebook.com/ads/library/';
                              const rawUrl = origin.source_url;
                              const adId = origin.ad_id || origin.source_id;
                              if (rawUrl && rawUrl !== 'https://facebook.com' && rawUrl !== 'https://facebook.com/' && !rawUrl.endsWith('facebook.com')) {
                                return rawUrl;
                              }
                              if (adId) {
                                return `https://www.facebook.com/ads/library/?id=${adId}`;
                              }
                              return 'https://www.facebook.com/ads/library/';
                            };

                            if (!origin && !adName && !campaign) return null;

                            return (
                              <div className="col-span-2 my-1 p-3.5 bg-gradient-to-r from-indigo-50/90 via-blue-50/80 to-slate-50 border border-indigo-150 rounded-2xl shadow-xs space-y-2.5">
                                <div className="flex justify-between items-center">
                                  <div className="flex items-center gap-1.5 text-[10px] font-black text-indigo-700 uppercase tracking-wider">
                                    <Target size={13} className="text-indigo-500" /> Meta Ad Origin & Inventory Mapping
                                  </div>
                                </div>

                                {(imageUrl || videoUrl || bodyText) && (
                                  <div className="flex items-start gap-2.5 bg-white p-2.5 rounded-xl border border-indigo-100/70 shadow-xs">
                                    {(imageUrl || videoUrl) && (
                                      <div 
                                        onClick={() => setActiveMediaModal({ origin })}
                                        className="relative group cursor-pointer shrink-0 rounded-lg overflow-hidden border border-slate-200 shadow-xs w-16 h-16 bg-slate-900 flex items-center justify-center"
                                        title="Click to enlarge creative"
                                      >
                                        {videoUrl ? (
                                          <>
                                            <video src={videoUrl} className="w-full h-full object-cover opacity-90" />
                                            <div className="absolute inset-0 bg-black/30 flex items-center justify-center group-hover:bg-black/50 transition-colors">
                                              <span className="p-1 bg-white/90 rounded-full text-indigo-700 shadow-md text-[10px] font-black">▶</span>
                                            </div>
                                          </>
                                        ) : (
                                          <>
                                            <img src={imageUrl} alt="Ad Creative Preview" className="w-full h-full object-cover group-hover:scale-105 transition-transform" />
                                            <div className="absolute inset-0 bg-black/0 group-hover:bg-black/40 flex items-center justify-center transition-colors">
                                              <span className="opacity-0 group-hover:opacity-100 text-white font-extrabold text-[8px] bg-indigo-600/90 px-1 py-0.5 rounded shadow-xs">🔍 Zoom</span>
                                            </div>
                                          </>
                                        )}
                                      </div>
                                    )}
                                    <div className="min-w-0 flex-1 text-[10px]">
                                      <div className="flex justify-between items-start">
                                        <span className="font-extrabold text-indigo-950 block truncate text-[11px] max-w-[170px]">{headline || adName}</span>
                                        {(imageUrl || videoUrl) && (
                                          <button 
                                            onClick={() => setActiveMediaModal({ origin })}
                                            className="text-[9px] font-extrabold text-indigo-600 hover:text-indigo-800 underline ml-1 shrink-0"
                                          >
                                            🔍 Enlarge
                                          </button>
                                        )}
                                      </div>
                                      {bodyText && <p className="text-slate-500 line-clamp-2 text-[9px] mt-0.5 leading-snug">{bodyText}</p>}
                                    </div>
                                  </div>
                                )}

                                <div className="grid grid-cols-2 gap-2 text-[10px]">
                                  {adName && <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Ad Name</span><span className="font-extrabold text-indigo-950 truncate block">{adName}</span></div>}
                                  {adset && <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Ad Set</span><span className="font-extrabold text-slate-800 truncate block">{adset}</span></div>}
                                  {campaign && <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Campaign</span><span className="font-extrabold text-slate-800 truncate block">{campaign}</span></div>}
                                  {headline && <div><span className="text-slate-400 font-bold block text-[8px] uppercase">Headline</span><span className="font-extrabold text-slate-800 truncate block">{headline}</span></div>}
                                </div>

                                {productName && (
                                  <div className="flex items-center gap-2 bg-emerald-50/90 border border-emerald-200/80 p-2 rounded-xl text-[10px]">
                                    <span className="p-1 bg-emerald-500 text-white rounded-md font-black shrink-0 text-[10px]">📦</span>
                                    <div className="min-w-0 flex-1">
                                      <span className="text-[8px] font-black text-emerald-700 uppercase block tracking-wider">Mapped Inventory Product</span>
                                      <span className="font-extrabold text-emerald-950 text-[11px] truncate block">{productName}</span>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })()}

                          <div><span className="text-[8px] font-black text-slate-400 uppercase block">Name</span><span className="text-[11px] font-bold text-slate-800">{leadInfo.name}</span></div>
                          <div><span className="text-[8px] font-black text-slate-400 uppercase block">Phone</span><span className="text-[11px] font-bold text-slate-800">{leadInfo.phone}</span></div>
                          <div><span className="text-[8px] font-black text-slate-400 uppercase block">Email</span><span className="text-[11px] font-bold text-slate-800">{leadInfo.email || '—'}</span></div>
                          <div><span className="text-[8px] font-black text-slate-400 uppercase block">Stage</span><span className={`text-[10px] font-black px-2 py-0.5 rounded-full ${leadInfo.pipeline_stage === 'Won' ? 'bg-emerald-100 text-emerald-700' : leadInfo.pipeline_stage === 'Lost' ? 'bg-red-100 text-red-700' : 'bg-blue-100 text-blue-700'}`}>{leadInfo.pipeline_stage}</span></div>
                          <div className="col-span-2"><span className="text-[8px] font-black text-slate-400 uppercase block">Source</span><span className="text-[11px] font-bold text-slate-800">{leadInfo.source}</span></div>

                          {/* Structured Remarks & Call Logs */}
                          {leadInfo.remarks && (
                            <div className="col-span-2 mt-2 pt-2 border-t border-blue-100">
                              <span className="text-[8px] font-black text-slate-400 uppercase block mb-1.5">Activity & Call Logs</span>
                              <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                                {leadInfo.remarks.split(/\[(?=[\w\s⚠️🎙️💬]+\]:)/g).filter(Boolean).map((logItem, idx) => {
                                  const trimmed = logItem.trim();
                                  if (!trimmed) return null;
                                  const fullItem = trimmed.startsWith('[') ? trimmed : `[${trimmed}`;
                                  return (
                                    <div key={idx} className="text-[10px] bg-white border border-slate-200/80 p-2 rounded-lg text-slate-700 leading-relaxed font-medium">
                                      {fullItem}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {leadInfo.custom_fields && Object.keys(leadInfo.custom_fields).filter(k => k !== 'meta_ad_origin').length > 0 && (
                            <div className="col-span-2 mt-1 pt-2 border-t border-blue-100">
                              <span className="text-[8px] font-black text-slate-400 uppercase block mb-1">Flow Answers</span>
                              <div className="flex flex-wrap gap-1.5">
                                {Object.entries(leadInfo.custom_fields).filter(([k]) => k !== 'meta_ad_origin').map(([k, v]) => (
                                  <span key={k} className="text-[9px] bg-white border border-slate-200 px-2 py-1 rounded-lg font-bold text-slate-700">
                                    <span className="text-slate-400">{k}:</span> {String(v)}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                )}

                {/* Messages View */}
                <div className="flex-1 overflow-y-auto p-4 space-y-2.5 bg-[#efeae2] bg-[radial-gradient(#cbd5e1_0.75px,transparent_0.75px)] [background-size:16px_16px] scrollbar-thin">
                  {loadingMessages ? (
                    <div className="text-center text-xs text-slate-500 font-semibold flex items-center justify-center gap-1.5 h-full bg-white/70 backdrop-blur-xs rounded-2xl p-4 shadow-xs max-w-xs mx-auto my-auto"><Loader2 className="animate-spin text-emerald-600" size={14} /> Loading conversation...</div>
                  ) : messages.length === 0 ? (
                    <div className="text-center text-xs text-slate-500 bg-white/80 backdrop-blur-xs border border-slate-200/60 font-semibold py-3 px-6 rounded-2xl max-w-sm mx-auto shadow-xs mt-10">No messages in this conversation yet.</div>
                  ) : (
                    messages
                      .filter((m, idx, arr) => arr.findIndex(x => x.id === m.id) === idx)
                      .map((m, mIdx, uniqueMessages) => {
                        const isOutbound = m.direction === 'outbound'
                        
                        const showDateHeader = (() => {
                          if (mIdx === 0) return true
                          const prevDate = new Date(uniqueMessages[mIdx - 1].created_at).toDateString()
                          const currentDate = new Date(m.created_at).toDateString()
                          return prevDate !== currentDate
                        })()

                      // Clean text and resolve template info & interactive buttons
                      let displayText = m.message_text || ''

                      // 1. Template Resolution
                      const templateInfo = resolveTemplateContent(displayText, leadInfo?.name || selectedChat?.recipient_phone, profile?.business_name)
                      if (templateInfo) {
                        displayText = templateInfo.bodyText
                      }

                      // 2. Interactive Button Extraction (Options, Multi-Buttons, CTA URLs)
                      interface ExtractedBtn {
                        label: string
                        url?: string
                      }
                      const extractedButtons: ExtractedBtn[] = []

                      // Extract [Button: Label -> URL]
                      const ctaUrlMatch = displayText.match(/\[Button:\s*([^\]]+?)\s*->\s*(https?:\/\/[^\]]+)\]/i)
                      if (ctaUrlMatch) {
                        extractedButtons.push({
                          label: ctaUrlMatch[1].trim(),
                          url: ctaUrlMatch[2].trim()
                        })
                        displayText = displayText.replace(/\[Button:\s*([^\]]+?)\s*->\s*(https?:\/\/[^\]]+)\]/gi, '').trim()
                      }

                      // Extract [Buttons: opt1 | opt2 | opt3]
                      const buttonsMultiMatch = displayText.match(/\[Buttons?:\s*([^\]]+)\]/i)
                      if (buttonsMultiMatch) {
                        const rawList = buttonsMultiMatch[1].split('|').map(s => s.trim()).filter(Boolean)
                        rawList.forEach(btn => {
                          if (btn.includes('->')) {
                            const [lbl, u] = btn.split('->').map(s => s.trim())
                            extractedButtons.push({ label: lbl, url: u })
                          } else {
                            extractedButtons.push({ label: btn })
                          }
                        })
                        displayText = displayText.replace(/\[Buttons?:\s*([^\]]+)\]/gi, '').trim()
                      }

                      // Extract [Options: opt1, opt2, opt3]
                      const optionsMatch = displayText.match(/\[Options?:\s*([^\]]+)\]/i)
                      if (optionsMatch) {
                        const rawList = optionsMatch[1].split(',').map(s => s.trim()).filter(Boolean)
                        rawList.forEach(opt => {
                          extractedButtons.push({ label: opt })
                        })
                        displayText = displayText.replace(/\[Options?:\s*([^\]]+)\]/gi, '').trim()
                      }

                      // Extract single [Interactive Button: ...] or [Quick Reply: ...] or [Button: ...]
                      const singleBtnMatch = displayText.match(/\[(?:Interactive Button|Quick Reply|Button):\s*([^\]]+)\]/i)
                      if (singleBtnMatch) {
                        extractedButtons.push({ label: singleBtnMatch[1].trim() })
                        displayText = displayText.replace(/\[(?:Interactive Button|Quick Reply|Button):\s*([^\]]+)\]/gi, '').trim()
                      }

                      // Clean debug/internal prefixes like [Weekly Follow-up #1] from display
                      displayText = displayText.replace(/^\[Weekly Follow-up\s*#?\d*\]\s*/i, '').trim()

                      let extractedButtonLabel: string | null = extractedButtons[0]?.label || null

                      if (displayText.startsWith('[Image Product Card]')) {
                        displayText = displayText.replace('[Image Product Card]', '').trim()
                      }

                      // 3. Resolve direct public URL vs proxy URL for media
                      const directMediaUrl = getResolvedMediaUrl(m.media_url)
                      const extractedImgFromText = !m.media_url ? extractImageFromText(m.message_text) : null
                      const templateFallbackImg = (templateInfo?.templateName === 'sakhsi' || m.message_text?.includes('sakhsi'))
                        ? 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/library/68b55a31-a16d-454d-a20f-11adabf590b0/1789877891600-5percent.jpg'
                        : (templateInfo?.templateName === 'marq' || m.message_text?.includes('marq') || m.message_text?.toLowerCase().includes('the marq'))
                        ? 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/user_assets/9bbf6e51-283e-48d1-bbb4-8dc546cc74b2/kie_gen_1789882406376_h3h4kp.png'
                        : null
                      const displayImageUrl = directMediaUrl || extractedImgFromText || templateFallbackImg
                      const isImage = (m.media_type === 'image' || m.media_type === 'sticker' || !m.media_type || !!templateFallbackImg) && !!displayImageUrl

                      return (
                        <div key={m.id} className="space-y-2.5">
                          {showDateHeader && (
                            <div className="flex justify-center my-3.5">
                              <span className="bg-white/90 backdrop-blur-md text-slate-600 text-[10px] font-black px-3.5 py-1 rounded-full shadow-xs border border-slate-200/80 uppercase tracking-wider">
                                {getMessageDateHeader(m.created_at)}
                              </span>
                            </div>
                          )}

                          <div 
                            className={`flex ${isOutbound ? 'justify-end' : 'justify-start'}`}
                          >
                            <div className={`
                              relative max-w-[85%] sm:max-w-[72%] p-2.5 rounded-xl text-[12.5px] leading-relaxed shadow-[0_1px_0.5px_rgba(11,20,26,0.13)]
                              ${isOutbound 
                                ? 'bg-[#d9fdd3] text-[#111b21] rounded-tr-none' 
                                : 'bg-white text-[#111b21] rounded-tl-none border border-slate-100/60'
                              }
                            `}>
                              {/* Template Badge Header */}
                              {templateInfo && (
                                <div className="mb-2 pb-1.5 border-b border-black/10 flex items-center justify-between gap-2">
                                  <span className="text-[9.5px] font-extrabold uppercase tracking-wider text-emerald-900 bg-emerald-150/80 border border-emerald-300/50 px-2 py-0.5 rounded-md flex items-center gap-1 shrink-0">
                                    📋 Template Message
                                  </span>
                                  <span className="text-[9px] font-mono text-slate-500 font-bold truncate">{templateInfo.templateName}</span>
                                </div>
                              )}

                              {/* Render Image Media if present or extracted */}
                              {displayImageUrl && isImage && (
                                <div className="mb-2 rounded-lg overflow-hidden border border-black/5 bg-black/5 max-w-full">
                                  <img 
                                    src={displayImageUrl}
                                    alt="Shared image" 
                                    className="max-w-full max-h-72 w-full object-cover cursor-pointer hover:opacity-95 transition-opacity"
                                    onClick={() => window.open(displayImageUrl, '_blank')}
                                    loading="lazy"
                                    onError={(e) => {
                                      const target = e.currentTarget;
                                      if (!target.dataset.triedProxy && m.media_url) {
                                        target.dataset.triedProxy = 'true';
                                        target.src = `/api/whatsapp/media-proxy?url=${encodeURIComponent(m.media_url)}`;
                                      }
                                    }}
                                  />
                                </div>
                              )}

                              {/* Render Video */}
                              {m.media_url && m.media_type === 'video' && (
                                <video 
                                  src={getResolvedMediaUrl(m.media_url)!}
                                  controls 
                                  className="rounded-lg mb-2 max-w-full max-h-60 bg-black"
                                  preload="metadata"
                                />
                              )}

                              {/* Render Audio */}
                              {m.media_url && m.media_type === 'audio' && (
                                <audio 
                                  src={getResolvedMediaUrl(m.media_url)!}
                                  controls 
                                  className="mb-2 max-w-full"
                                  preload="metadata"
                                />
                              )}

                              {/* Render Document */}
                              {m.media_url && m.media_type === 'document' && (
                                <a 
                                  href={getResolvedMediaUrl(m.media_url)!}
                                  target="_blank" 
                                  rel="noopener noreferrer"
                                  className="flex items-center gap-2 mb-2 p-2 rounded-lg text-xs font-semibold bg-emerald-700/10 text-emerald-900 border border-emerald-200/50 hover:bg-emerald-700/20 transition-colors"
                                >
                                  📄 View Document
                                </a>
                              )}

                              {/* Main Formatted Text Content */}
                              {displayText && !(['[image]', '[video]', '[audio]', '[sticker]', '[document]'].includes(displayText.toLowerCase())) && (
                                <div className="text-[12.5px] text-[#111b21] leading-relaxed break-words">
                                  {renderFormattedWhatsAppText(displayText)}
                                </div>
                              )}

                              {/* Render Template Quick Reply Buttons inside template card */}
                              {templateInfo && templateInfo.buttons && templateInfo.buttons.length > 0 && (
                                <div className="mt-2.5 pt-2 border-t border-black/10 space-y-1.5">
                                  {templateInfo.buttons.map((btnText, bIdx) => (
                                    <div 
                                      key={bIdx}
                                      className="w-full py-2 px-3 bg-white text-[#008069] border border-[#00a884]/30 rounded-lg text-xs font-bold shadow-xs flex items-center justify-center gap-2"
                                    >
                                      <span className="text-sm">🔘</span> {btnText}
                                    </div>
                                  ))}
                                </div>
                              )}

                              {(!displayText || ['[image]', '[video]', '[audio]', '[sticker]', '[document]'].includes(displayText.toLowerCase())) && !displayImageUrl && (
                                <p className="italic opacity-60 text-[11px]">{displayText || '[Media Message]'}</p>
                              )}

                              {/* Render WhatsApp Interactive Reply / Option / CTA Buttons */}
                              {extractedButtons && extractedButtons.length > 0 && (
                                <div className="mt-2.5 pt-2 border-t border-black/10 space-y-1.5">
                                  {extractedButtons.map((btn, bIdx) => (
                                    btn.url ? (
                                      <a 
                                        key={bIdx}
                                        href={btn.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="w-full py-2 px-3 bg-white hover:bg-slate-50 text-[#008069] active:bg-slate-100 border border-[#00a884]/30 rounded-lg text-xs font-bold shadow-xs flex items-center justify-center gap-2 transition-all cursor-pointer hover:shadow-sm no-underline"
                                      >
                                        <span className="text-sm">🔗</span> <span>{btn.label}</span>
                                      </a>
                                    ) : (
                                      <button 
                                        key={bIdx}
                                        type="button"
                                        onClick={() => toast.info(`Interactive Option: "${btn.label}"`)}
                                        className="w-full py-2 px-3 bg-white hover:bg-slate-50 text-[#008069] active:bg-slate-100 border border-[#00a884]/30 rounded-lg text-xs font-bold shadow-xs flex items-center justify-center gap-2 transition-all cursor-pointer hover:shadow-sm"
                                      >
                                        <span className="text-sm">🔘</span> <span>{btn.label}</span>
                                      </button>
                                    )
                                  ))}
                                </div>
                              )}

                              {/* Timestamp & WhatsApp Double Ticks Bar */}
                              <div className="flex items-center justify-end gap-1 mt-1 text-[10px] text-slate-500 font-medium select-none">
                                <span title={new Date(m.created_at).toLocaleString()}>
                                  {formatChatDate(m.created_at)}
                                </span>
                                {isOutbound && (
                                  <CheckCheck size={15} className="text-[#53bdeb] font-black shrink-0 stroke-[2.5]" />
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      )
                    })
                  )}
                  <div ref={messagesEndRef} />
                </div>

                {/* Message Entry Input */}
                <div className="p-3 border-t border-slate-100 bg-white flex flex-col gap-3">
                  {isWindowActive ? (
                    <>
                      <div className="flex gap-2 items-center w-full">
                        <input 
                          type="text"
                          value={newMessageText}
                          onChange={(e) => setNewMessageText(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') handleSendMessage() }}
                          placeholder="Type a WhatsApp message..."
                          className="flex-1 bg-slate-50 border border-slate-200/80 px-4 py-2.5 rounded-full text-xs font-medium outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-500 transition-all text-slate-800"
                        />
                        <button
                          onClick={() => { setShowProductDropdown(!showProductDropdown); }}
                          disabled={sendingProducts}
                          className={`p-2.5 rounded-full transition-colors shadow-sm shrink-0 ${showProductDropdown ? 'bg-violet-500 text-white' : 'bg-violet-100 text-violet-600 hover:bg-violet-200'} disabled:opacity-50`}
                          title="Select & Send Product Details"
                        >
                          {sendingProducts ? <Loader2 className="animate-spin" size={16} /> : <Package size={16} />}
                        </button>
                        <button
                          onClick={() => setShowTemplateModal(true)}
                          className="p-2.5 rounded-full transition-colors shadow-sm shrink-0 bg-slate-100 text-slate-600 hover:bg-blue-150 hover:text-blue-600 cursor-pointer"
                          title="Send Template Message"
                        >
                          <FileText size={16} />
                        </button>
                        <button
                          onClick={handleSendMessage}
                          disabled={!newMessageText.trim() || sendingMessage}
                          className="p-2.5 rounded-full bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50 disabled:hover:bg-emerald-500 transition-colors shadow-sm shrink-0"
                        >
                          {sendingMessage ? <Loader2 className="animate-spin" size={16} /> : <Send size={16} />}
                        </button>
                      </div>
                      {/* PRODUCT INVENTORY PICKER DRAWER */}
                      {showProductDropdown && (
                        <div className="bg-violet-50/70 border border-violet-200/80 p-3.5 rounded-2xl space-y-3 animate-in fade-in slide-in-from-bottom-2 duration-200">
                          <div className="flex justify-between items-center">
                            <span className="text-xs font-black text-violet-900 uppercase tracking-wider flex items-center gap-1.5">
                              <Package size={14} className="text-violet-600" />
                              Select Product / Property from Inventory ({properties.length} Available)
                            </span>
                            <button
                              type="button"
                              onClick={() => setShowProductDropdown(false)}
                              className="text-slate-400 hover:text-slate-600 p-1"
                            >
                              <X size={14} />
                            </button>
                          </div>

                          <div className="flex flex-col sm:flex-row gap-2">
                            <div className="flex-1">
                              <select 
                                value={selectedPropertyId}
                                onChange={(e) => setSelectedPropertyId(e.target.value)}
                                className="w-full bg-white border border-violet-200/80 p-3 rounded-xl text-xs font-bold outline-none focus:ring-2 focus:ring-violet-500/20 text-slate-800 cursor-pointer shadow-2xs"
                              >
                                {properties.length === 0 ? (
                                  <option value="">No products found in inventory</option>
                                ) : (
                                  properties.map(p => {
                                    const tags = getPropertyTags(p)
                                    const tagStr = tags.length > 0 ? ` • [${tags.join(', ')}]` : ''
                                    return (
                                      <option key={p.id} value={p.id}>
                                        {p.title || 'Product'}{p.price ? ` (${p.price})` : ''}{tagStr}
                                      </option>
                                    )
                                  })
                                )}
                              </select>
                            </div>

                            <button
                              onClick={handleSendProducts}
                              disabled={sendingProducts || !selectedPropertyId}
                              className="py-3 px-5 rounded-xl bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-xs font-black transition-all shadow-md flex items-center justify-center gap-1.5 cursor-pointer shrink-0 active:scale-95"
                            >
                              {sendingProducts ? <Loader2 className="animate-spin" size={15} /> : <Package size={14} />}
                              <span>Send Product Details</span>
                            </button>
                          </div>

                          {/* Selected Property Preview Card with Full Non-Truncated Tags */}
                          {selectedPropertyId && (() => {
                            const p = properties.find(x => x.id === selectedPropertyId)
                            if (!p) return null
                            const tags = getPropertyTags(p)
                            return (
                              <div className="bg-white p-3 rounded-xl border border-violet-100 shadow-2xs space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                  <div className="font-extrabold text-xs text-slate-900 flex items-center gap-2">
                                    <span>{p.title}</span>
                                    {p.price && (
                                      <span className="text-[10px] font-extrabold text-violet-700 bg-violet-100 px-2 py-0.5 rounded-full">
                                        {p.price}
                                      </span>
                                    )}
                                  </div>
                                  {p.address && <span className="text-[10px] font-semibold text-slate-400 truncate max-w-[200px]">{p.address}</span>}
                                </div>

                                {tags.length > 0 ? (
                                  <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-slate-100">
                                    <span className="text-[9px] font-black uppercase text-violet-600 flex items-center gap-1">
                                      <Tag size={11} /> Internal Tags:
                                    </span>
                                    {tags.map((t, idx) => (
                                      <span key={idx} className="bg-violet-50 text-violet-800 text-[10px] font-extrabold px-2.5 py-0.5 rounded-md border border-violet-200/80 shadow-2xs whitespace-normal">
                                        {t}
                                      </span>
                                    ))}
                                  </div>
                                ) : (
                                  <div className="text-[10px] text-slate-400 font-medium">No internal tags attached to this property</div>
                                )}
                              </div>
                            )
                          })()}
                        </div>
                      )}

                      {/* TEMPLATE CUSTOMIZATION DRAWER */}
                      {showTemplateInput && (
                        <div className="bg-blue-50/70 border border-blue-200/80 p-3.5 rounded-2xl space-y-3 animate-in fade-in slide-in-from-bottom-2 duration-200">
                          <div className="flex justify-between items-center">
                            <span className="text-xs font-black text-blue-900 uppercase tracking-wider flex items-center gap-1.5">
                              <FileText size={14} className="text-blue-600" />
                              Send WhatsApp Template Message
                            </span>
                            <button
                              type="button"
                              onClick={() => setShowTemplateInput(false)}
                              className="text-slate-400 hover:text-slate-600 p-1"
                            >
                              <X size={14} />
                            </button>
                          </div>

                          <div className="flex flex-col sm:flex-row gap-2">
                            <div className="flex-1">
                              <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1 block">Select Template</label>
                              <select 
                                value={selectedTemplate}
                                onChange={(e) => {
                                  const name = e.target.value;
                                  setSelectedTemplate(name);
                                  const t = templates.find(x => x.name === name);
                                  const headerComp = t?.components?.find((c: any) => c.type === 'HEADER' || c.type === 'header');
                                  const fmt = headerComp?.format || headerComp?.type;
                                  if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(fmt)) {
                                    setSelectedHeaderFormat(fmt as any);
                                  } else {
                                    setSelectedHeaderFormat(null);
                                  }
                                  setSelectedHeaderMediaUrl('');
                                }}
                                className="w-full bg-white border border-slate-200/80 p-2.5 rounded-xl text-xs font-semibold outline-none focus:ring-2 focus:ring-blue-500/20 text-slate-800 cursor-pointer shadow-2xs"
                              >
                                <option value="hello_world">Welcome (hello_world)</option>
                                {templates.filter(t => t.status === 'APPROVED').map(t => (
                                  <option key={t.name} value={t.name}>{t.name} ({t.category})</option>
                                ))}
                                <option value="custom">Custom Template...</option>
                              </select>
                            </div>

                            {selectedTemplate === 'custom' && (
                              <>
                                <div className="flex-1">
                                  <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1 block">Template Name</label>
                                  <input 
                                    type="text"
                                    value={customTemplateName}
                                    onChange={(e) => setCustomTemplateName(e.target.value)}
                                    placeholder="e.g. follow_up_offer"
                                    className="w-full bg-white border border-slate-200/80 p-2.5 rounded-xl text-xs font-medium outline-none focus:ring-2 focus:ring-blue-500/20 text-slate-800"
                                  />
                                </div>
                                <div className="w-24">
                                  <label className="text-[9px] font-bold text-slate-400 uppercase tracking-wider mb-1 block">Language</label>
                                  <input 
                                    type="text"
                                    value={customTemplateLang}
                                    onChange={(e) => setCustomTemplateLang(e.target.value)}
                                    placeholder="en_US"
                                    className="w-full bg-white border border-slate-200/80 p-2.5 rounded-xl text-xs font-medium outline-none focus:ring-2 focus:ring-blue-500/20 text-slate-800"
                                  />
                                </div>
                              </>
                            )}
                          </div>

                          {selectedHeaderFormat && (
                            <WhatsAppTemplateMediaPicker
                              headerType={selectedHeaderFormat}
                              mediaUrl={selectedHeaderMediaUrl}
                              onMediaSelect={(url: string) => setSelectedHeaderMediaUrl(url)}
                              userId={profile?.id}
                            />
                          )}

                          {/* Template Variables Customizer */}
                          {detectedTemplateVars.length > 0 && (
                            <div className="bg-white p-3.5 rounded-xl border border-blue-200/80 space-y-3">
                              <div className="flex justify-between items-center">
                                <span className="text-xs font-black text-blue-900 uppercase tracking-wider flex items-center gap-1.5">
                                  <SlidersHorizontal size={13} className="text-blue-600" />
                                  Customize Variables ({detectedTemplateVars.length} Detected)
                                </span>
                                <span className="text-[9px] font-bold text-blue-600">Manual Field Values</span>
                              </div>

                              <div className="space-y-2.5">
                                {detectedTemplateVars.map((vNum: number) => {
                                  const vKey = vNum.toString()
                                  const currentVal = templateVarValues[vKey] !== undefined ? templateVarValues[vKey] : (
                                    vNum === 1 ? (selectedChat?.recipient_name && selectedChat.recipient_name !== 'Customer' ? selectedChat.recipient_name : (leadInfo?.name || 'there')) :
                                    vNum === 2 ? (profile?.business_name || 'our team') :
                                    vNum === 3 ? 'your inquiry' : ''
                                  )
                                  return (
                                    <div key={vNum} className="bg-slate-50 p-3 rounded-xl border border-slate-200/80 space-y-2">
                                      <div className="flex items-center justify-between">
                                        <label className="text-[10px] font-black text-blue-600 uppercase">
                                          Variable {"{{" + vNum + "}}"} value:
                                        </label>
                                        {/* Quick Fill Preset Buttons */}
                                        <div className="flex items-center gap-1 flex-wrap">
                                          <button
                                            type="button"
                                            onClick={() => setTemplateVarValues(prev => ({ ...prev, [vKey]: selectedChat?.recipient_name || leadInfo?.name || 'Customer' }))}
                                            className="text-[9px] font-bold px-2 py-0.5 rounded-md bg-white hover:bg-blue-100 text-slate-700 hover:text-blue-700 border border-slate-200 transition-colors cursor-pointer"
                                          >
                                            👤 Name
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setTemplateVarValues(prev => ({ ...prev, [vKey]: profile?.business_name || 'Our Company' }))}
                                            className="text-[9px] font-bold px-2 py-0.5 rounded-md bg-white hover:bg-blue-100 text-slate-700 hover:text-blue-700 border border-slate-200 transition-colors cursor-pointer"
                                          >
                                            🏢 Business
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setTemplateVarValues(prev => ({ ...prev, [vKey]: selectedChat?.recipient_phone || leadInfo?.phone || '' }))}
                                            className="text-[9px] font-bold px-2 py-0.5 rounded-md bg-white hover:bg-blue-100 text-slate-700 hover:text-blue-700 border border-slate-200 transition-colors cursor-pointer"
                                          >
                                            📱 Phone
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setTemplateVarValues(prev => ({ ...prev, [vKey]: 'your inquiry' }))}
                                            className="text-[9px] font-bold px-2 py-0.5 rounded-md bg-white hover:bg-blue-100 text-slate-700 hover:text-blue-700 border border-slate-200 transition-colors cursor-pointer"
                                          >
                                            💬 Inquiry
                                          </button>
                                        </div>
                                      </div>

                                      <input
                                        type="text"
                                        value={currentVal}
                                        onChange={(e) => setTemplateVarValues(prev => ({ ...prev, [vKey]: e.target.value }))}
                                        placeholder={`Enter custom value for {{${vNum}}}...`}
                                        className="w-full bg-white border border-slate-200/80 px-3 py-2 rounded-xl text-xs font-semibold text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400 transition-all shadow-2xs"
                                      />
                                    </div>
                                  )
                                })}
                              </div>

                              {/* Live Message Preview Snippet */}
                              {selectedTemplateBody && (
                                <div className="bg-slate-50 p-3 rounded-xl border border-blue-100 text-xs text-slate-700 leading-relaxed space-y-1">
                                  <span className="text-[9px] font-black text-slate-400 uppercase tracking-wider block">Live Message Preview:</span>
                                  <p className="whitespace-pre-wrap font-medium">
                                    {(() => {
                                      let preview = selectedTemplateBody
                                      detectedTemplateVars.forEach((vNum: number) => {
                                        const defaultVal = vNum === 1 ? (selectedChat?.recipient_name || 'Customer') : vNum === 2 ? (profile?.business_name || 'our team') : `{{${vNum}}}`
                                        const val = templateVarValues[vNum.toString()] || defaultVal
                                        preview = preview.replace(new RegExp(`\\{\\{${vNum}\\}\\}`, 'g'), val)
                                      })
                                      return preview
                                    })()}
                                  </p>
                                </div>
                              )}
                            </div>
                          )}

                          <div className="flex items-center gap-2 pt-2 border-t border-slate-200/60">
                            <button
                              type="button"
                              onClick={() => setShowTemplatePreviewModal(true)}
                              className="flex-1 py-2.5 px-4 rounded-xl bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 text-xs font-bold transition-all shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                              <Eye size={14} className="text-blue-600" />
                              <span>Preview Full Template</span>
                            </button>
                            
                            <button
                              type="button"
                              onClick={handleSendTemplate}
                              disabled={sendingMessage || (selectedTemplate === 'custom' && !customTemplateName.trim())}
                              className="flex-[2] py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-black transition-all shadow-md flex items-center justify-center gap-1.5 cursor-pointer active:scale-95"
                            >
                              {sendingMessage ? <Loader2 className="animate-spin" size={16} /> : <Send size={14} />}
                              <span>Send WhatsApp Template Message</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="bg-gradient-to-r from-amber-50/90 via-amber-50/50 to-orange-50/80 border border-amber-200/80 rounded-2xl p-3 sm:p-3.5 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-2xs">
                      <div className="flex items-center gap-2.5 min-w-0 w-full sm:w-auto">
                        <div className="w-8 h-8 rounded-xl bg-amber-100 border border-amber-300/60 flex items-center justify-center text-amber-700 shrink-0 shadow-2xs">
                          <AlertTriangle size={16} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-black text-amber-900 uppercase tracking-wider">
                              24h Service Window Closed
                            </span>
                            <span className="text-[9px] font-extrabold bg-amber-200/80 text-amber-900 px-1.5 py-0.5 rounded-md">
                              WhatsApp Policy
                            </span>
                          </div>
                          <p className="text-[11px] text-amber-800/80 font-medium truncate">
                            Freeform replies locked. Send a pre-approved template message to resume.
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowTemplateModal(true)}
                        className="w-full sm:w-auto px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white text-xs font-black rounded-xl transition-all shadow-sm flex items-center justify-center gap-1.5 shrink-0 cursor-pointer"
                      >
                        <Send size={13} />
                        <span>Send Template to Resume</span>
                      </button>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-slate-400 gap-3">
                <div className="w-16 h-16 rounded-full bg-slate-50 border border-slate-100 flex items-center justify-center text-slate-300">
                  <MessageCircle size={32} />
                </div>
                <div>
                  <h3 className="text-xs font-bold text-slate-800 uppercase tracking-widest">Select a Conversation</h3>
                  <p className="text-[11px] text-slate-500 mt-1 max-w-xs mx-auto leading-relaxed">Choose a contact from the sidebar list to see the conversation history and send replies via WhatsApp API.</p>
                </div>
              </div>
            )}
        </div>
      </div>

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
      {/* DEDICATED WHATSAPP TEMPLATE PREVIEW MODAL */}
      {showTemplatePreviewModal && (
        <div className="fixed inset-0 z-[99999] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden flex flex-col my-auto">
            {/* Modal Header */}
            <div className="p-4 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="p-2 rounded-xl bg-emerald-50 text-emerald-600 border border-emerald-200 font-bold text-xs">📋</span>
                <div>
                  <h3 className="font-extrabold text-sm text-slate-900">WhatsApp Template Message Preview</h3>
                  <p className="text-xs text-slate-500 font-medium">{selectedTemplate}</p>
                </div>
              </div>
              <button
                onClick={() => setShowTemplatePreviewModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-200 rounded-full transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Content Preview Body */}
            <div className="p-6 bg-[#efeae2] bg-[radial-gradient(#cbd5e1_0.75px,transparent_0.75px)] [background-size:16px_16px] max-h-[70vh] overflow-y-auto">
              {(() => {
                const tObj = templates.find(t => t.name === selectedTemplate)
                const bodyObj = tObj?.components?.find((c: any) => c.type === 'BODY' || c.type === 'body')
                const bodyText = bodyObj?.text || 'Hello {{1}}, here is an update regarding {{2}}.'
                const btnComp = tObj?.components?.find((c: any) => c.type === 'BUTTONS' || c.type === 'buttons')
                const footerComp = tObj?.components?.find((c: any) => c.type === 'FOOTER' || c.type === 'footer')
                const headerComp = tObj?.components?.find((c: any) => c.type === 'HEADER' || c.type === 'header')
                const effectiveHeaderFormat = selectedHeaderFormat || (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(headerComp?.format || headerComp?.type) ? (headerComp?.format || headerComp?.type) : null)

                return (
                  <WhatsAppLivePreview
                    headerType={effectiveHeaderFormat}
                    headerMediaUrl={selectedHeaderMediaUrl}
                    bodyText={bodyText}
                    sampleLeadName={selectedChat?.recipient_name || leadInfo?.name || selectedChat?.recipient_phone || "Valued Prospect"}
                    samplePropertyTitle="Green Valley Villas"
                    sampleBusinessName={profile?.business_name || 'Nobogent AI'}
                    buttons={btnComp?.buttons || []}
                    footerText={footerComp?.text || ''}
                  />
                )
              })()}
            </div>

            {/* Modal Footer */}
            <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3">
              <button
                onClick={() => setShowTemplatePreviewModal(false)}
                className="px-4 py-2.5 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-200 cursor-pointer"
              >
                Close Preview
              </button>
              <button
                onClick={() => {
                  setShowTemplatePreviewModal(false)
                  handleSendTemplate()
                }}
                disabled={sendingMessage}
                className="px-5 py-2.5 bg-emerald-600 text-white rounded-xl text-xs font-black hover:bg-emerald-700 shadow-md flex items-center gap-1.5 cursor-pointer active:scale-95 disabled:opacity-50"
              >
                {sendingMessage ? <Loader2 className="animate-spin" size={14} /> : <Send size={13} />}
                <span>Send Template Now</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TEMPLATE SENDER MODAL */}
      {showTemplateModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 z-[100] animate-in fade-in duration-200">
          <div className="bg-white rounded-3xl shadow-2xl border border-slate-200 w-full max-w-xl max-h-[85vh] sm:max-h-[88vh] flex flex-col overflow-hidden animate-in zoom-in-95 duration-200 my-auto">
            {/* Header */}
            <div className="p-5 border-b border-slate-100 flex justify-between items-center bg-slate-50/70">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-emerald-100 text-emerald-700">
                  <FileText size={18} />
                </div>
                <div>
                  <h3 className="text-sm font-black text-slate-900 tracking-tight">Send WhatsApp Template</h3>
                  <p className="text-[11px] text-slate-500 font-medium">Re-opens the 24-hour customer service window</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowTemplateModal(false)}
                className="p-1.5 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-full transition-colors cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            {/* Body with overflow scroll */}
            <div className="p-5 space-y-4 overflow-y-auto custom-scrollbar flex-1">
              {/* Template Selector */}
              <div>
                <label className="text-[10px] font-black text-slate-500 uppercase tracking-wider mb-1.5 block">
                  Select Approved Template
                </label>
                <select
                  value={selectedTemplate}
                  onChange={(e) => {
                    const name = e.target.value;
                    setSelectedTemplate(name);
                    const t = templates.find(x => x.name === name);
                    const headerComp = t?.components?.find((c: any) => c.type === 'HEADER' || c.type === 'header');
                    const fmt = headerComp?.format || headerComp?.type;
                    if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(fmt)) {
                      setSelectedHeaderFormat(fmt as any);
                    } else {
                      setSelectedHeaderFormat(null);
                    }
                    setSelectedHeaderMediaUrl('');
                  }}
                  className="w-full bg-slate-50 border border-slate-200 p-3 rounded-xl text-xs font-bold outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 text-slate-800 cursor-pointer shadow-2xs"
                >
                  <option value="hello_world">Welcome (hello_world)</option>
                  {templates.filter(t => t.status === 'APPROVED').map(t => (
                    <option key={t.name} value={t.name}>{t.name} ({t.category})</option>
                  ))}
                  <option value="custom">Custom Template...</option>
                </select>
              </div>

              {/* Custom Template name & lang if selected */}
              {selectedTemplate === 'custom' && (
                <div className="grid grid-cols-3 gap-2">
                  <div className="col-span-2">
                    <label className="text-[10px] font-black text-slate-500 uppercase tracking-wider mb-1 block">Template Name</label>
                    <input
                      type="text"
                      value={customTemplateName}
                      onChange={(e) => setCustomTemplateName(e.target.value)}
                      placeholder="e.g. follow_up_offer"
                      className="w-full bg-slate-50 border border-slate-200 p-2.5 rounded-xl text-xs font-bold outline-none focus:border-emerald-500 text-slate-800"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-black text-slate-500 uppercase tracking-wider mb-1 block">Language</label>
                    <input
                      type="text"
                      value={customTemplateLang}
                      onChange={(e) => setCustomTemplateLang(e.target.value)}
                      placeholder="en_US"
                      className="w-full bg-slate-50 border border-slate-200 p-2.5 rounded-xl text-xs font-bold outline-none focus:border-emerald-500 text-slate-800"
                    />
                  </div>
                </div>
              )}

              {/* Media Picker if template header requires it */}
              {selectedHeaderFormat && (
                <WhatsAppTemplateMediaPicker
                  headerType={selectedHeaderFormat}
                  mediaUrl={selectedHeaderMediaUrl}
                  onMediaSelect={(url: string) => setSelectedHeaderMediaUrl(url)}
                  userId={profile?.id}
                />
              )}

              {/* Variables Customizer */}
              {detectedTemplateVars.length > 0 && (
                <div className="bg-slate-50/80 border border-slate-200/80 p-4 rounded-2xl space-y-3">
                  <div className="flex justify-between items-center">
                    <span className="text-xs font-black text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                      <SlidersHorizontal size={13} className="text-emerald-600" />
                      Template Variables ({detectedTemplateVars.length} Detected)
                    </span>
                    <span className="text-[10px] text-slate-400 font-bold">Autofill with Presets</span>
                  </div>

                  <div className="space-y-3">
                    {detectedTemplateVars.map((vNum: number) => {
                      const vKey = vNum.toString()
                      const currentVal = templateVarValues[vKey] !== undefined ? templateVarValues[vKey] : (
                        vNum === 1 ? (selectedChat?.recipient_name && selectedChat.recipient_name !== 'Customer' ? selectedChat.recipient_name : (leadInfo?.name || 'there')) :
                        vNum === 2 ? (profile?.business_name || 'our team') :
                        vNum === 3 ? 'your inquiry' : ''
                      )
                      return (
                        <div key={vNum} className="bg-white p-3 rounded-xl border border-slate-200/80 shadow-2xs space-y-2">
                          <div className="flex items-center justify-between">
                            <label className="text-[10px] font-black text-emerald-700 uppercase">
                              Variable {"{{" + vNum + "}}"} Value:
                            </label>
                            <div className="flex items-center gap-1 flex-wrap">
                              <button
                                type="button"
                                onClick={() => setTemplateVarValues(prev => ({ ...prev, [vKey]: selectedChat?.recipient_name || leadInfo?.name || 'Customer' }))}
                                className="text-[9px] font-bold px-2 py-0.5 rounded-md bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 transition-colors cursor-pointer"
                              >
                                👤 Name
                              </button>
                              <button
                                type="button"
                                onClick={() => setTemplateVarValues(prev => ({ ...prev, [vKey]: profile?.business_name || 'Our Company' }))}
                                className="text-[9px] font-bold px-2 py-0.5 rounded-md bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 transition-colors cursor-pointer"
                              >
                                🏢 Business
                              </button>
                              <button
                                type="button"
                                onClick={() => setTemplateVarValues(prev => ({ ...prev, [vKey]: selectedChat?.recipient_phone || leadInfo?.phone || '' }))}
                                className="text-[9px] font-bold px-2 py-0.5 rounded-md bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 transition-colors cursor-pointer"
                              >
                                📱 Phone
                              </button>
                              <button
                                type="button"
                                onClick={() => setTemplateVarValues(prev => ({ ...prev, [vKey]: 'your inquiry' }))}
                                className="text-[9px] font-bold px-2 py-0.5 rounded-md bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 transition-colors cursor-pointer"
                              >
                                💬 Inquiry
                              </button>
                            </div>
                          </div>

                          <input
                            type="text"
                            value={currentVal}
                            onChange={(e) => setTemplateVarValues(prev => ({ ...prev, [vKey]: e.target.value }))}
                            placeholder={`Enter custom value for {{${vNum}}}...`}
                            className="w-full bg-slate-50 border border-slate-200/80 px-3 py-2 rounded-xl text-xs font-semibold text-slate-800 outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-400 transition-all"
                          />
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* Live Message Preview Snippet */}
              {selectedTemplateBody && (
                <div className="bg-slate-50 p-3.5 rounded-2xl border border-slate-200/80 space-y-2">
                  <span className="text-[10px] font-black text-slate-400 uppercase tracking-wider block">Live Message Preview:</span>
                  <div className="bg-white rounded-xl border border-slate-200/60 overflow-hidden shadow-2xs">
                    {/* Header Media Preview */}
                    {selectedHeaderMediaUrl && (
                      <div className="w-full bg-slate-100 max-h-40 overflow-hidden flex items-center justify-center border-b border-slate-100">
                        {selectedHeaderFormat === 'VIDEO' ? (
                          <video src={selectedHeaderMediaUrl} className="w-full max-h-40 object-cover" />
                        ) : (
                          <img src={selectedHeaderMediaUrl} alt="Header Preview" className="w-full max-h-40 object-cover" />
                        )}
                      </div>
                    )}
                    <p className="whitespace-pre-wrap text-xs text-slate-700 leading-relaxed font-medium p-3.5">
                      {(() => {
                        let preview = selectedTemplateBody
                        detectedTemplateVars.forEach((vNum: number) => {
                          const defaultVal = vNum === 1 ? (selectedChat?.recipient_name || 'Customer') : vNum === 2 ? (profile?.business_name || 'our team') : `{{${vNum}}}`
                          const val = templateVarValues[vNum.toString()] || defaultVal
                          preview = preview.replace(new RegExp(`\\{\\{${vNum}\\}\\}`, 'g'), val)
                        })
                        return preview
                      })()}
                    </p>
                    {/* Interactive Buttons Preview */}
                    {(() => {
                      const t = templates.find(x => x.name === selectedTemplate);
                      const btnComp = t?.components?.find((c: any) => c.type === 'BUTTONS' || c.type === 'buttons');
                      const btns = btnComp?.buttons || [];
                      if (!btns || btns.length === 0) return null;
                      return (
                        <div className="border-t border-slate-100 divide-y divide-slate-100 bg-slate-50/50">
                          {btns.map((btn: any, idx: number) => (
                            <div key={idx} className="py-2.5 px-3 text-[#008069] font-bold text-xs flex items-center justify-center gap-1.5">
                              {btn.type === 'URL' ? <ExternalLink size={12} /> : btn.type === 'PHONE_NUMBER' ? <Phone size={12} /> : <CornerDownLeft size={12} />}
                              <span>{btn.text || 'Action'}</span>
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="p-4 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-3 shrink-0">
              <button
                type="button"
                onClick={() => setShowTemplatePreviewModal(true)}
                className="py-2.5 px-4 rounded-xl bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 text-xs font-bold transition-all shadow-2xs flex items-center gap-1.5 cursor-pointer"
              >
                <Eye size={14} className="text-emerald-600" />
                <span>Preview WhatsApp Card</span>
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowTemplateModal(false)}
                  className="py-2.5 px-4 rounded-xl text-slate-600 hover:bg-slate-200 text-xs font-bold transition-all cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSendTemplate}
                  disabled={sendingMessage || (selectedTemplate === 'custom' && !customTemplateName.trim())}
                  className="py-2.5 px-5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-black transition-all shadow-md flex items-center gap-1.5 cursor-pointer active:scale-95"
                >
                  {sendingMessage ? <Loader2 className="animate-spin" size={15} /> : <Send size={14} />}
                  <span>Send Template Message</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}