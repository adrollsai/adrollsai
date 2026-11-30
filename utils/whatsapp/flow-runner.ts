import { resolveExecutionPlan } from '@/lib/flows/engine';
import { readJsonObject } from '@/lib/flows/json-column';
import { sendAdminMultiChannelNotification } from '@/utils/notification-helper'
import { sendLeadNotificationEmail, resolveNotificationRecipients } from '@/utils/email-helper'

export interface FlowRunnerParams {
  supabaseAdmin: any
  ownerUserId: string
  ownerWaToken: string
  ownerWaPhoneId: string
  ownerBusinessName: string
  ownerCustomDomain: string | null
  ownerContactNumber?: string
  cleanFrom: string
  chat: { id: string; recipient_name?: string; flow_answers?: any }
  latestLead: {
    id: string
    name?: string
    phone?: string
    custom_fields?: any
    pipeline_stage?: string
    tags?: string[]
  } | null
  messageType: string // 'button' | 'interactive' | 'text' | 'image' | etc.
  buttonReplyId?: string | null
  buttonReplyTitle?: string | null
  messageText?: string
  contextMessageId?: string | null
  isFromAd?: boolean
  campaignId?: string | null
  lastSentTemplate?: string | null
}

export interface FlowRunnerResult {
  handled: boolean
  flowId?: string
  flowName?: string
  actionsExecuted?: string[]
}

/**
 * Interpolate dynamic variables in template strings
 */
function interpolateVariables(text: string, vars: Record<string, string>): string {
  if (!text) return ''
  let result = text
  for (const [key, value] of Object.entries(vars)) {
    const regex = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'gi')
    result = result.replace(regex, value || '')
  }
  return result
}

/**
 * Checks whether an incoming message satisfies a flow trigger.
 * Supports Omni-Channel triggers: Meta Ads / Click-to-WhatsApp, Inbound Keywords,
 * Comments, DMs, CRM Stage triggers, and Broadcast Quick Replies.
 * Strictly isolates campaigns when templateName is configured on the trigger.
 */
function isTriggerMatched(
  trigger: any,
  params: {
    isButtonClick: boolean
    buttonReplyId?: string | null
    buttonReplyTitle?: string | null
    messageText?: string
    isFromAd?: boolean
    campaignId?: string | null
    lastSentTemplate?: string | null
  }
): boolean {
  if (!trigger) return false
  const triggerType = (trigger.type || '').toLowerCase()
  const config = trigger.data || trigger.config || {}
  const specificTriggerType = (config.triggerType || config.type || '').toLowerCase()

  const buttonText = (params.buttonReplyTitle || params.buttonReplyId || '').trim().toLowerCase()
  const rawText = (params.messageText || '').trim().toLowerCase()

  // 1. Meta Ad / Click-to-WhatsApp Trigger
  if (
    triggerType === 'trigger_meta_ad' ||
    triggerType === 'meta_ad' ||
    triggerType === 'trigger_whatsapp_ctwa' ||
    (triggerType === 'triggernode' && (specificTriggerType === 'meta_ad' || specificTriggerType === 'click_to_whatsapp'))
  ) {
    if (config.campaignId && params.campaignId) {
      return String(config.campaignId) === String(params.campaignId)
    }
    if (params.isFromAd) return true
    return !params.isButtonClick || rawText.length > 0
  }

  // 2. WhatsApp Inbound / Keyword Trigger
  if (
    triggerType === 'trigger_whatsapp_inbound' ||
    triggerType === 'whatsapp_inbound' ||
    (triggerType === 'triggernode' && specificTriggerType === 'whatsapp_inbound')
  ) {
    const rawKeywords = config.keywords || config.keyword
    let keywordsList: string[] = []
    if (Array.isArray(rawKeywords)) {
      keywordsList = rawKeywords
    } else if (typeof rawKeywords === 'string' && rawKeywords.trim()) {
      keywordsList = rawKeywords.split(',').map(s => s.trim()).filter(Boolean)
    }

    if (keywordsList.length > 0) {
      return keywordsList.some(k => rawText.includes(k.toLowerCase()))
    }
    return true
  }

  // 3. Instagram / Facebook Comment Trigger
  if (
    triggerType === 'trigger_ig_comment' ||
    triggerType === 'trigger_fb_comment' ||
    (triggerType === 'triggernode' && (specificTriggerType === 'ig_comment' || specificTriggerType === 'fb_comment'))
  ) {
    return true
  }

  // 4. Instagram / Messenger DM Trigger
  if (
    triggerType === 'trigger_ig_dm' ||
    triggerType === 'trigger_fb_messenger' ||
    (triggerType === 'triggernode' && (specificTriggerType === 'ig_dm' || specificTriggerType === 'fb_dm'))
  ) {
    return true
  }

  // 5. CRM Lead Arrival Trigger
  if (
    triggerType === 'trigger_crm_lead' ||
    triggerType === 'crm_lead' ||
    (triggerType === 'triggernode' && specificTriggerType === 'crm_lead')
  ) {
    return true
  }

  // 6. Template Quick Reply Button / Broadcast Trigger
  if (
    triggerType === 'trigger_whatsapp_template_button' ||
    triggerType === 'trigger_whatsapp_quick_reply' ||
    (triggerType === 'triggernode' && (specificTriggerType === 'whatsapp_broadcast' || config.templateName || trigger.templateName)) ||
    config.trigger_on === 'button_click'
  ) {
    // If not a native button click, allow text matching if user typed the button text (e.g. "View Payment Plan")
    if (!params.isButtonClick) {
      const targetBtn = (config.button_text || config.button_title || config.button_id || '').trim().toLowerCase()
      const isTextMatch = rawText && targetBtn && (
        rawText === targetBtn ||
        rawText.includes(targetBtn) ||
        (targetBtn.length > 5 && targetBtn.includes(rawText)) ||
        (targetBtn.includes('payment') && rawText.includes('payment')) ||
        (targetBtn.includes('plan') && rawText.includes('plan'))
      )
      if (!isTextMatch) return false
    }

    // STRICT CAMPAIGN TEMPLATE ISOLATION:
    // If this flow specifies a templateName, only trigger if the lead received that specific template!
    const targetTemplate = (config.templateName || trigger.templateName || trigger.template_name || '').trim().toLowerCase()
    if (targetTemplate && params.lastSentTemplate) {
      if (targetTemplate !== params.lastSentTemplate.trim().toLowerCase()) {
        console.log(`[FlowRunner] ⏭️ Skipping flow: Template mismatch. Expected "${targetTemplate}", but lead was sent "${params.lastSentTemplate}"`)
        return false
      }
    }

    const targetButton = (config.button_text || config.button_title || config.button_id || 'interested').trim().toLowerCase()
    const textToCheck = (buttonText || rawText).toLowerCase()
    if (textToCheck === targetButton || textToCheck.includes(targetButton) || targetButton.includes(textToCheck)) {
      return true
    }
    if (Array.isArray(config.buttons)) {
      return config.buttons.some((b: any) => {
        const t = (typeof b === 'string' ? b : (b.title || b.id || '')).trim().toLowerCase()
        return textToCheck.includes(t) || t.includes(textToCheck)
      })
    }
    if (textToCheck.includes('interest') || (targetButton.includes('payment') && textToCheck.includes('payment'))) {
      if (targetTemplate && params.lastSentTemplate && targetTemplate !== params.lastSentTemplate.trim().toLowerCase()) {
        return false
      }
      return true
    }
    return false
  }

  // Fallback for generic triggerNode: matches if buttons match or on inbound
  if (triggerType === 'triggernode') {
    const targetTemplate = (config.templateName || trigger.templateName || trigger.template_name || '').trim().toLowerCase()
    if (targetTemplate && params.lastSentTemplate && targetTemplate !== params.lastSentTemplate.trim().toLowerCase()) {
      return false
    }

    if (Array.isArray(config.buttons) && config.buttons.length > 0) {
      if (params.isButtonClick) {
        return config.buttons.some((b: any) => {
          const t = (typeof b === 'string' ? b : (b.title || b.id || '')).trim().toLowerCase()
          return buttonText.includes(t) || t.includes(buttonText)
        })
      }
      return false
    }
    return true
  }

  return false
}

/**
 * Execute dynamic WhatsApp automation flows for an incoming webhook event.
 * If an active flow matches the trigger, it executes all action nodes in order and returns
 * { handled: true }, signaling the webhook to bypass default conversational AI and 3-button menus.
 */
export async function executeFlowRunner(params: FlowRunnerParams): Promise<FlowRunnerResult> {
  const {
    supabaseAdmin,
    ownerUserId,
    ownerWaToken,
    ownerWaPhoneId,
    ownerBusinessName,
    ownerCustomDomain,
    ownerContactNumber,
    cleanFrom,
    chat,
    latestLead,
    messageType,
    buttonReplyId,
    buttonReplyTitle,
    messageText
  } = params

  if (!ownerUserId || !ownerWaToken || !ownerWaPhoneId) {
    return { handled: false }
  }

  // Detect whether this is a genuine button reply (from a template quick reply or interactive reply)
  const isButtonClick =
    messageType === 'button' ||
    messageType === 'interactive' ||
    Boolean(buttonReplyId) ||
    (Boolean(buttonReplyTitle) && messageType !== 'text')

  console.log(`[FlowRunner] Evaluating flows for user ${ownerUserId}. isButtonClick=${isButtonClick}, buttonTitle="${buttonReplyTitle || ''}", text="${messageText || ''}"`)

  // Fetch active flows for this owner from the automations table
  const { data: rawFlows, error: flowErr } = await supabaseAdmin
    .from('automations')
    .select('*')
    .eq('user_id', ownerUserId)
    .like('title', 'Flow:%')
    .eq('is_active', true)
    .order('created_at', { ascending: false })

  if (flowErr || !rawFlows || rawFlows.length === 0) {
    return { handled: false }
  }

  // Resolve last sent template to enable multi-campaign isolation
  let resolvedTemplateName = params.lastSentTemplate || null

  if (!resolvedTemplateName && chat?.id) {
    try {
      const { data: recentTemplateMsg } = await supabaseAdmin
        .from('whatsapp_messages')
        .select('message_text')
        .eq('chat_id', chat.id)
        .eq('direction', 'outbound')
        .like('message_text', 'Sent Template:%')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (recentTemplateMsg?.message_text) {
        resolvedTemplateName = recentTemplateMsg.message_text.replace(/^Sent Template:\s*/i, '').trim()
        console.log(`[FlowRunner] 🏷️ Identified last sent template from chat history: "${resolvedTemplateName}"`)
      }
    } catch (msgErr) {
      console.warn('[FlowRunner] Could not query recent template message:', msgErr)
    }
  }

  // Resolve outbound broadcast details to enable flow-level campaign isolation
  let matchedBroadcastTitle: string | null = null
  let matchedBroadcastId: string | null = null
  if (cleanFrom) {
    try {
      const { data: bcastRec } = await supabaseAdmin
        .from('whatsapp_broadcast_recipients')
        .select('broadcast_id, whatsapp_broadcasts(title, template_name)')
        .eq('phone_number', cleanFrom)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      matchedBroadcastId = bcastRec?.broadcast_id || null

      const foundName = (bcastRec as any)?.whatsapp_broadcasts?.template_name
      if (foundName && !resolvedTemplateName) {
        resolvedTemplateName = foundName.trim()
        console.log(`[FlowRunner] 🏷️ Identified last sent template from broadcast recipient: "${resolvedTemplateName}"`)
      }
      matchedBroadcastTitle = (bcastRec as any)?.whatsapp_broadcasts?.title || null
      if (matchedBroadcastTitle) {
        console.log(`[FlowRunner] 📢 Outbound broadcast detected for lead: "${matchedBroadcastTitle}"`)
      }
    } catch (bcastErr) {
      // ignore
    }
  }

  // Parse and find the first matching flow
  let matchedFlow: any = null
  let matchedFlowRecordId: string | null = null

  for (const row of rawFlows) {
    try {
      const flowData = JSON.parse(row.description || '{}')
      let trigger = flowData.trigger
      if (!trigger && Array.isArray(flowData.xyNodes)) {
        trigger = flowData.xyNodes.find((n: any) => n.type === 'triggerNode')
      }
      if (!trigger && Array.isArray(flowData.nodes)) {
        trigger = flowData.nodes.find((n: any) => n.type === 'triggerNode')
      }

      // STRICT FLOW-LEVEL CAMPAIGN ISOLATION:
      // If the broadcast was launched from a specific flow (tagged with [flow:<flow_id>]),
      // then ONLY that flow is allowed to handle incoming button clicks!
      if (matchedBroadcastTitle && matchedBroadcastTitle.includes('[flow:')) {
        const flowIdMatch = matchedBroadcastTitle.match(/\[flow:([a-zA-Z0-9_-]+)\]/)
        if (flowIdMatch && flowIdMatch[1]) {
          const boundFlowId = flowIdMatch[1]
          if (row.id !== boundFlowId) {
            console.log(`[FlowRunner] ⏭️ Skipping flow "${flowData.name || row.title}": Broadcast was explicitly launched by flow "${boundFlowId}", not "${row.id}".`)
            continue
          }
        }
      }

      const triggerConfig = trigger?.data || trigger?.config || trigger || {}
      const targetTemplate = (triggerConfig.templateName || trigger?.templateName || trigger?.template_name || '').trim().toLowerCase()

      // If the trigger explicitly specifies a template, and we know the last sent template, ensure they match!
      if (targetTemplate && resolvedTemplateName && targetTemplate !== resolvedTemplateName.trim().toLowerCase()) {
        console.log(`[FlowRunner] ⏭️ Skipping flow "${flowData.name || row.title}": Template mismatch (flow expects "${targetTemplate}", recipient had "${resolvedTemplateName}")`)
        continue
      }

      // Check if button clicked matches any button on a message card in the flow
      const allFlowNodes = Array.isArray(flowData.xyNodes) ? flowData.xyNodes : (Array.isArray(flowData.nodes) ? flowData.nodes : [])
      const hasMatchingCardButton = !targetTemplate && isButtonClick && allFlowNodes.some((n: any) => {
        const btns = n.data?.buttons || n.config?.buttons || []
        const cleanBtn = (buttonReplyTitle || buttonReplyId || '').trim().toLowerCase()
        return btns.some((b: any) => {
          const t = (typeof b === 'string' ? b : (b.title || b.id || '')).trim().toLowerCase()
          return cleanBtn.includes(t) || t.includes(cleanBtn)
        })
      })

      const matches = isTriggerMatched(trigger, {
        isButtonClick,
        buttonReplyId,
        buttonReplyTitle,
        messageText,
        isFromAd: params.isFromAd,
        campaignId: params.campaignId,
        lastSentTemplate: resolvedTemplateName
      }) || hasMatchingCardButton

      if (matches) {
        matchedFlow = flowData
        matchedFlowRecordId = row.id
        console.log(`[FlowRunner] 🎯 Matched active flow: "${flowData.name || row.title}" (ID: ${row.id})`)
        break
      }
    } catch (parseErr) {
      console.error(`[FlowRunner] Error parsing flow description for row ${row.id}:`, parseErr)
    }
  }

  if (!matchedFlow) {
    return { handled: false }
  }

  // Resolve workspace notification & owner emails
  let ownerResolvedEmail = ''
  let ownerResolvedBcc: string | undefined = undefined
  try {
    const { data: ownerProf } = await supabaseAdmin
      .from('profiles')
      .select('email, business_info')
      .eq('id', ownerUserId)
      .maybeSingle()
    if (ownerProf) {
      const rec = resolveNotificationRecipients(ownerProf)
      ownerResolvedEmail = rec.toEmail || ''
      ownerResolvedBcc = rec.bccEmail
    }
  } catch (profErr) {
    console.warn('[FlowRunner] Warning: Could not resolve owner email recipients:', profErr)
  }

  // Build dynamic variable dictionary
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://app.nobogent.com'
  const inventoryUrl = ownerCustomDomain
    ? `https://${ownerCustomDomain}`
    : `${appUrl}/shared/${ownerUserId}`
  const bookingUrl = latestLead?.id
    ? `${inventoryUrl}/booking/${latestLead.id}`
    : `${inventoryUrl}/booking`

  const leadName = chat.recipient_name || latestLead?.name || 'there'
  const leadPhone = '+' + cleanFrom
  const leadEmail = (latestLead as any)?.email || ''

  const targetLeadId = latestLead?.id
  const targetCrmUrl = targetLeadId ? `${appUrl}/dashboard/crm?leadId=${targetLeadId}` : `${appUrl}/dashboard/crm`
  const targetChatUrl = chat?.id ? `${appUrl}/dashboard/whatsapp?chatId=${chat.id}` : `${appUrl}/dashboard/whatsapp`

  const variableMap: Record<string, string> = {
    inventory_url: inventoryUrl,
    catalogue_url: inventoryUrl,
    catalog_url: inventoryUrl,
    booking_link: bookingUrl,
    booking_url: bookingUrl,
    lead_name: leadName,
    name: leadName,
    lead_phone: leadPhone,
    phone: leadPhone,
    lead_email: leadEmail,
    email: leadEmail,
    owner_email: ownerResolvedEmail,
    business_name: ownerBusinessName || 'our company',
    contact_number: ownerContactNumber || '',
    app_url: appUrl,
    crm_link: targetCrmUrl,
    crm_url: targetCrmUrl,
    current_date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
    current_time: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
  }

  // Support both xyNodes (ManyChat canvas) and standard nodes
  const allNodes: any[] = Array.isArray(matchedFlow.xyNodes) && matchedFlow.xyNodes.length > 0
    ? matchedFlow.xyNodes
    : (Array.isArray(matchedFlow.nodes) ? matchedFlow.nodes : [])

  const edges: any[] = Array.isArray(matchedFlow.xyEdges) ? matchedFlow.xyEdges : (Array.isArray(matchedFlow.edges) ? matchedFlow.edges : [])

  // ── Execution plan (branch-aware) ──────────────────────────────────────
  // The previous traversal was a handle-blind BFS: it followed EVERY outgoing
  // edge, so a Condition node ran both branches and Qualify could not influence
  // anything. resolveExecutionPlan evaluates conditions/splits/qualification and
  // only reaches nodes on the branch that was actually taken.
  let startNodeIds: string[] = []
  if (edges.length > 0 && allNodes.length > 0) {
    const cleanBtnText = (buttonReplyTitle || '').trim().toLowerCase()
    const cleanBtnId = (buttonReplyId || '').trim().toLowerCase()
    const triggerNode = allNodes.find((n: any) => n.type === 'triggerNode' || n.type?.startsWith('trigger_'))

    if (triggerNode && (isButtonClick || cleanBtnText || cleanBtnId)) {
      const triggerButtons: any[] = triggerNode.data?.buttons || triggerNode.config?.buttons || []
      startNodeIds = edges
        .filter((e: any) => {
          if (e.source !== triggerNode.id) return false
          const handle = (e.sourceHandle || '').toLowerCase()
          if (!handle) return false
          if (cleanBtnText && (handle.includes(cleanBtnText) || handle.includes(cleanBtnText.replace(/\s+/g, '_')))) return true
          if (cleanBtnId && (handle.includes(cleanBtnId) || handle.includes(cleanBtnId.replace(/\s+/g, '_')))) return true
          return triggerButtons.some((btn: any, idx: number) => {
            const btnId = String(btn.id || '').toLowerCase()
            const btnTitle = String(btn.title || '').toLowerCase()
            const handleMatches =
              handle === `btn_${btnId}` || handle === `btn_${idx}` ||
              (btnId && handle.includes(btnId)) ||
              (btnTitle && handle.includes(btnTitle.replace(/\s+/g, '_')))
            if (!handleMatches) return false
            return (cleanBtnId && (cleanBtnId === btnId || cleanBtnId.includes(btnId) || btnId.includes(cleanBtnId))) ||
                   (cleanBtnText && (cleanBtnText === btnTitle || cleanBtnText.includes(btnTitle) || btnTitle.includes(cleanBtnText)))
          })
        })
        .map((e: any) => String(e.target))
        .filter(Boolean)
    }
  }

  const planCtx: any = {
    messageText,
    buttonReplyTitle: buttonReplyTitle ?? undefined,
    lead: latestLead as any,
    chat: chat as any,
    answers: (chat as any)?.flow_answers || {},
  }

  const plan = resolveExecutionPlan({ nodes: allNodes, edges, startNodeIds, ctx: planCtx })

  if (plan.problems.length > 0) {
    console.warn(`[FlowRunner] plan problems for flow ${matchedFlow.id}: ${plan.problems.join(' | ')}`)
  }
  if (plan.decisions.length > 0) {
    console.log(`[FlowRunner] decisions: ${plan.decisions.map((d) => `${d.nodeType}->${d.handle} (${d.reason})`).join(' | ')}`)
  }

  let nodesToExecute: any[] = plan.steps.map((s) => s.node)

  // Fallback: execute all non-trigger nodes in sequence
  if (nodesToExecute.length === 0) {
    nodesToExecute = allNodes.filter((n: any) => n.type !== 'triggerNode')
  }

  // If this flow was triggered by a button click on a broadcast, record click in broadcast analytics
  if (isButtonClick && cleanFrom) {
    try {
      if (matchedBroadcastId) {
        await supabaseAdmin
          .from('whatsapp_broadcast_recipients')
          .update({
            status: 'clicked',
            error_message: `Button: ${buttonReplyTitle || buttonReplyId || 'Interested!'}`
          })
          .eq('broadcast_id', matchedBroadcastId)
          .eq('phone_number', cleanFrom)
      } else {
        await supabaseAdmin
          .from('whatsapp_broadcast_recipients')
          .update({
            status: 'clicked',
            error_message: `Button: ${buttonReplyTitle || buttonReplyId || 'Interested!'}`
          })
          .eq('phone_number', cleanFrom)
      }
    } catch (clickErr) {
      console.warn('[FlowRunner] Warning: could not update broadcast recipient click status:', clickErr)
    }

    if (latestLead?.id) {
      try {
        // `latestLead.custom_fields` is a TEXT column, so it is a STRING here. Spreading it would
        // spread its characters and delete every field the lead already had — see json-column.ts.
        const existingCf = readJsonObject(latestLead.custom_fields)
        const clickedBtn = buttonReplyTitle || buttonReplyId || 'Interested!'
        const isPaymentPlan = clickedBtn.toLowerCase().includes('payment plan')
        const currentTpl = resolvedTemplateName || (matchedFlow.templateName) || (matchedFlow.trigger?.templateName) || (isPaymentPlan ? 'marq' : 'sakhsi')
        const updatedCf = {
          ...existingCf,
          last_button_clicked: clickedBtn,
          last_button_clicked_at: new Date().toISOString(),
          last_button_template: currentTpl
        }
        const currentTags = Array.isArray(latestLead.tags) ? latestLead.tags : []
        const addedTags = [isPaymentPlan ? 'Viewed Payment Plan' : 'Clicked Interested']
        if (currentTpl === 'marq' || (matchedFlow.name && matchedFlow.name.toLowerCase().includes('marq')) || isPaymentPlan) {
          addedTags.push('The Marq')
        }
        const newTags = Array.from(new Set([...currentTags, ...addedTags]))
        await supabaseAdmin
          .from('leads')
          .update({ custom_fields: updatedCf, tags: newTags })
          .eq('id', latestLead.id)
      } catch (leadUpdateErr) {
        console.warn('[FlowRunner] Warning: could not update lead tags on button click:', leadUpdateErr)
      }
    }
  }

  const actionsExecuted: string[] = []
  const metaUrl = `https://graph.facebook.com/v20.0/${ownerWaPhoneId}/messages`

  // Execute each node in the flow sequentially
  for (const node of nodesToExecute) {
    const nodeType = node.type
    const cfg = node.data || node.config || {}

    console.log(`[FlowRunner] Executing node: ${node.data?.title || node.title || nodeType} (${nodeType})`)

    try {
      // A. MANYCHAT ACTION NODE (Multi-Action: Notify Admin + Set CRM Stage + Add Tag)
      if (nodeType === 'actionNode') {
        const actionsList = Array.isArray(node.data?.actions) ? node.data.actions : []
        for (const act of actionsList) {
          if (act.type === 'notify_admin') {
            const rawTitle = '🔥 Lead Clicked Interested on WhatsApp Broadcast!'
            const rawBody = 'Prospect {{lead_name}} ({{lead_phone}}) clicked "{{button_title}}" for {{business_name}}! Follow up now.'
            const alertVars = { ...variableMap, button_title: buttonReplyTitle || 'Interested' }
            const title = interpolateVariables(rawTitle, alertVars)
            const body = interpolateVariables(rawBody, alertVars)
            const targetLeadId = latestLead?.id
            const targetUrl = targetLeadId ? `/dashboard/crm?leadId=${targetLeadId}` : '/dashboard/crm'

            await sendAdminMultiChannelNotification({
              ownerUserId,
              title,
              body,
              url: targetUrl,
              type: 'lead_interest',
              leadPhone,
              leadName,
              leadId: targetLeadId
            })
            actionsExecuted.push('notify_admin')
          } else if (act.type === 'crm_stage') {
            const stageName = act.stage || 'Interested'
            if (latestLead?.id) {
              await supabaseAdmin.from('leads').update({ pipeline_stage: stageName, status: stageName }).eq('id', latestLead.id)
              actionsExecuted.push(`update_stage:${stageName}`)
            }
          } else if (act.type === 'add_tag') {
            const tagVal = act.tag || 'Interested Lead'
            if (latestLead?.id) {
              const currentTags = Array.isArray(latestLead.tags) ? latestLead.tags : []
              if (!currentTags.includes(tagVal)) {
                await supabaseAdmin.from('leads').update({ tags: [...currentTags, tagVal] }).eq('id', latestLead.id)
                actionsExecuted.push(`add_tag:${tagVal}`)
              }
            }
          }
        }
      }

      // B. MANYCHAT INVENTORY DELIVERY NODE
      if (nodeType === 'inventoryDeliveryNode') {
        const rawBody = node.data?.message || 'Thank you for your interest! 🌟 Here is our verified property catalog:\n\n👉 {{inventory_url}}'
        const interpolatedBody = interpolateVariables(rawBody, variableMap)

        // Send CTA link interactive message to WhatsApp
        const ctaPayload = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanFrom,
          type: 'interactive',
          interactive: {
            type: 'cta_url',
            body: { text: interpolatedBody },
            footer: { text: (ownerBusinessName || 'Property Advisory').slice(0, 60) },
            action: {
              name: 'cta_url',
              parameters: {
                display_text: 'Explore Inventory',
                url: inventoryUrl
              }
            }
          }
        }

        const res = await fetch(metaUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${ownerWaToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(ctaPayload)
        })

        if (!res.ok) {
          await fetch(metaUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${ownerWaToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: cleanFrom,
              type: 'text',
              text: { body: `${interpolatedBody}\n\n👉 ${inventoryUrl}` }
            })
          })
        }

        await supabaseAdmin.from('whatsapp_messages').insert({
          chat_id: chat.id,
          direction: 'outbound',
          message_text: interpolatedBody
        })

        actionsExecuted.push('deliver_inventory_link')
      }

      // C. MANYCHAT WHATSAPP MESSAGE NODE (with built-in automations & CTA buttons)
      if (nodeType === 'whatsappMessageNode') {
        const rawMsg = node.data?.message || ''
        const interpolated = interpolateVariables(rawMsg, variableMap)

        // 1. Trigger attached automations (Notify Admin)
        if (node.data?.notifyAdmin !== false) {
          const rawTitle = '🔥 Lead Clicked Interested on WhatsApp Broadcast!'
          const rawBody = 'Prospect {{lead_name}} ({{lead_phone}}) clicked "{{button_title}}" for {{business_name}}! Follow up now.'
          const alertVars = { ...variableMap, button_title: buttonReplyTitle || 'Interested' }
          const title = interpolateVariables(rawTitle, alertVars)
          const body = interpolateVariables(rawBody, alertVars)
          const targetLeadId = latestLead?.id
          const targetUrl = targetLeadId ? `/dashboard/crm?leadId=${targetLeadId}` : '/dashboard/crm'

          await sendAdminMultiChannelNotification({
            ownerUserId,
            title,
            body,
            url: targetUrl,
            type: 'lead_interest',
            leadPhone,
            leadName,
            leadId: targetLeadId
          })
          actionsExecuted.push('notify_admin')
        }

        // 2. Trigger attached CRM Stage update
        if (node.data?.crmStage) {
          const stageName = node.data.crmStage
          if (latestLead?.id) {
            await supabaseAdmin.from('leads').update({ pipeline_stage: stageName, status: stageName }).eq('id', latestLead.id)
            actionsExecuted.push(`update_stage:${stageName}`)
          }
        }

        // 3. Trigger attached Tag
        if (node.data?.addTag) {
          const tagVal = node.data.addTag
          if (latestLead?.id) {
            const currentTags = Array.isArray(latestLead.tags) ? latestLead.tags : []
            if (!currentTags.includes(tagVal)) {
              await supabaseAdmin.from('leads').update({ tags: [...currentTags, tagVal] }).eq('id', latestLead.id)
              actionsExecuted.push(`add_tag:${tagVal}`)
            }
          }
        }

        // 4. Send Message (with CTA URL button if configured)
        const buttons = node.data?.buttons || []
        const ctaBtn = buttons.find((b: any) => b.url)

        if (ctaBtn) {
          const btnUrl = interpolateVariables(ctaBtn.url, variableMap) || inventoryUrl
          const ctaPayload = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: cleanFrom,
            type: 'interactive',
            interactive: {
              type: 'cta_url',
              body: { text: interpolated },
              footer: { text: (ownerBusinessName || 'Property Advisory').slice(0, 60) },
              action: {
                name: 'cta_url',
                parameters: {
                  display_text: ctaBtn.title.slice(0, 20),
                  url: btnUrl
                }
              }
            }
          }

          const res = await fetch(metaUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${ownerWaToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(ctaPayload)
          })

          if (!res.ok) {
            await fetch(metaUrl, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${ownerWaToken}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to: cleanFrom,
                type: 'text',
                text: { body: `${interpolated}\n\n👉 ${btnUrl}` }
              })
            })
          }
        } else if (interpolated) {
          await fetch(metaUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${ownerWaToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: cleanFrom,
              type: 'text',
              text: { body: interpolated }
            })
          })
        }

        await supabaseAdmin.from('whatsapp_messages').insert({
          chat_id: chat.id,
          direction: 'outbound',
          message_text: interpolated
        })

        actionsExecuted.push('send_whatsapp_message')
      }

      // D. SEND EMAIL NODE (emailNode) & ACTION SEND EMAIL (action_send_email / action_email)
      if (nodeType === 'emailNode' || nodeType === 'action_send_email' || nodeType === 'action_email') {
        const rawSubject = cfg.subject || '🔥 New Interested Lead: {{lead_name}} ({{lead_phone}})'
        const subject = interpolateVariables(rawSubject, variableMap)

        let targetRecipient = (cfg.customEmail || cfg.customRecipient || cfg.to || (cfg.recipient !== 'custom' ? cfg.recipient : '') || '').trim()
        if (targetRecipient) {
          targetRecipient = interpolateVariables(targetRecipient, variableMap)
        }

        // If recipient is empty, or evaluates to {{lead_email}} without lead having an email, or is set to owner_email / admin / custom without valid email
        if (!targetRecipient || !targetRecipient.includes('@') || targetRecipient === '{{lead_email}}' || targetRecipient === 'all_admins' || targetRecipient === 'owner') {
          targetRecipient = ownerResolvedEmail || 'rchopra489@gmail.com'
        }

        const rawBody = cfg.body || cfg.message || ''
        const customBody = rawBody ? interpolateVariables(rawBody, variableMap) : undefined

        const targetLeadId = latestLead?.id
        const targetCrmUrl = targetLeadId ? `${appUrl}/dashboard/crm?leadId=${targetLeadId}` : `${appUrl}/dashboard/crm`
        const flowTriggerNode: any = allNodes.find((n: any) => n.type === 'triggerNode')
        const templateNameToReport = resolvedTemplateName || (matchedFlow.templateName) || (matchedFlow.trigger?.templateName) || (flowTriggerNode?.data?.templateName) || ((buttonReplyTitle || '').toLowerCase().includes('payment plan') ? 'marq' : 'sakhsi')

        console.log(`[FlowRunner] 📧 Dispatching lead notification email to: "${targetRecipient}" for lead ${leadName} (${leadPhone}), template: ${templateNameToReport}`)

        await sendLeadNotificationEmail({
          to: targetRecipient,
          subject,
          leadName,
          leadPhone,
          businessName: ownerBusinessName,
          templateName: templateNameToReport,
          campaignName: matchedFlow.name || 'WhatsApp Broadcast Flow',
          buttonClicked: buttonReplyTitle || 'Interested',
          customBody,
          crmUrl: targetCrmUrl,
          chatUrl: targetChatUrl,
          bcc: ownerResolvedBcc
        })

        actionsExecuted.push(`send_email:${targetRecipient}`)
      }

      // 1. ACTION: Send WhatsApp Message (Text or CTA Link Button)
      if (nodeType === 'action_whatsapp_msg' || nodeType === 'action_send_whatsapp') {
        const rawBody = cfg.message || cfg.body || cfg.text || ''
        const interpolatedBody = interpolateVariables(rawBody, variableMap) || 
          `Thank you for your interest! 🌟 Here is our current property inventory and catalog:\n\n👉 ${inventoryUrl}`

        const buttonText = cfg.buttonText || cfg.ctaText || ''
        const rawButtonUrl = cfg.buttonUrl || cfg.ctaUrl || ''
        const interpolatedButtonUrl = rawButtonUrl ? interpolateVariables(rawButtonUrl, variableMap) : inventoryUrl

        // If CTA button is configured, send as interactive cta_url message
        if (buttonText && interpolatedButtonUrl) {
          const ctaPayload = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: cleanFrom,
            type: 'interactive',
            interactive: {
              type: 'cta_url',
              header: cfg.header ? { type: 'text', text: interpolateVariables(cfg.header, variableMap).slice(0, 60) } : undefined,
              body: { text: interpolatedBody },
              footer: { text: (ownerBusinessName || 'Property Advisory').slice(0, 60) },
              action: {
                name: 'cta_url',
                parameters: {
                  display_text: buttonText.slice(0, 20),
                  url: interpolatedButtonUrl
                }
              }
            }
          }

          const res = await fetch(metaUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${ownerWaToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(ctaPayload)
          })

          if (!res.ok) {
            console.warn('[FlowRunner] CTA URL button send failed, falling back to clean text:', await res.json())
            // Fallback: send as direct text with link
            await fetch(metaUrl, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${ownerWaToken}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to: cleanFrom,
                type: 'text',
                text: { body: `${interpolatedBody}\n\n👉 ${interpolatedButtonUrl}` }
              })
            })
          }
        } else {
          // Send plain text message
          await fetch(metaUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${ownerWaToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: cleanFrom,
              type: 'text',
              text: { body: interpolatedBody }
            })
          })
        }

        // Log outbound message to database
        await supabaseAdmin.from('whatsapp_messages').insert({
          chat_id: chat.id,
          direction: 'outbound',
          message_text: interpolatedBody
        })

        await supabaseAdmin.from('whatsapp_chats').update({
          last_message_text: interpolatedBody,
          updated_at: new Date().toISOString()
        }).eq('id', chat.id)

        actionsExecuted.push('send_whatsapp_message')
      }

      // 2. ACTION: Notify Admin / Multi-Channel Alert
      if (nodeType === 'action_notify_team' || nodeType === 'action_notify_admin') {
        const rawTitle = cfg.title || '🔥 Lead Clicked Interested on WhatsApp Broadcast!'
        const rawBody = cfg.body || 'Prospect {{lead_name}} ({{lead_phone}}) clicked "{{button_title}}" for {{business_name}}! Follow up now.'

        const alertVars = {
          ...variableMap,
          button_title: buttonReplyTitle || 'Interested'
        }

        const title = interpolateVariables(rawTitle, alertVars)
        const body = interpolateVariables(rawBody, alertVars)

        const targetLeadId = latestLead?.id
        const targetUrl = targetLeadId ? `/dashboard/crm?leadId=${targetLeadId}` : '/dashboard/crm'

        await sendAdminMultiChannelNotification({
          ownerUserId,
          title,
          body,
          url: targetUrl,
          type: 'lead_interest',
          leadPhone,
          leadName,
          leadId: targetLeadId
        })

        actionsExecuted.push('notify_admin')
      }

      // 3. ACTION: Update CRM Stage (crmStageNode or action_crm_stage)
      if (nodeType === 'crmStageNode' || nodeType === 'action_crm_stage') {
        const targetStage = cfg.stage || cfg.pipeline_stage || 'Interested'
        if (latestLead?.id) {
          const existingCf = typeof latestLead.custom_fields === 'string'
            ? (() => { try { return JSON.parse(latestLead.custom_fields) } catch { return {} } })()
            : (latestLead.custom_fields || {})
          const updatedCf = { ...existingCf }

          const leadUpdates: Record<string, any> = { pipeline_stage: targetStage, status: targetStage }
          if (cfg.assignAgent) {
            updatedCf.assigned_to_name = cfg.assignAgent
            if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cfg.assignAgent)) {
              leadUpdates.assigned_to = cfg.assignAgent
            }
          }
          if (cfg.note) {
            updatedCf.flow_note = cfg.note
          }
          leadUpdates.custom_fields = updatedCf

          await supabaseAdmin
            .from('leads')
            .update(leadUpdates)
            .eq('id', latestLead.id)

          actionsExecuted.push(`update_stage:${targetStage}`)
        }
      }

      // 4. ACTION: Notify Admin / Multi-Channel Alert (notifyNode or action_notify_team)
      if (nodeType === 'notifyNode' || nodeType === 'action_notify_team' || nodeType === 'action_notify_admin') {
        const rawTitle = cfg.title || cfg.subject || '🔥 Lead Clicked Interested on WhatsApp Broadcast!'
        const rawBody = cfg.message || cfg.body || 'Prospect {{lead_name}} ({{lead_phone}}) clicked "{{button_title}}" for {{business_name}}! Follow up now.'
        const title = interpolateVariables(rawTitle, variableMap)
        const body = interpolateVariables(rawBody, variableMap)
        const targetLeadId = latestLead?.id
        const targetUrl = targetLeadId ? `/dashboard/crm?leadId=${targetLeadId}` : '/dashboard/crm'

        await sendAdminMultiChannelNotification({
          ownerUserId,
          title,
          body,
          url: targetUrl,
          type: 'lead_interest',
          leadPhone,
          leadName,
          leadId: targetLeadId
        })

        // If channels includes email or recipient is custom email, dispatch email notification
        const channels: string[] = Array.isArray(cfg.channels) ? cfg.channels : (cfg.channels ? [cfg.channels] : [])
        const isEmailStep = channels.includes('email') || cfg.recipient === 'custom' || cfg.customEmail?.includes('@') || cfg.customRecipient?.includes('@')
        if (isEmailStep) {
          let emailTo = cfg.customEmail || cfg.customRecipient || cfg.to || (cfg.recipient === 'custom' ? cfg.customRecipient : '')
          if (emailTo) emailTo = emailTo.trim()
          emailTo = interpolateVariables(emailTo || '', variableMap)
          if (emailTo) {
            const templateNameToReport = resolvedTemplateName || (matchedFlow.templateName) || (matchedFlow.trigger?.templateName) || cfg.templateName || ''
            await sendLeadNotificationEmail({
              to: emailTo,
              subject: title,
              leadName,
              leadPhone,
              businessName: ownerBusinessName,
              templateName: templateNameToReport,
              campaignName: matchedFlow.name,
              buttonClicked: buttonReplyTitle || 'Interested',
              customBody: body,
              crmUrl: `${appUrl}${targetUrl}`,
              bcc: ownerResolvedBcc
            })
            actionsExecuted.push(`notify_email:${emailTo}`)
          }
        }

        actionsExecuted.push('notify_team')
      }

      // 5. ACTION: Custom API / Webhook Integration (customApiNode or action_webhook)
      if (nodeType === 'customApiNode' || nodeType === 'action_webhook' || nodeType === 'custom_webhook') {
        const targetUrl = cfg.url
        const method = (cfg.method || 'POST').toUpperCase()
        if (targetUrl) {
          try {
            const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json' }
            if (Array.isArray(cfg.headers)) {
              cfg.headers.forEach((h: any) => {
                if (h.key && h.value) {
                  reqHeaders[h.key] = interpolateVariables(h.value, variableMap)
                }
              })
            }
            const reqBody = cfg.body 
              ? interpolateVariables(cfg.body, variableMap) 
              : JSON.stringify({
                  lead_id: latestLead?.id,
                  name: leadName,
                  phone: leadPhone,
                  business_name: ownerBusinessName,
                  source: 'whatsapp_automation',
                  timestamp: new Date().toISOString()
                })

            await fetch(targetUrl, {
              method,
              headers: reqHeaders,
              body: method !== 'GET' ? reqBody : undefined
            })
            actionsExecuted.push(`webhook:${method}:${targetUrl.slice(0, 30)}`)
          } catch (apiErr) {
            console.error('[FlowRunner] Error dispatching custom API webhook:', apiErr)
          }
        }
      }

      // 6. ACTION: AI Voice Call (aiCallNode or action_ai_call)
      if (nodeType === 'aiCallNode' || nodeType === 'action_ai_call') {
        if (latestLead?.id) {
          try {
            const { triggerOutboundCall } = await import('@/utils/voice-helper')
            await triggerOutboundCall(supabaseAdmin, latestLead.id, ownerUserId, true)
            actionsExecuted.push('trigger_ai_call')
          } catch (callErr) {
            console.error('[FlowRunner] Error triggering AI voice call:', callErr)
          }
        }
      }

      // 7. ACTION: Add / Manage CRM Tags (tagNode or action_add_tag)
      if (nodeType === 'tagNode' || nodeType === 'action_add_tag') {
        const rawTags = cfg.tags || (cfg.tag ? [cfg.tag] : ['Interested'])
        const tagsToAdd = Array.isArray(rawTags) ? rawTags : [String(rawTags)]
        if (latestLead?.id && tagsToAdd.length > 0) {
          const currentTags = Array.isArray(latestLead.tags) ? latestLead.tags : []
          const merged = Array.from(new Set([...currentTags, ...tagsToAdd]))
          await supabaseAdmin
            .from('leads')
            .update({ tags: merged })
            .eq('id', latestLead.id)

          actionsExecuted.push(`add_tags:${tagsToAdd.join(',')}`)
        }
      }

      // 8. ACTION: Update Custom Field
      if (nodeType === 'action_update_field') {
        const fieldName = cfg.field || cfg.key || 'interested_clicked'
        const fieldValue = cfg.value !== undefined ? cfg.value : true

        if (latestLead?.id) {
          const updatedCustom = {
            // A TEXT column hands back a string: parse it, or `...` writes the characters.
            ...readJsonObject(latestLead.custom_fields),
            [fieldName]: fieldValue,
            interested_at: new Date().toISOString()
          }

          await supabaseAdmin
            .from('leads')
            .update({ custom_fields: updatedCustom })
            .eq('id', latestLead.id)

          actionsExecuted.push(`update_field:${fieldName}`)
        }
      }

      // ── Logic nodes ────────────────────────────────────────────────────
      // Condition / split decide routing during planning (resolveExecutionPlan),
      // so they have no side effect here; recorded so the run log shows the path.
      // 10. ACTION: Schedule a follow-up
      //
      // Deliberately NOT a sleep. The executor caps a delay node at 10 seconds, so a
      // real "call them in 2 hours" cannot be a delayed step. This writes the lead's
      // schedule and lets the follow-up engine do the waiting, which is the same
      // mechanism the agent is told to use.
      if (nodeType === 'action_follow_up' || nodeType === 'followUpNode') {
        try {
          const hours = Number(cfg.after_hours ?? 0)
          const minutes = Number(cfg.after_minutes ?? 0)
          const totalMinutes = (Number.isFinite(hours) ? hours * 60 : 0) + (Number.isFinite(minutes) ? minutes : 0)
          const effective = totalMinutes > 0 ? totalMinutes : 24 * 60

          if (latestLead?.id) {
            const due = new Date(Date.now() + effective * 60_000).toISOString()
            const patch: Record<string, any> = {
              next_action_due_at: due,
              next_followup: due,
            }
            if (cfg.note || cfg.message) patch.followup_note = String(cfg.note || cfg.message).slice(0, 500)

            const { error } = await supabaseAdmin.from('leads').update(patch).eq('id', latestLead.id)
            if (error) {
              // Never swallow it: a silent failure here means the lead is never followed up.
              actionsExecuted.push(`follow_up:error(${String(error.message).slice(0, 60)})`)
            } else {
              actionsExecuted.push(`follow_up:${effective}min`)
            }
          } else {
            actionsExecuted.push('follow_up:skipped(no lead)')
          }
        } catch (err: any) {
          actionsExecuted.push(`follow_up:error(${String(err?.message || err).slice(0, 60)})`)
        }
      }

      // 9. ACTION: Attach a WhatsApp qualification question set
      //
      // This node was declared 'unsupported' while the capability lived in a parallel
      // subsystem (whatsapp_question_flows), which meant any flow using it failed
      // validation and could not be published. It now reads that subsystem's data, so
      // there is one source of questions rather than a second copy.
      //
      // It does not send anything itself: it records which questions are outstanding
      // on the lead, so the next WhatsApp reply asks them and the answers are stored
      // back on the lead. Sending from here would race the message node.
      if (nodeType === 'action_whatsapp_questions' || nodeType === 'questionFlowNode') {
        try {
          const wantedId = cfg.question_flow_id || cfg.flow_id || null
          const ownerId = ownerUserId

          let questionSet: any = null
          if (wantedId) {
            const { data } = await supabaseAdmin
              .from('whatsapp_question_flows')
              .select('id, name, questions')
              .eq('id', wantedId)
              .maybeSingle()
            questionSet = data
          }
          if (!questionSet && ownerId) {
            const { data } = await supabaseAdmin
              .from('whatsapp_question_flows')
              .select('id, name, questions')
              .eq('user_id', ownerId)
              .eq('is_active', true)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle()
            questionSet = data
          }

          const questions = Array.isArray(questionSet?.questions) ? questionSet.questions : []
          if (latestLead?.id && questions.length > 0) {
            const existing = readJsonObject(latestLead.custom_fields)
            const updatedCustom = {
              ...existing,
              pending_qualification: {
                flow_id: questionSet.id,
                flow_name: questionSet.name || null,
                questions,
                answers: existing.pending_qualification?.answers || {},
                started_at: new Date().toISOString(),
              },
            }
            await supabaseAdmin
              .from('leads')
              .update({ custom_fields: updatedCustom })
              .eq('id', latestLead.id)
            actionsExecuted.push(`whatsapp_questions:${questions.length}`)
          } else {
            // Visible in the run log rather than silently doing nothing.
            actionsExecuted.push('whatsapp_questions:skipped(no questions configured)')
          }
        } catch (err: any) {
          actionsExecuted.push(`whatsapp_questions:error(${String(err?.message || err).slice(0, 60)})`)
        }
      }

      if (nodeType === 'action_condition' || nodeType === 'conditionNode' || nodeType === 'action_if_else') {
        actionsExecuted.push('condition:evaluated')
      }

      if (nodeType === 'action_split_traffic' || nodeType === 'splitNode' || nodeType === 'action_ab_split') {
        actionsExecuted.push('split:assigned')
      }

      // Qualify persists the score so it is visible in the CRM and reusable,
      // not just a value inside this traversal.
      if (nodeType === 'action_qualify' || nodeType === 'qualifyNode' || nodeType === 'action_qualification') {
        const score = typeof planCtx.qualificationScore === 'number' ? planCtx.qualificationScore : null
        if (latestLead?.id && score !== null) {
          const cf = typeof latestLead.custom_fields === 'string'
            ? (() => { try { return JSON.parse(latestLead.custom_fields) } catch { return {} } })()
            : (latestLead.custom_fields || {})
          await supabaseAdmin
            .from('leads')
            .update({ custom_fields: { ...cf, qualification_score: score, qualified_at: new Date().toISOString() } })
            .eq('id', latestLead.id)
        }
        actionsExecuted.push(`qualify:${score ?? 'unscored'}`)
      }

      // ── CRM extras ─────────────────────────────────────────────────────
      if (nodeType === 'action_remove_tag') {
        const rawTags = cfg.tags || (cfg.tag ? [cfg.tag] : [])
        const removeTags = (Array.isArray(rawTags) ? rawTags : [String(rawTags)]).map((t: any) => String(t))
        if (latestLead?.id && removeTags.length > 0) {
          const current = Array.isArray(latestLead.tags) ? latestLead.tags : []
          const kept = current.filter((t: string) => !removeTags.includes(t))
          await supabaseAdmin.from('leads').update({ tags: kept }).eq('id', latestLead.id)
          actionsExecuted.push(`remove_tag:${removeTags.join(',')}`)
        }
      }

      if (nodeType === 'action_add_note') {
        const note = interpolateVariables(String(cfg.note || cfg.message || cfg.text || ''), variableMap)
        if (latestLead?.id && note) {
          const existingNotes = String((latestLead as any).notes || '')
          const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
          const merged = `${existingNotes}${existingNotes ? '\n' : ''}[${stamp}] ${note}`.slice(-4000)
          await supabaseAdmin.from('leads').update({ notes: merged }).eq('id', latestLead.id)
          actionsExecuted.push('add_note')
        }
      }

      if (nodeType === 'action_assign_agent' || nodeType === 'assign_agent') {
        // Stored the same way crmStageNode does it; there is no assignee column.
        const agent = String(cfg.agent || cfg.agentName || cfg.assignee || '').trim()
        if (latestLead?.id && agent) {
          const cf = typeof latestLead.custom_fields === 'string'
            ? (() => { try { return JSON.parse(latestLead.custom_fields) } catch { return {} } })()
            : (latestLead.custom_fields || {})
          await supabaseAdmin
            .from('leads')
            .update({ custom_fields: { ...cf, assigned_to_name: agent } })
            .eq('id', latestLead.id)
          actionsExecuted.push(`assign_agent:${agent}`)
        }
      }

      // ── AI agent node ──────────────────────────────────────────────────
      // The canvas renders this as "DeepSeek AI Agent" but the runner had no
      // handler, so it silently did nothing. It now drafts a reply with
      // DeepSeek (or uses a fixed message when configured) and sends it on
      // WhatsApp — which is what the node promises on the canvas.
      if (nodeType === 'aiAgentNode') {
        const staticReply = cfg.message || cfg.reply || cfg.text || ''
        const instruction = String(cfg.instructions || cfg.prompt || cfg.systemPrompt || '').trim()
        let replyText = staticReply ? interpolateVariables(String(staticReply), variableMap) : ''

        if (!replyText && instruction) {
          try {
            const { callDeepSeekWithUsage } = await import('@/utils/external-apis')
            const inbound = (messageText || buttonReplyTitle || '').slice(0, 800)
            const generated = await callDeepSeekWithUsage(
              `Customer message: "${inbound || '(none)'}"\n\nWhat to do: ${interpolateVariables(instruction, variableMap)}`,
              {
                system:
                  `You are the WhatsApp assistant for ${ownerBusinessName}. ` +
                  `Reply in 1-3 short sentences, warm and human, no markdown. ` +
                  `Never invent prices, availability or promises that were not given to you.`,
                maxTokens: 240,
                temperature: 0.6,
                timeoutMs: 20_000,
              }
            )
            replyText = (generated.text || '').trim()
          } catch (genErr: any) {
            console.error('[FlowRunner] aiAgentNode generation failed:', genErr?.message || genErr)
          }
        }

        if (replyText && ownerWaPhoneId && cleanFrom) {
          try {
            const aiRes = await fetch(`https://graph.facebook.com/v20.0/${ownerWaPhoneId}/messages`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerWaToken}` },
              body: JSON.stringify({
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to: cleanFrom,
                type: 'text',
                text: { body: replyText.slice(0, 4000) },
              }),
            })
            if (!aiRes.ok) {
              console.error('[FlowRunner] aiAgentNode send failed:', (await aiRes.text()).slice(0, 300))
            } else {
              actionsExecuted.push('ai_agent_reply')
            }
          } catch (sendErr: any) {
            console.error('[FlowRunner] aiAgentNode send threw:', sendErr?.message || sendErr)
          }
        } else if (!replyText) {
          console.warn('[FlowRunner] aiAgentNode produced no reply text; skipping send')
        }
      }

      // Optional delay between nodes if configured
      if (nodeType === 'action_delay' || nodeType === 'delayNode') {
        const delaySeconds = Math.min(cfg.seconds || (cfg.minutes ? cfg.minutes * 60 : 1), 10)
        await new Promise(resolve => setTimeout(resolve, delaySeconds * 1000))
        actionsExecuted.push(`delay:${delaySeconds}s`)
      }

    } catch (nodeErr) {
      console.error(`[FlowRunner] Error executing node ${nodeType}:`, nodeErr)
    }
  }

  // Increment flow run stats in automations table
  try {
    if (matchedFlowRecordId) {
      const currentStats = matchedFlow.stats || { runs: 0, completed: 0 }
      currentStats.runs = (currentStats.runs || 0) + 1
      currentStats.completed = (currentStats.completed || 0) + 1
      currentStats.lastTriggeredAt = new Date().toISOString()

      await supabaseAdmin
        .from('automations')
        .update({
          stats: JSON.stringify(currentStats)
        })
        .eq('id', matchedFlowRecordId)
    }
  } catch (statsErr) {
    console.error('[FlowRunner] Error updating flow stats:', statsErr)
  }

  console.log(`[FlowRunner] ✅ Completed execution for flow "${matchedFlow.name}". Actions executed:`, actionsExecuted)

  return {
    handled: true,
    flowId: matchedFlowRecordId || undefined,
    flowName: matchedFlow.name,
    actionsExecuted
  }
}
