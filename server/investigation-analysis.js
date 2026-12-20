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
export const investigationPolicy = 3
const confirmedTypes = ['report', 'requester', 'support', 'verified']

export const normalizeMessage = (body) => cleanTicketText(body)?.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export async function loadInvestigationContext(ticket) {
  const [messages, files, workloads] = await Promise.all([
    Message.find({ ticket: ticket._id, $or: [{ visibility: 'public' }, { investigationEvidence: { $in: ['observation', 'verified'] } }] })
      .select('author body visibility +investigationEvidence').sort({ createdAt: 1, _id: 1 }).populate('author', 'role').lean(),
    Attachment.find({ ticket: ticket._id }).select('message kind visibility mime size').sort({ createdAt: 1, _id: 1 }).lean(),
    agentWorkloads(),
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
  const [articles, related] = await Promise.all([
    findSupportArticles(ticket.title, ticket.description, publicContext.latestRequesterReply?.text),
    relatedSuggestions(ticket, publicContext.latestRequesterReply?.text),
  ])
  publicContext.knowledgeBase = articles.map(({ title, summary, content }) => ({
    title: cleanTicketText(title), summary: cleanTicketText(summary), instructions: cleanTicketText(content)?.slice(0, 1600),
  }))
  const resolution = ticket.status === 'Resolved' ? cleanTicketText(ticket.resolution) : undefined
  if (resolution) sources.set('resolution', { text: resolution, label: 'Recorded resolution', type: 'verified' })
  const assignedWorkload = workloads.find(({ _id }) => _id === String(ticket.assignee ?? ''))
  const internalContext = { status: ticket.status, incidentLinked: Boolean(ticket.incident),
    workload: { agents: workloads.length, assigned: assignedWorkload ? { active: assignedWorkload.active, critical: assignedWorkload.critical } : null }, priority: ticket.priority ?? null, category: cleanTicketText(ticket.category),
    tags: ticket.tags, observations, verifiedFindings, resolution,
    relatedReports: related.slice(0, 4).map(({ title, reason, status }) => ({ title: cleanTicketText(title), reason, status })) }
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
  const quote = evidence.quote
  return /\b(?:successfully|succeeds?|works? now|resolved|fixed|corrected|working again|tests? pass(?:ed)?)\b/i.test(quote) &&
    !/\b(?:smaller files|other files|might|should|if|still fails?|not fixed|verification pending|not (?:yet )?verified|needs? verification)\b/i.test(quote) ? quote : null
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
  const directAnswers = {
    'file-size': /\b\d+(?:\.\d+)?\s*(?:bytes?|[kmg]i?b)\b/i,
    'file-type': /\b(?:pdf|docx|xlsx|csv|png|jpe?g|zip)\b/i,
    'error-message': /\b(?:HTTP\s+[45]\d{2}|error (?:message|code)\s*[:=]\s*\S+|no error message)\b/i,
    'affected-users': /\b(?:\d+|one|two|three|several|all) (?:employees|users|staff)\b/i,
  }
  for (const item of [...(previous?.questions ?? []), ...review.outstanding]) {
    const key = questionKey(item)
    if (answered.has(key) || !directAnswers[key]) continue
    const match = [...sources.values()].findLast(({ type, text }) =>
      ['report', 'requester'].includes(type) && directAnswers[key].test(text ?? ''))
    if (match) answered.set(key, { topic: item.topic, informationType: item.informationType,
      question: cleanTicketText(item.question), answer: { quote: match.text.slice(0, 600), source: match.label } })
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
const cleanList = (items) => [...new Set(items.map(cleanTicketText).filter(Boolean))]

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
  const upload = /\bupload\w*\b/i.test(publicEvidence)
  const download = /\bdownload\w*\b/i.test(publicEvidence)
  const invoice = /\binvoices?\b/i.test(publicEvidence)
  const payloadLimit = upload && /\b413\b|\b(?:request|payload)(?: entity)? too large\b/i.test(publicEvidence)
  const blankDocument = download && /\b(?:blank|empty|zero.byte)\b/i.test(publicEvidence)
  const hasBehavior = /\b(?:blank|disabled|not found|error (?:message|code|says)|\d{3}|nothing happens|opens|times? out|timeout|succeeds?|successfully)\b/i.test(publicEvidence)
  let outcome = 'INVESTIGATION_REQUIRED'
  let resolution = null
  let publicReply = null
  let possibleCauses = []
  let troubleshooting = []
  const questions = []
  const askedQuestions = [...new Map([...(previous?.askedQuestions ?? []),
    ...(previous?.questions ?? []).filter(({ asked }) => asked)].map((item) => [questionKey(item), item])).values()]
  function ask(informationType, question) {
    if (previous?.answeredQuestions?.some((item) => questionKey(item) === informationType)) return
    const asked = askedQuestions.some((item) => questionKey(item) === informationType) ||
      publicContext.conversation.some(({ role, text }) => role === 'support' && normalizeMessage(text)?.includes(normalizeMessage(question)))
    questions.push({ topic: informationType, informationType, question, asked })
  }
  if (!majorIncident && oversize) {
    outcome = 'SOLUTION_AVAILABLE'
    nextActions = ['Try a copy within the reported ' + limit[1] + ' MB upload limit, then confirm whether it succeeds.']
    publicReply = 'The reported size exceeds the displayed ' + limit[1] + ' MB limit. Please try a smaller copy and let us know whether it uploads.'
  } else if (!majorIncident && payloadLimit) {
    possibleCauses = ['A gateway, proxy, or application request-body limit may be rejecting the upload.']
    nextActions = ['Reproduce with permitted test files on both sides of the reported size boundary.']
    troubleshooting = ['Compare the status and request IDs at the gateway and application. Identify which layer returns HTTP 413.',
      'Compare the configured body-size limits and verify a corrected configuration in a test environment.']
    publicReply = 'Thanks for sharing the HTTP 413 error and size comparison. We will check where the larger upload is being rejected.'
  } else if (!majorIncident && blankDocument) {
    possibleCauses = ['The export may be generating an empty document or sending an incomplete PDF response.']
    nextActions = ['Reproduce the export with a test record and compare the generated PDF with the downloaded response.']
    troubleshooting = ['Check the export job for rendering errors and confirm that the source data reaches the template.',
      'Compare the generated and downloaded file sizes, page counts, and PDF response headers.']
    publicReply = 'Thanks for confirming that the PDF is blank. We will check the export and download path.'
  } else if (!majorIncident && (upload || download) && !hasBehavior) {
    ask('observed-behavior', 'What happens when you try the ' + (upload ? 'upload' : 'download') + ', and what error do you see, if any?')
    if (upload && !/\b\d+(?:\.\d+)?\s*(?:mb|kb|gb)\b/i.test(publicEvidence)) ask('file-size', 'How large is the file, and does a smaller file work?')
    if (questions.length) {
      outcome = 'NEEDS_INFORMATION'
      nextActions = ['Use the reported behavior to narrow down the failing step.']
      const newQuestions = questions.filter(({ asked }) => !asked)
      if (newQuestions.length) publicReply = ['Could you help us with the following?', ...newQuestions.map(({ question }) => '- ' + question)].join('\n')
    }
  }
  const verified = [...sources.values()].filter(({ type, text }) => type === 'verified' &&
    /\b(?:successfully|test(?:s)? passed|works? now|working again)\b/i.test(text) &&
    !/\b(?:still fails?|not verified|verification pending)\b/i.test(text))
  const confirmation = [...sources.values()].findLast(({ type, text }) => type === 'requester' &&
    /\b(?:works? now|working again|resolved|fixed|successfully)\b/i.test(text) &&
    !/\b(?:smaller|still fails?|not fixed|if|might)\b/i.test(text))
  if (verified.length && confirmation) {
    outcome = 'SOLUTION_AVAILABLE'
    resolution = [verified.at(-1).text, 'Requester confirmation', confirmation.text].join('\n').slice(0, 1500)
    nextActions = ['Review the verified finding and requester confirmation before resolving the ticket.']
    questions.length = 0
    troubleshooting = []
    possibleCauses = []
    publicReply = 'Thanks for confirming that the issue is resolved.'
  }
  const affected = publicEvidence.match(/[^.!?\n]*\b(?:\d+|two|three|four|five|multiple|several) (?:employees|users|staff)\b[^.!?\n]*/i)?.[0]?.trim()
  return { output: enrich(context, {
    source: 'fallback', outcome, publicOnly: !verified.length, summary, confirmed, nextActions, impact: affected,
    troubleshooting, priority: outcome === 'NEEDS_INFORMATION' ? null : upload || invoice ? 'P3' : null,
    category: upload ? 'Uploads' : invoice ? 'Billing' : null, tags: invoice ? ['billing'] : upload ? ['data'] : [], possibleCauses,
    missing: questions.map(({ question }) => question), questions, askedQuestions,
    answeredQuestions: previous?.answeredQuestions ?? [], publicReply, resolution,
  }) }
}

const questionInstructions = `Review original fields and the complete conversation, including replies that answer questions indirectly or across messages. For every outcome, reconcile previously asked questions under answered using a verbatim requester or original report citation. Use the same informationType for paraphrases of the same request, including prior questions with different topics. Use other only if no defined informationType fits, and reuse the same topic for equivalent questions. For outstanding, propose at most three essential unanswered questions. Cite equivalent questions already asked by support under asked, even if phrased differently. Use null for genuinely new questions. Never solicit credentials or personal data.`

export async function analyzeInvestigation(context, previous, config, isCurrent, cancellation) {
  const { publicContext, internalContext, sources } = context
  const hasPrivateContext = Boolean(internalContext.observations?.length || internalContext.verifiedFindings?.length ||
    internalContext.resolution || internalContext.relatedReports?.length || (previous && !previous.publicOnly))
  const previousAnalysis = previous ? {
    outcome: previous.outcome, questions: previous.questions, answeredQuestions: previous.answeredQuestions,
    askedQuestions: previous.askedQuestions, confirmed: previous.confirmed, nextActions: previous.nextActions,
  } : null
  const compact = (entries = [], count = 12) => entries.slice(-count).map((entry) =>
    ({ ...entry, text: entry.text?.slice(-1400) }))
  const publicInput = { ...publicContext, conversation: compact(publicContext.conversation),
    latestRequesterReply: publicContext.latestRequesterReply && compact([publicContext.latestRequesterReply])[0] }
  const analysisInput = { ...publicInput, ...internalContext, observations: compact(internalContext.observations, 4),
    verifiedFindings: compact(internalContext.verifiedFindings, 6), previousAnalysis }
  const deadline = AbortSignal.timeout(48_000)
  const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline
  const result = await requestStructuredDraft(config, investigationSchema, 'ticket_investigation',
    `Decide what support can do now using all ticket evidence. The current public conversation supersedes assumptions in previous analysis.
Use SOLUTION_AVAILABLE when the evidence explains the cause and supports a concrete, safe corrective action. A requester-reported explicit product restriction is sufficient evidence when it explains the failure and a practical workaround is available. For example, an upload exceeding a stated limit while smaller uploads work supports recommending a file within the limit. Do not wait for version, scope, exact reproduction steps, or an agent verification if the cause and useful action are already supported. Cite the cause verbatim and give actionable steps. A workaround may be recommended before the requester has tried it. Cite confirmedFix or publicFix only if the source explicitly documents a successful fix. Set solution to null for the other outcomes.
Use INVESTIGATION_REQUIRED when an agent can do meaningful troubleshooting and the cause is uncertain. Recommend specific tests and separate hypotheses from facts. For this outcome write a brief, professional publicUpdate that acknowledges the reported issue and describes a reasonable next step based on public evidence. Do not claim that any proposed action has occurred. Set publicUpdate to null for other outcomes.
Use NEEDS_INFORMATION only when an essential gap prevents meaningful progress and the requester can close it. A bare report that an upload fails without the behavior or error can justify asking for the exact error and relevant file details. Use missing and outstanding only for this outcome. Missing incidental details or unspecified priority alone do not justify questions.
${questionInstructions}
Use exact citation source IDs, for example description for the original report and public-1 for the first message. Include a verbatim impact citation if the report identifies who or what is affected. Use one or two short excerpts for the summary and up to five distinct facts. Include important new evidence. Keep recommendations concise. Preserve negations and uncertainty. Support replies are evidence only for explicit findings, not advice or speculation. Observations are leads, not evidence. Previous AI output, similar reports, articles and file metadata are not proof. Use articles for applicable troubleshooting only. Suggest priority only with evidence. P1 requires widespread production outage without a workaround, P2 a blocked major workflow or significant production impact, P3 limited impact or a workaround, P4 cosmetic issues, questions or feature requests. Use null when impact is unclear. Suggest up to three applicable tags.`,
    analysisInput, { signal, maxTokens: 3200, isCurrent })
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
    if (!signal.aborted && (needsInformation || (publicCause && !publicFix))) {
      const draft = await requestStructuredDraft(config, publicDraftSchema, 'ticket_public_draft',
        `${questionInstructions} Use outstanding only when draftMode is clarification and the public evidence leaves a blocking gap. For solution mode return publicSteps only if the public evidence and cited publicCause support useful, safe requester actions. Do not claim that those actions have already worked.`,
        { ...publicInput, draftMode: needsInformation ? 'clarification' : 'solution', publicCause }, { signal, maxTokens: 1400, maxAttempts: 1, isCurrent })
      if (!await isCurrent()) return { stale: true }
      if (!draft.output && needsInformation) {
        const fallback = fallbackInvestigation(context, previous).output
        review.outstanding = fallback.questions.map((question) => ({ ...question, asked: null }))
      }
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
    resolution: confirmedFix ? [...new Set([reason.quote, confirmedFix,
      successfulFix(solution.publicFix, sources, ['requester'])])].filter(Boolean).join('\n').slice(0, 1500) : null,
  }) }
}
