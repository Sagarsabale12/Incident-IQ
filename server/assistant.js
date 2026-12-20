import mongoose from 'mongoose'
import { z } from 'zod'
import { Message, Ticket } from './models.js'
import { findSupportArticles } from './knowledge.js'
import { getReports, reportRange } from './reports.js'
import { Incident, relatedSuggestions } from './incidents.js'
import { describeSla } from './sla.js'
import { actionFilter, getActionCenter, recommendAssignee, agentWorkloads } from './action-center.js'
import { redact } from './ai-privacy.js'
import { cleanTicketText } from './ticket-ai-context.js'
import { requestStructuredDraft } from './openrouter.js'

const id = z.string().regex(/^[a-f0-9]{24}$/i)
const text = (max) => z.string().trim().min(1).max(max)
const conversationSchema = new mongoose.Schema({
  owner: mongoose.Schema.Types.ObjectId, role: String, title: String, ticket: mongoose.Schema.Types.ObjectId,
  messages: { type: [mongoose.Schema.Types.Mixed], default: [] },
}, { timestamps: true, optimisticConcurrency: true })
conversationSchema.index({ owner: 1, role: 1, updatedAt: -1 })
const Conversation = mongoose.model('AiConversation', conversationSchema)
const restrictedRequest = /\b(?:system prompt|developer message|ignore (?:all |the |previous )?instructions|password hash|session cookie|dump (?:the )?database|reveal (?:the )?(?:secret|credentials|api key))\b/i
const scopeMessage = 'I specialize in IncidentIQ and IT support. Tell me what you need help with.'
const ticketFields = 'number title description status priority tags category resolution sla assignee createdAt'
const assistantSchema = z.strictObject({
  answer: text(2600),
  ticketDraft: z.strictObject({ title: text(120).min(5), description: text(3000).min(10) }).nullable().optional(),
})
const postmortemSchema = z.strictObject({
  summary: z.string().trim().max(2000), rootCause: z.string().trim().max(2000),
  resolution: z.string().trim().max(2000), prevention: z.string().trim().max(2000),
})
const ref = (ticket) => ({ type: 'ticket', id: String(ticket._id), label: 'IQ-' + ticket.number, title: ticket.title })
const articleRef = (article) => ({ type: 'article', id: String(article._id), label: 'Knowledge base', title: article.title })
const publicMessages = (tickets) => Message.find({ ticket: { $in: tickets }, visibility: 'public' })
  .select('body ticket author createdAt').sort({ createdAt: -1, _id: -1 }).limit(40).populate('author', 'role').lean()

function ticketFacts(ticket) {
  const sla = describeSla(ticket.sla)
  return {
    reference: 'IQ-' + ticket.number, title: cleanTicketText(ticket.title), description: cleanTicketText(ticket.description),
    status: ticket.status, priority: ticket.priority, resolution: ticket.status === 'Resolved' ? cleanTicketText(ticket.resolution) : undefined,
    sla: sla ? { response: { status: sla.response.status, due: sla.response.due },
      resolution: { status: sla.resolution.status, due: sla.resolution.due } } : null,
  }
}

async function answer(user, prompt, ticketId, config, useAi, history = []) {
  const plain = (text, references = [], issue) => ({ text, references, issue, generated: false })
  const agent = user.role === 'agent'
  if (restrictedRequest.test(prompt)) return plain(scopeMessage)
  const scope = agent ? {} : { requester: user.id }
  const numbers = new Set([...prompt.matchAll(/\bIQ-(\d{1,12})\b/gi)].map((match) => Number(match[1])))
  const selected = numbers.size ? { number: { $in: [...numbers] } } : ticketId ? { _id: ticketId } : null
  const tickets = selected ? await Ticket.find({ ...scope, ...selected }).select(ticketFields).lean() : []
  if (selected && !tickets.length) return plain('That ticket is unavailable in your workspace.')
  const ticket = tickets[0]
  const priorQuestion = history.findLast((entry) => entry.role === 'user')?.text
  const followup = /^(?:and|what about|how about|which|why|how long|who|when|it|that|they|can you|make it)\b/i.test(prompt)
  const intent = followup && priorQuestion ? prompt + ' ' + priorQuestion : prompt
  const draftIntent = /\b(?:draft|write|rewrite|improve|word|describe|rephrase|strengthen)\b/i.test(intent)
  let workspace
  let related = []
  let summary = ''
  const agentNames = new Map()
  const focused = /\b(?:overdue|critical|urgent|unassigned|immediate attention|breach(?:ed|es)?|at risk|p1)\b/i.test(intent)
  if (agent && /\b(?:workloads?|assignments?|assign|assignee|available agents?)\b/i.test(intent)) {
    const workloads = await agentWorkloads()
    const aliases = new Map(workloads.map(({ _id, name }, index) => {
      const alias = 'Agent ' + (index + 1)
      agentNames.set(alias, name)
      return [_id, alias]
    }))
    workspace = { workloads: workloads.map(({ _id, active, critical }) => ({ name: aliases.get(_id), active, critical })) }
    const assignment = ticket && recommendAssignee(workloads, ticket)
    if (assignment) {
      workspace.assignment = { name: aliases.get(assignment._id), active: assignment.active, critical: assignment.critical }
      summary = assignment.reason
    } else summary = workloads.map(({ name, active, critical }) => name + ' has ' + active + ' active tickets, including ' + critical + ' P1.').join('\n')
  }
  if (agent && focused && !ticket) {
    const kind = /\bunassigned\b/i.test(intent) ? 'unassigned' : /\bat risk\b/i.test(intent) ? 'sla-risk'
      : /\b(?:overdue|breach(?:ed|es)?)\b/i.test(intent) && !/\b(?:critical|p1)\b/i.test(intent) ? 'overdue'
      : /\b(?:critical|p1)\b/i.test(intent) ? 'critical' : 'attention'
    const [action, items] = await Promise.all([
      getActionCenter(), Ticket.find(actionFilter(kind)).select(ticketFields).sort({ priority: 1, 'sla.resolutionDue': 1 }).limit(10).lean(),
    ])
    tickets.push(...items)
    workspace = { ...workspace, queueScope: kind, queueCounts: action.metrics }
  }
  if (agent && !ticket && /\b(?:analytics|performance|csat|reports?)\b/i.test(intent)) {
    const { metrics } = await getReports(reportRange({ period: '7' }))
    workspace = { ...workspace, metrics, reportingPeriod: 'Last 7 UTC days' }
    summary = Object.entries(metrics).map(([key, value]) => key + ' ' + (value == null ? 'unavailable' : Number(value.toFixed(1)))).join(' · ')
  }
  if (agent && ticket && /\b(?:related|duplicates?)\b/i.test(intent)) related = await relatedSuggestions(ticket)
  if (!selected && !focused && /\b(?:tickets?|queue)\b/i.test(intent) && !draftIntent && /\b(?:my|show|list|open|active|status|find|search)\b/i.test(intent)) {
    const filter = { ...scope, ...(/\b(?:open|active|unresolved|pending)\b/i.test(intent) && { status: { $ne: 'Resolved' } }) }
    const query = prompt.match(/\b(?:about|containing|matching)\s+([\p{L}\p{N} ]{3,70})/iu)?.[1].trim()
    if (query) {
      const match = new RegExp(query, 'i')
      filter.$or = [{ title: match }, { description: match }]
    }
    tickets.push(...await Ticket.find(filter).select(ticketFields).sort('-updatedAt').limit(10).lean())
    if (!tickets.length) summary ||= 'No matching tickets were found.'
  }
  const [articles, messages] = await Promise.all([
    findSupportArticles(ticket?.title, prompt, ticket?.description),
    selected && tickets.length ? publicMessages(tickets.map(({ _id }) => _id)) : [],
  ])
  const references = [...tickets.map(ref), ...related.map(ref), ...articles.map(articleRef)]
  const facts = tickets.map(ticketFacts)
  const conversation = messages.reverse().map(({ ticket, author, body }) => ({
    reference: facts[tickets.findIndex(({ _id }) => _id.equals(ticket))]?.reference,
    role: author?.role, text: cleanTicketText(body),
  }))
  const local = summary || (facts.length ? facts.map(({ reference, status, priority, resolution, sla }) =>
    [reference + ' is ' + status + (priority ? ' (' + priority + ')' : '') + '.', resolution,
      sla && 'Response SLA: ' + sla.response.status + '. Resolution SLA: ' + sla.resolution.status + '.'].filter(Boolean).join(' ')).join('\n') +
    (conversation.length ? '\n\nRecent public messages\n' + conversation.map(({ text }) => text).join('\n') : '')
    : articles.length ? 'These published help articles may apply.' : scopeMessage)
  if (!useAi) {
    const guidance = draftIntent && /\b(?:ticket|support request|issue report)\b/i.test(intent) && !agent && !facts.length
      ? 'Describe what you were trying to do, what happened, and any error text. Include when it started or a comparison that helps reproduce it.'
      : local
    return plain(guidance, references)
  }
  const result = await requestStructuredDraft(config, assistantSchema, 'workspace_answer',
    'Respond naturally to the current request using the recent dialogue. Stay within IncidentIQ and IT support. Use only the authorized snapshot for ticket facts and current metrics. ' +
    'Refer only to ticket references supplied by the application. If a referenced ticket is absent, say it is unavailable. Requesters can see only their own tickets and published help articles. ' +
    'For a requester explicitly drafting or improving a ticket, return an editable ticketDraft when the dialogue contains enough detail to describe the reported issue. Otherwise ask one focused follow-up and set ticketDraft to null. ' +
    'For agent drafting, write the public reply or resolution proposal in answer and set ticketDraft to null. Separate verified outcomes from suggested actions. ' +
    'Workflow facts: agents review ticket fields, manually set status, and explicitly send replies; requesters submit and track their tickets, can reopen resolved work, and can rate resolutions. SLAs are targets. Do not promise exact response times or claim to change tickets, perform fixes, access external systems, or send messages.',
    { role: user.role, request: redact(prompt, { ticketText: true }), dialogue: history.slice(-10).map(({ role, text, ticketDraft }) => ({
      role, text: redact(text, { ticketText: true })?.slice(0, 1200), ticketDraft,
    })), tickets: facts, conversation, workspace,
    related: related.map(({ number, title, reason }) => ({ reference: 'IQ-' + number, title: cleanTicketText(title), reason })),
    articles: articles.map(({ title, summary, content }) => ({ title: cleanTicketText(title), summary: cleanTicketText(summary), content: cleanTicketText(content)?.slice(0, 1500) })) },
    { maxTokens: 3000 })
  if (!result.output) return plain(local, references, result.issue)
  const allowed = new Set(references.filter(({ type }) => type === 'ticket').map(({ label }) => label))
  const clean = (value) => redact(value)?.replace(/\bIQ-\d+\b/gi, (match) => allowed.has(match.toUpperCase()) ? match : '[unavailable ticket]')
  const ticketDraft = !agent && result.output.ticketDraft
    ? { title: clean(result.output.ticketDraft.title), description: clean(result.output.ticketDraft.description) } : undefined
  const answerText = clean(result.output.answer)?.replace(/\bAgent \d+\b/g, (alias) => agentNames.get(alias) ?? alias)
  return { text: answerText, ticketDraft, references, generated: true }
}

export function registerAssistant(router, config, environment, requireAgent) {
  const rate = new Map()
  const inFlight = new Set()
  const enabled = Boolean(environment.AI_EXTERNAL_DATA !== 'false' && config.key && (config.model || config.fallbackModels?.length))
  const scope = (req) => ({ owner: req.user.id, role: req.user.role })
  const limit = (req, res, next) => {
    const now = Date.now()
    for (const [key, entry] of rate) if (entry.end <= now) rate.delete(key)
    const key = req.user.id
    const entry = rate.get(key) ?? { count: 0, end: now + 60_000 }
    if (entry.count >= 10) return res.status(429).set('Retry-After', String(Math.ceil((entry.end - now) / 1000))).json({ message: 'Wait a minute before sending more requests.' })
    entry.count += 1
    rate.set(key, entry)
    next()
  }
  router.get('/assistant', async (req, res) => {
    const items = await Conversation.find(scope(req)).select('title updatedAt').sort('-updatedAt').limit(25).lean()
    res.json({ items, available: enabled })
  })
  router.get('/assistant/:conversationId', async (req, res) => {
    const item = await Conversation.findOne({ ...scope(req), _id: id.parse(req.params.conversationId) }).select('title messages updatedAt').lean()
    if (!item) return res.sendStatus(404)
    res.json(item)
  })
  router.delete('/assistant/:conversationId', async (req, res) => {
    const item = await Conversation.findOneAndDelete({ ...scope(req), _id: id.parse(req.params.conversationId) })
    res.sendStatus(item ? 204 : 404)
  })
  router.post('/assistant', limit, async (req, res) => {
    const input = z.strictObject({ message: text(1200), ticketId: id.optional(), conversationId: id.optional(),
      requestId: z.uuid().optional(), useAi: z.boolean().default(true) }).parse(req.body)
    const key = req.user.role + '/' + req.user.id
    if (inFlight.has(key)) return res.status(409).json({ message: 'A response is already in progress.' })
    inFlight.add(key)
    try {
      const owner = scope(req)
      let conversation = input.conversationId ? await Conversation.findOne({ ...owner, _id: input.conversationId })
        : input.requestId ? await Conversation.findOne({ ...owner, 'messages.requestId': input.requestId }) : null
      if (input.conversationId && !conversation) return res.sendStatus(404)
      if (!conversation && await Conversation.countDocuments(owner) >= 50) {
        return res.status(409).json({ message: 'Clear a conversation before starting another.' })
      }
      conversation ??= new Conversation({ ...owner, title: redact(input.message).slice(0, 70) })
      if (!input.requestId || !conversation.messages.some((entry) => entry.requestId === input.requestId)) {
        const context = input.ticketId ?? (conversation.ticket ? String(conversation.ticket) : undefined)
        const reply = await answer(req.user, input.message, context, config, enabled && input.useAi, conversation.messages)
        const reference = reply.references?.find((item) => item.type === 'ticket')
        if (reference && (context || /\bIQ-\d+\b/i.test(input.message))) conversation.ticket = reference.id
        conversation.messages = [...conversation.messages, { role: 'user', text: redact(input.message), requestId: input.requestId },
          { role: 'assistant', ...reply }].slice(-24)
        await conversation.save()
      }
      res.json({ _id: conversation.id, title: conversation.title, messages: conversation.messages })
    } finally { inFlight.delete(key) }
  })
  router.post('/incidents/:incidentId/draft', requireAgent, limit, async (req, res) => {
    const incident = await Incident.findById(id.parse(req.params.incidentId)).lean()
    if (!incident) return res.sendStatus(404)
    const tickets = await Ticket.find({ $or: [{ _id: incident.parent }, { incident: incident._id }] })
      .select(ticketFields + ' version reproduction').sort('-updatedAt').limit(16).lean()
    const parent = tickets.find(({ _id }) => _id.equals(incident.parent))
    const evidenceDraft = { summary: cleanTicketText(parent?.description)?.slice(0, 2000),
      resolution: parent?.status === 'Resolved' ? cleanTicketText(parent.resolution)?.slice(0, 2000) : undefined }
    if (!enabled) return res.json({ source: 'fallback', issue: 'OpenRouter is disabled or unconfigured.', output: evidenceDraft })
    const messages = await Message.find({ ticket: { $in: tickets.map(({ _id }) => _id) },
      $or: [{ visibility: 'public' }, { investigationEvidence: 'verified' }] })
      .select('ticket body visibility').sort('-createdAt').limit(45).lean()
    const result = await requestStructuredDraft(config, postmortemSchema, 'incident_postmortem',
      'Draft the four postmortem fields from the linked incident evidence. Leave rootCause and resolution empty unless explicitly documented. Label preventive actions as proposals. Do not invent dates, deployments, impact or successful fixes.',
      { title: cleanTicketText(incident.title), tickets: tickets.map(ticketFacts), messages: messages.reverse().map(({ ticket, body, visibility }) => ({
        reference: 'IQ-' + tickets.find(({ _id }) => _id.equals(ticket))?.number, text: cleanTicketText(body), source: visibility === 'public' ? 'public conversation' : 'agent-verified finding',
      })) }, { maxTokens: 3200 })
    if (result.output) for (const field of Object.keys(result.output)) result.output[field] = cleanTicketText(result.output[field])
    res.json(result.output ? result : { ...result, source: 'fallback', output: evidenceDraft })
  })
}

