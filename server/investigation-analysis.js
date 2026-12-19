import { z } from 'zod'
import { Attachment } from './attachments.js'
import { Message, priorities, tags } from './models.js'
import { requestStructuredDraft } from './openrouter.js'
import { cleanTicketText, findTicketQuote, ticketAiContext } from './ticket-ai-context.js'
import { relatedSuggestions } from './incidents.js'
import { findSupportArticles } from './knowledge.js'
import { agentWorkloads, recommendAssignee } from './action-center.js'

const text = (max) => z.string().trim().min(1).max(max)
const topic = z.string().regex(/^[a-z][a-z0-9-]{1,49}$/)
const outcomes = ['NEEDS_INFORMATION', 'INVESTIGATION_REQUIRED', 'SOLUTION_AVAILABLE']
// Use stable information slots so rewording does not create a new question.
const informationType = z.enum([
  'error-message', 'observed-behavior', 'expected-result', 'affected-users', 'environment',
  'application-version', 'browser-version', 'operating-system', 'reproduction', 'timing',
  'file-size', 'file-type', 'affected-input', 'comparison-result', 'prior-attempts', 'business-impact', 'other',
])
const citation = z.strictObject({ source: text(40), quote: text(600) })
const questionReview = {
  outstanding: z.array(z.strictObject({ topic, informationType, question: text(250), asked: citation.nullable() })).max(3),
  answered: z.array(z.strictObject({ topic, informationType, question: text(250), answer: citation })).max(15),
}
const publicDraftSchema = z.strictObject({ ...questionReview, publicSteps: z.array(text(350)).max(3) })
const investigationSchema = z.strictObject({
  outcome: z.enum(outcomes),
  summary: z.array(citation).min(1).max(4),
  facts: z.array(citation).min(1).max(12),
  missing: z.array(text(280)).max(3),
  causes: z.array(text(350)).max(5),
  priority: z.enum(priorities).nullable(),
  category: text(60).nullable(),
  tags: z.array(z.enum(tags)).max(3),
  impact: citation.nullable().optional(),
  publicUpdate: text(700).nullable().optional(),
  nextActions: z.array(text(350)).min(1).max(6),
  troubleshooting: z.array(text(350)).max(8),
  ...questionReview,
  solution: z.strictObject({ cause: citation, steps: z.array(text(350)).min(1).max(3),
    confirmedFix: citation.nullable(), publicFix: citation.nullable() }).nullable(),
})
export const investigationPolicy = 2
const confirmedTypes = ['report', 'requester', 'support', 'verified']

export const normalizeMessage = (body) => cleanTicketText(body)?.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export async function loadInvestigationContext(ticket) {
  const [messages, files, related, workloads] = await Promise.all([
    Message.find({ ticket: ticket._id, $or: [{ visibility: 'public' }, { investigationEvidence: { $in: ['observation', 'verified'] } }] })
      .select('author body visibility +investigationEvidence').sort({ createdAt: 1, _id: 1 }).populate('author', 'role').lean(),
    Attachment.find({ ticket: ticket._id }).select('message kind visibility mime size').sort({ createdAt: 1, _id: 1 }).lean(),
    relatedSuggestions(ticket), agentWorkloads(),
  ])
  const metadata = ({ mime, size }) => ({ type: mime, bytes: size })
  const attachments = Map.groupBy(files.filter(({ message }) => message), ({ message }) => String(message))
  const publicMessages = []
  const observations = []
  const verifiedFindings = []
  const sources = new Map()
  const publicContext = {
    ...ticketAiContext(ticket),
    ticketRevision: ticket.investigationRevision ?? 0,
    conversation: publicMessages,
    attachments: files.filter(({ visibility, kind }) => visibility === 'public' && kind === 'ticket').map(metadata),
  }
  for (const [key, label] of Object.entries({ title: 'Ticket title', description: 'Original report', version: 'Reported software version', reproduction: 'Reported reproduction steps' })) {
    if (publicContext[key]) sources.set(key, { text: publicContext[key], label, type: 'report' })
  }
  for (const message of messages) {
    const body = cleanTicketText(message.body)
    const attached = (attachments.get(String(message._id)) ?? []).map(metadata)
    if (message.visibility === 'public') {
      const role = { agent: 'support', requester: 'requester' }[message.author?.role] ?? 'unknown'
      const source = `public-${publicMessages.length + 1}`
      publicMessages.push({ source, role, text: body, attachments: attached })
      sources.set(source, { text: body, label: role === 'requester' ? 'Requester reply' : 'Support reply', type: role })
    } else if (message.author?.role === 'agent') {
      const verified = message.investigationEvidence === 'verified'
      const entries = verified ? verifiedFindings : observations
      const source = `${verified ? 'verified' : 'observation'}-${entries.length + 1}`
      entries.push({ source, text: body, attachments: attached })
      sources.set(source, { text: body, label: verified ? 'Agent-verified finding' : 'Agent observation', type: verified ? 'verified' : 'observation' })
    }
  }
  publicContext.latestRequesterReply = publicMessages.findLast(({ role }) => role === 'requester') ?? null
  const articles = await findSupportArticles(ticket.title, ticket.description, publicContext.latestRequesterReply?.text)
  publicContext.knowledgeBase = articles.map(({ title, summary, content }) => ({
    title: cleanTicketText(title), summary: cleanTicketText(summary), instructions: cleanTicketText(content)?.slice(0, 1600),
  }))
  const resolution = ticket.status === 'Resolved' ? cleanTicketText(ticket.resolution) : undefined
  if (resolution) sources.set('resolution', { text: resolution, label: 'Recorded resolution', type: 'verified' })
  const internalContext = { status: ticket.status, priority: ticket.priority ?? null, category: cleanTicketText(ticket.category),
    tags: ticket.tags, observations, verifiedFindings, resolution,
    relatedReports: related.map(({ title, reason, status }) => ({ title: cleanTicketText(title), reason, status })) }
  return { publicContext, internalContext, sources, ticket, related, articles, workloads }
}

function ground(citation, sources, types) {
  const source = sources.get(citation?.source)
  if (!source || !types.includes(source.type)) return null
  const quote = findTicketQuote(citation.quote, source.text)
  return quote ? { quote, source: source.label } : null
}

function successfulFix(citation, sources, types) {
  const evidence = ground(citation, sources, types)
  if (!evidence) return null
  if (sources.get(citation.source)?.type === 'verified') return evidence.quote
  const quote = evidence.quote
  return /\b(?:successfully|succeeds?|works? now|resolved|fixed|corrected|working again)\b/i.test(quote) &&
    !/\b(?:smaller files|other files|might|should|if|still fails?|not fixed|verification pending)\b/i.test(quote) ? quote : null
}

function questionKey({ topic, informationType }) {
  return informationType && informationType !== 'other' ? informationType : topic
}

function reviewQuestions(review, previous, { sources, publicContext }, needsInformation) {
  const answered = new Map((previous?.answeredQuestions ?? []).map((item) => [questionKey(item), item]))
  for (const { topic, informationType, question, answer } of review.answered) {
    const evidence = ground(answer, sources, ['report', 'requester'])
    if (evidence) answered.set(questionKey({ topic, informationType }), { topic, informationType, question: cleanTicketText(question), answer: evidence })
  }
  const answeredQuestions = [...answered.values()]
  const answeredTopics = new Set(answeredQuestions.map(({ topic }) => topic))
  const answeredText = new Set(answeredQuestions.map(({ question }) => normalizeMessage(question)))
  const seen = new Set()
  const questions = []
  for (const item of needsInformation ? review.outstanding : []) {
    const { topic, informationType, question, asked } = item
    const key = questionKey(item)
    const prior = previous?.questions?.find((entry) => questionKey(entry) === key || entry.topic === topic)
    const wording = prior?.asked ? prior.question : cleanTicketText(question)
    const normalized = normalizeMessage(wording)
    const historical = (previous?.askedQuestions ?? []).some((entry) => questionKey(entry) === key || entry.topic === topic)
    if (!wording?.endsWith('?') || answered.has(key) || answeredTopics.has(topic) || answeredText.has(normalized) || seen.has(key) || seen.has(normalized)) continue
    seen.add(key)
    seen.add(normalized)
    const alreadyAsked = Boolean(historical || prior?.asked || ground(asked, sources, ['support']) || publicContext.conversation.some((message) =>
      message.role === 'support' && normalizeMessage(message.text)?.includes(normalized)))
    questions.push({ topic, informationType, question: wording, asked: alreadyAsked })
  }
  const askedQuestions = [...new Map([...(previous?.askedQuestions ?? []), ...(previous?.questions ?? []).filter(({ asked }) => asked),
    ...questions.filter(({ asked }) => asked)].map((item) => [questionKey(item), item])).values()]
  return { questions, answeredQuestions, askedQuestions }
}

const publicTypes = ['report', 'requester', 'support']
const cleanList = (items) => items.map(cleanTicketText).filter(Boolean)

function reportSignals(context) {
  const reports = [...context.sources.values()].filter(({ type }) => ['report', 'requester'].includes(type))
  const current = reports.filter(({ type }) => type === 'requester').at(-1)?.text ?? ''
  const narrowed = /\b(?:only (?:me|one|a few)|others (?:can|are able)|(?:everyone|all employees) can (?:now )?(?:sign|log) in)\b/i.test(current)
  const major = !narrowed && reports.findLast(({ text }) =>
    /\b(?:all (?:employees|users|staff)|every(?:one| employee)|company-wide|organization-wide)\b.{0,100}\b(?:unable|cannot|can't|locked out|down|fails?|unavailable)\b/i.test(text))
  return major ? { impact: major.text.slice(0, 600), majorIncident: 'Verify the reported widespread blockage and consider declaring a major incident if confirmed.' } : {}
}

function enrich(context, output) {
  const signals = reportSignals(context)
  const priority = signals.majorIncident && !['P1', 'P2'].includes(output.priority) ? 'P1' : output.priority
  return { ...output, ...signals, priority, relatedTickets: context.related ?? [],
    knowledgeBase: (context.articles ?? []).map(({ _id, title, summary }) => ({ id: String(_id), title, summary })),
    assignee: context.ticket ? recommendAssignee(context.workloads, context.ticket, priority) : null }
}

export function fallbackInvestigation(context, previous) {
  const { publicContext, sources } = context
  const summary = publicContext.description || publicContext.title
  const confirmed = [...sources.values()].filter(({ type }) => ['report', 'requester', 'verified'].includes(type))
    .filter(({ text }) => text).slice(-6).map(({ text, label }) => ({ quote: text.slice(0, 600), source: label }))
  const { majorIncident } = reportSignals(context)
  let nextActions = majorIncident
    ? ['Verify scope with monitoring and another authorized account. Review deployment and authentication logs and contact the on-call team.']
    : ['Review the observed behavior with the latest requester update and check for a matching help article or known issue.']
  const publicEvidence = [...sources.values()].filter(({ type }) => ['report', 'requester'].includes(type))
    .map(({ text }) => text).join('\n')
  const limit = publicEvidence.match(/\b(?:max(?:imum)?(?: file size)?|(?:upload |file size )?limit)\s*(?:of|is|:)?\s*(\d+(?:\.\d+)?)\s*MB\b/i)
  const size = publicEvidence.match(/\b(?:the [\w-]+ file is\s*|(\d+(?:\.\d+)?)\s*MB\s+(?:PDF|file)\b)/i)
  const fileSize = size?.[1] ?? (size && publicEvidence.slice(size.index + size[0].length).match(/^(\d+(?:\.\d+)?)\s*MB\b/i)?.[1])
  const oversize = !majorIncident && limit && Number(fileSize) > Number(limit[1]) && /\bupload\w*\b/i.test(publicEvidence)
  const invoiceGap = !majorIncident && !oversize && /\binvoices?\b/i.test(publicEvidence) && /\bdownload\w*\b/i.test(publicEvidence) &&
    !/\b(?:blank|greyed out|disabled|not found|error (?:message|code|says)|\d{3} error|nothing happens|opens|timeout|timed out)\b/i.test(publicEvidence) &&
    !publicContext.latestRequesterReply
  let outcome = 'INVESTIGATION_REQUIRED'
  let resolution = null
  let publicReply = null
  const questions = []
  const askedQuestions = [...new Map([...(previous?.askedQuestions ?? []),
    ...(previous?.questions ?? []).filter(({ asked }) => asked)].map((item) => [questionKey(item), item])).values()]
  if (invoiceGap) {
    const question = 'What happens when you select Download on the invoice, and what message do you see if one appears?'
    const asked = askedQuestions.some((item) => ['observed-behavior', 'error-message'].includes(item.informationType))
    questions.push({ topic: 'download-behavior', informationType: 'observed-behavior', question, asked })
    outcome = 'NEEDS_INFORMATION'
    nextActions = ['Use the download behavior to choose whether to check invoice access, file generation, or the browser download.']
    if (!asked) publicReply = 'Thanks for reporting the invoice download issue. ' + question
  } else if (oversize) {
    outcome = 'SOLUTION_AVAILABLE'
    nextActions = ['Upload a copy within the reported ' + limit[1] + ' MB limit, then confirm whether the upload succeeds.']
    resolution = 'The reported file exceeds the displayed ' + limit[1] + ' MB upload limit. A copy within the limit is the proposed workaround.'
    publicReply = 'The file exceeds the displayed ' + limit[1] + ' MB upload limit. Please reduce the file size, then try uploading a copy. Let us know if it still fails.'
  }
  return { output: enrich(context, {
    source: 'fallback', outcome, publicOnly: true, summary, confirmed, nextActions,
    troubleshooting: nextActions, priority: oversize ? 'P3' : null, category: oversize ? 'Uploads' : invoiceGap ? 'Billing' : null,
    tags: invoiceGap ? ['billing'] : [], possibleCauses: oversize ? [resolution] : [],
    missing: questions.map(({ question }) => question), questions, askedQuestions,
    answeredQuestions: previous?.answeredQuestions ?? [], publicReply, resolution,
  }) }
}
const questionInstructions = `Review original fields and the complete conversation, including replies that answer questions indirectly or across messages. For every outcome, reconcile previously asked questions under answered using a verbatim requester or original report citation. Use the same informationType for paraphrases of the same request, including prior questions with different topics. Use other only if no defined informationType fits, and reuse the same topic for equivalent questions. For outstanding, propose at most three essential unanswered questions. Cite equivalent questions already asked by support under asked, even if phrased differently. Use null for genuinely new questions. Never solicit credentials or personal data.`

export async function analyzeInvestigation(context, previous, config, isCurrent) {
  const { publicContext, internalContext, sources } = context
  const hasPrivateContext = Boolean(internalContext.observations?.length || internalContext.verifiedFindings?.length ||
    internalContext.resolution || internalContext.relatedReports?.length || (previous && !previous.publicOnly))
  const previousAnalysis = previous ? {
    outcome: previous.outcome, questions: previous.questions, answeredQuestions: previous.answeredQuestions,
    askedQuestions: previous.askedQuestions, confirmed: previous.confirmed, nextActions: previous.nextActions,
  } : null
  const analysisInput = { ...publicContext, ...internalContext, previousAnalysis }
  if (JSON.stringify(analysisInput).length > 100_000) {
    return { issue: 'This conversation exceeds the AI context limit. Continue investigating in the ticket.' }
  }
  const signal = AbortSignal.timeout(45_000)
  const result = await requestStructuredDraft(config, investigationSchema, 'ticket_investigation',
    `Decide what support can do now using all ticket evidence. The current public conversation supersedes assumptions in previous analysis.
Use SOLUTION_AVAILABLE when the evidence explains the cause and supports a concrete, safe corrective action. A requester-reported explicit product restriction is sufficient evidence when it explains the failure and a practical workaround is available. For example, an upload exceeding a stated limit while smaller uploads work supports recommending a file within the limit. Do not wait for version, scope, exact reproduction steps, or an agent verification if the cause and useful action are already supported. Cite the cause verbatim and give actionable steps. A workaround may be recommended before the requester has tried it. Cite confirmedFix or publicFix only if the source explicitly documents a successful fix. Set solution to null for the other outcomes.
Use INVESTIGATION_REQUIRED when an agent can do meaningful troubleshooting and the cause is uncertain. Recommend specific tests and separate hypotheses from facts. For this outcome write a brief, professional publicUpdate that acknowledges the reported issue and describes a reasonable next step based on public evidence. Do not claim that any proposed action has occurred. Set publicUpdate to null for other outcomes.
Use NEEDS_INFORMATION only when an essential gap prevents meaningful progress and the requester can close it. A bare report that an upload fails without the behavior or error can justify asking for the exact error and relevant file details. Use missing and outstanding only for this outcome. Missing incidental details or unspecified priority alone do not justify questions.
${questionInstructions}
Use exact citation source IDs, for example description for the original report and public-1 for the first message. Include a verbatim impact citation if the report identifies who or what is affected. Include important new details in the summary and facts using short verbatim excerpts. Preserve negations and uncertainty. Support replies are evidence only for explicit findings, not advice or speculation. Observations are leads, not evidence. Previous AI output, similar reports, articles and file metadata are not proof. Use articles for applicable troubleshooting only. Suggest priority only with evidence. P1 requires widespread production outage without a workaround, P2 a blocked major workflow or significant production impact, P3 limited impact or a workaround, P4 cosmetic issues, questions or feature requests. Use null when impact is unclear. Suggest up to three applicable tags.`,
    analysisInput, { signal, maxTokens: 4400, isCurrent })
  if (!result.output) return result
  if (!await isCurrent()) return { stale: true }
  const { outcome: proposed, summary, facts, causes, priority, category, tags, nextActions, troubleshooting, solution } = result.output
  const grounded = (entries) => [...new Map(entries.map((entry) => ground(entry, sources, confirmedTypes))
    .filter(Boolean).map((entry) => [entry.quote, entry])).values()]
  const confirmed = grounded(facts)
  const summaryEvidence = grounded(summary)
  const report = ['description', 'title'].map((key) => {
    const source = sources.get(key)
    return source?.text ? { quote: source.text.slice(0, 600), source: source.label } : null
  }).find(Boolean)
  if (report && !confirmed.length) confirmed.push(report)
  if (!summaryEvidence.length) summaryEvidence.push(...confirmed.slice(0, 4))
  if (!summaryEvidence.length) return { issue: 'The AI analysis could not be grounded in this ticket. Continue manually or try again.' }

  const reason = proposed === 'SOLUTION_AVAILABLE' ? ground(solution?.cause, sources, confirmedTypes) : null
  const steps = reason ? cleanList(solution.steps) : []
  const confirmedFix = reason ? successfulFix(solution.confirmedFix, sources, confirmedTypes) : null
  const recommendedSolution = steps.length ? { reason, steps, confirmedFix } : null
  const publicCause = recommendedSolution && ground(solution.cause, sources, publicTypes)?.quote
  const publicFix = recommendedSolution && successfulFix(solution.publicFix, sources, publicTypes)
  const needsInformation = proposed === 'NEEDS_INFORMATION'

  // Run public drafting separately only when the primary input contains agent-only data.
  // This request can see the public conversation, but never agent-only evidence or draft wording.
  let review = result.output
  let publicSteps = steps
  if (hasPrivateContext) {
    review = { answered: result.output.answered, outstanding: [] }
    publicSteps = []
    if (needsInformation || (publicCause && !publicFix)) {
      const draft = await requestStructuredDraft(config, publicDraftSchema, 'ticket_public_draft',
        `${questionInstructions} Use outstanding only when draftMode is clarification and the public evidence leaves a blocking gap. For solution mode return publicSteps only if the public evidence and cited publicCause support useful, safe requester actions. Do not claim that those actions have already worked.`,
        { ...publicContext, draftMode: needsInformation ? 'clarification' : 'solution', publicCause }, { signal, maxTokens: 2000, isCurrent })
      if (!await isCurrent()) return { stale: true }
      if (!draft.output && needsInformation) return draft
      if (draft.output) {
        review = { ...draft.output, answered: [...result.output.answered, ...draft.output.answered] }
        publicSteps = cleanList(draft.output.publicSteps)
      }
    }
  }
  const tracking = reviewQuestions(review, previous, context, needsInformation)
  const outcome = recommendedSolution ? 'SOLUTION_AVAILABLE' : tracking.questions.length ? 'NEEDS_INFORMATION' : 'INVESTIGATION_REQUIRED'
  const newQuestions = tracking.questions.filter(({ asked }) => !asked)
  let publicReply = null
  if (newQuestions.length) publicReply = ['Could you help us with the following?', '', ...newQuestions.map(({ question }) => `- ${question}`)].join('\n')
  if (recommendedSolution) {
    publicReply = publicFix ? `Thanks for the details. This ticket records a successful fix:

${publicFix}`
      : publicCause && publicSteps.length ? ['Thanks for the details. The reported issue is explained by the following:', '', publicCause,
        '', 'Please try the following:', ...publicSteps.map((step, index) => `${index + 1}. ${step}`)].join('\n')
        : 'Thanks for the details. We have identified a way to address the issue and can help you apply it.'
  }
  if (outcome === 'INVESTIGATION_REQUIRED' && proposed === 'INVESTIGATION_REQUIRED' && !publicReply) {
    const update = !hasPrivateContext && cleanTicketText(result.output.publicUpdate)
    publicReply = update || 'Thanks for reporting this. We will review the details you shared and follow up with the next steps.'
  }
  const actions = outcome === proposed ? cleanList(nextActions)
    : needsInformation ? ['Review the requester’s answers and continue troubleshooting using the information already provided.']
      : ['Review the recorded evidence and verify the cause before recommending a fix.']
  const impact = ground(result.output.impact, sources, ['report', 'requester', 'verified'])?.quote
  return { output: enrich(context, {
    source: 'openrouter', impact,
    outcome, summary: summaryEvidence.map(({ quote }) => quote).join('\n'), confirmed,
    missing: outcome === 'NEEDS_INFORMATION' ? tracking.questions.map(({ question }) => question) : [],
    ...tracking, publicOnly: !hasPrivateContext,
    possibleCauses: cleanList(causes), priority, category: cleanTicketText(category), tags: [...new Set(tags)], nextActions: actions,
    troubleshooting: cleanList(troubleshooting), recommendedSolution, publicReply,
    resolution: recommendedSolution ? confirmedFix ?? [reason.quote, '', 'Recommended steps', ...steps.map((step, index) => `${index + 1}. ${step}`)].join('\n').slice(0, 1500) : null,
  }) }
}
