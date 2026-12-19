import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { InvestigationHistory, Message, Ticket } from './models.js'
import { analyzeInvestigation, fallbackInvestigation, investigationPolicy, loadInvestigationContext, normalizeMessage } from './investigation-analysis.js'
import { notify } from './notifications.js'

const noTimestamps = { timestamps: false }
const privateFields = '+investigationRevision +investigation.current +investigation.dueAt +investigation.leaseUntil +investigation.attempts +investigation.issue'
const revision = (ticket) => ticket.investigationRevision ?? 0
const versionMatch = (ticket) => ({ investigationRevision: revision(ticket) || { $in: [null, 0] } })
const hasCurrentOutcome = (ticket) => ticket.investigation?.current?.revision === revision(ticket) && ticket.investigation.current.policy === investigationPolicy
const failureMessage = 'AI investigation is temporarily unavailable. You can continue manually.'
const draftConflict = () => Object.assign(new Error('This AI draft is out of date. Review the latest ticket information before using it.'), { status: 409 })
const noActiveWrites = () => ({ 'investigation.writes': { $not: { $elemMatch: { expiresAt: { $gt: new Date() } } } } })

export const analysisRevision = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().nonnegative()).optional()

export function requireCurrentAnalysis(ticket, expected, { reviewed = false } = {}) {
  if (expected === undefined) return
  if (revision(ticket) !== expected || (reviewed && !hasCurrentOutcome(ticket))) throw draftConflict()
  // Include the reviewed investigation version in agent field updates as well as normal optimistic concurrency.
  ticket.$where = { ...versionMatch(ticket), ...noActiveWrites() }
}

export function createInvestigations(config, environment, { debounceMs = 2000, cooldownMs = 20_000 } = {}) {
  const enabled = Boolean(environment.AI_EXTERNAL_DATA !== 'false' && config.key && config.model)
  const starts = []
  let timer
  let wakeAt = Infinity
  let running = false

  function wake(delay = 0) {
    if (Date.now() + delay >= wakeAt) return
    clearTimeout(timer)
    wakeAt = Date.now() + delay
    timer = setTimeout(() => {
      wakeAt = Infinity
      if (!running) void pump()
    }, delay)
    timer.unref()
  }

  function start() {
    wake()
    setInterval(wake, 5000).unref()
  }

  // Messages and attachment metadata live outside the ticket document. Fence their writes
  // with a ticket version before saving them so the worker cannot commit an intermediate snapshot.
  async function writeContext(ticket, { refresh, expected, carry }, persist) {
    const filter = { _id: ticket._id, ...(expected !== undefined && { ...versionMatch(ticket), ...noActiveWrites() }) }
    const token = randomUUID()
    const update = { $inc: { investigationRevision: 1 }, $unset: { 'investigation.issue': '' },
      $push: { 'investigation.writes': { token, expiresAt: new Date(Date.now() + 120_000) } } }
    const queued = refresh && ticket.status !== 'Resolved'
    if (queued) update.$max = { 'investigation.dueAt': new Date(Date.now() + debounceMs) }
    if (!(await Ticket.updateOne(filter, update, noTimestamps)).matchedCount) throw draftConflict()
    try {
      const saved = await persist()
      if (carry) await Ticket.updateOne({ _id: ticket._id, investigationRevision: expected + 1 },
        { $set: { 'investigation.current': carry } }, noTimestamps)
      return saved
    } finally {
      const finish = { $pull: { 'investigation.writes': { $or: [{ token }, { expiresAt: { $lte: new Date() } }] } } }
      if (queued) finish.$max = { 'investigation.dueAt': new Date(Date.now() + debounceMs) }
      await Ticket.updateOne({ _id: ticket._id }, finish, noTimestamps)
      if (queued) wake(debounceMs)
    }
  }

  async function saveMessage(ticket, message, { requester, hasFiles, expected }, persist) {
    const isPublic = message.visibility === 'public'
    let refresh = Boolean(message.investigationEvidence)
    let carry
    if (isPublic) {
      const normalized = normalizeMessage(message.body)
      const acknowledgment = /^(ok|okay|thanks|thank you|thanks for the update|thank you for the update|got it|understood|will do|thank you so much)$/.test(normalized)
      const reviewedDraft = !requester && expected !== undefined && normalized === normalizeMessage(ticket.investigation?.current?.output?.publicReply)
      if (reviewedDraft && !hasFiles) {
        const current = ticket.investigation.current
        const { output } = current
        const questions = output.questions.map((item) => ({ ...item, asked: true }))
        carry = { ...current, revision: expected + 1, output: { ...output, questions, publicReply: null } }
      }
      refresh = hasFiles || Boolean(normalized && !acknowledgment && !reviewedDraft)
      if (refresh && !hasFiles) {
        const prior = await Message.find({ ticket: ticket._id, author: message.author, visibility: 'public' }).select('body').lean()
        refresh = !prior.some(({ body }) => normalizeMessage(body) === normalized)
      }
      if (refresh && !requester && expected === undefined) {
        refresh = Boolean(await Ticket.exists({ _id: ticket._id, $or: [
          { 'investigation.current': { $exists: true } }, { 'investigation.dueAt': { $exists: true } },
          { 'investigation.leaseUntil': { $exists: true } }, { 'investigation.attempts.0': { $exists: true } },
        ] }))
      }
    }
    if (refresh || (isPublic && !requester) || expected !== undefined) await writeContext(ticket, { refresh, expected, carry }, persist)
    else await persist()
    if (isPublic) {
      await Ticket.updateOne({ _id: ticket._id }, { $max: { updatedAt: message.createdAt } }, noTimestamps)
    }
  }

  async function removeAttachment(ticket, file, remove) {
    if (file.visibility === 'internal' && !await Message.exists({ _id: file.message, investigationEvidence: { $in: ['observation', 'verified'] } })) return remove()
    return writeContext(ticket, {}, remove)
  }

  async function ensureQueued(ticket) {
    const upgrade = ticket.investigation?.current?.revision === revision(ticket) && !hasCurrentOutcome(ticket)
    const pending = { $min: { 'investigation.dueAt': new Date() }, $unset: { 'investigation.issue': '' } }
    if (upgrade) pending.$inc = { investigationRevision: 1 }
    await Ticket.updateOne({ _id: ticket._id, ...versionMatch(ticket),
      'investigation.dueAt': { $exists: false }, 'investigation.leaseUntil': { $exists: false },
    }, pending, noTimestamps)
    wake()
  }

  async function run(ticket, leaseUntil) {
    const lease = { _id: ticket._id, 'investigation.leaseUntil': leaseUntil }
    const guard = { ...lease, ...versionMatch(ticket), ...noActiveWrites() }
    const release = { 'investigation.leaseUntil': '' }
    const previous = ticket.investigation?.current
    if (hasCurrentOutcome(ticket) && (!enabled || previous?.output?.source !== 'fallback')) {
      await Ticket.updateOne(lease, { $unset: release }, noTimestamps)
      return
    }
    const now = Date.now()
    const attempts = (ticket.investigation?.attempts ?? []).map(Number).filter((time) => time > now - 3600_000)
    const eligibleAt = enabled ? Math.max((attempts.at(-1) ?? 0) + cooldownMs, attempts.length >= 8 ? attempts[0] + 3600_000 : 0) : 0
    if (eligibleAt > now) {
      await Ticket.updateOne(lease, { $unset: release, $max: { 'investigation.dueAt': new Date(eligibleAt) } }, noTimestamps)
      wake(eligibleAt - now)
      return
    }
    let result
    try {
      const context = await loadInvestigationContext(ticket)
      if (!await Ticket.exists(guard)) result = { stale: true }
      else {
        const startedAt = Date.now()
        starts.push(startedAt)
        await Ticket.updateOne(lease, { $set: { 'investigation.attempts': [...attempts, startedAt].map((time) => new Date(time)) } }, noTimestamps)
        const generated = enabled ? await analyzeInvestigation(context, previous?.output, config, () => Ticket.exists(guard))
          : { issue: 'OpenRouter is disabled or unconfigured.' }
        result = generated.output || generated.stale ? generated
          : { ...fallbackInvestigation(context, previous?.output), issue: generated.issue }
      }
      if (result.output && previous && previous.revision < revision(ticket)) {
        const { revision, analyzedAt, output } = previous
        await InvestigationHistory.updateOne({ ticket: ticket._id, revision }, { $setOnInsert: { analyzedAt, output } }, { upsert: true })
      }
    } catch (error) {
      console.error('Investigation failed', error.name, error.code ?? '')
      result = { issue: failureMessage }
    }
    if (!result.stale) {
      const update = { $unset: release }
      if (result.output) {
        update.$set = { 'investigation.current': { revision: revision(ticket), policy: investigationPolicy, analyzedAt: new Date(), output: result.output } }
        if (result.issue) update.$set['investigation.issue'] = result.issue
        else update.$unset['investigation.issue'] = ''
      } else update.$set = { 'investigation.issue': result.issue ?? failureMessage }
      const saved = await Ticket.updateOne(guard, update, noTimestamps)
      if (saved.matchedCount) {
        if (result.output?.source === 'openrouter') await notify(ticket, 'AI investigation ready', { internal: true, key: `investigation:${ticket.id ?? ticket._id}:${revision(ticket)}` })
        return
      }
    }
    await Ticket.updateOne(lease, { $unset: release }, noTimestamps)
    // If a new reply already queued work, preserve its debounce time.
    await Ticket.updateOne({ _id: ticket._id, 'investigation.dueAt': { $exists: false } },
      { $set: { 'investigation.dueAt': new Date(Date.now() + debounceMs) } }, noTimestamps)
    wake(debounceMs)
  }

  async function pump() {
    running = true
    try {
      const now = Date.now()
      while (starts.length && starts[0] <= now - 60_000) starts.shift()
      if (starts.length >= 12) return wake(starts[0] + 60_000 - now)
      const leaseUntil = new Date(now + 65_000)
      const expired = { 'investigation.leaseUntil': { $lte: new Date(now) } }
      const ticket = await Ticket.findOneAndUpdate({ ...noActiveWrites(), $and: [
        { $or: [expired, { 'investigation.leaseUntil': { $exists: false } }] },
        { $or: [{ 'investigation.dueAt': { $lte: new Date(now) } }, { ...expired, 'investigation.dueAt': { $exists: false } }] },
      ] }, { $set: { 'investigation.leaseUntil': leaseUntil }, $unset: { 'investigation.dueAt': '' } },
      { ...noTimestamps, sort: { 'investigation.dueAt': 1 }, returnDocument: 'after' }).select(privateFields).lean()
      if (ticket) {
        await run(ticket, leaseUntil)
        wake()
      } else {
        const next = await Ticket.findOne({ 'investigation.dueAt': { $exists: true }, 'investigation.leaseUntil': { $exists: false } })
          .sort('investigation.dueAt').select('+investigation.dueAt').lean()
        if (next) wake(Math.max(200, Number(next.investigation.dueAt) - Date.now()))
      }
    } catch (error) {
      console.error('Investigation worker failed', error.name, error.code ?? '')
    } finally {
      running = false
    }
  }

  function register(router, requireAgent, findTicket) {
    router.get('/tickets/:id/analysis', requireAgent, async (req, res) => {
      const ticket = await findTicket(req, privateFields)
      const before = z.coerce.number().int().nonnegative().optional().parse(req.query.before)
      const job = ticket.investigation
      const latest = job?.current ?? null
      const query = { ticket: ticket._id, revision: { $lt: Math.min(before ?? Infinity, latest?.revision ?? 0) } }
      const history = latest ? await InvestigationHistory.find(query).select('-ticket').sort({ revision: -1 }).limit(11).lean() : []
      const items = history.slice(0, 10)
      res.json({ enabled, revision: revision(ticket), current: hasCurrentOutcome(ticket), latest, history: items, before: history.length > 10 ? items.at(-1).revision : null,
        pending: Boolean(job?.dueAt || job?.leaseUntil),
        scheduledAt: job?.dueAt ?? null, issue: job?.issue ?? null })
    })
    router.post('/tickets/:id/analysis', requireAgent, async (req, res) => {
      const ticket = await findTicket(req, privateFields)
      if (hasCurrentOutcome(ticket) && (!enabled || ticket.investigation.current.output?.source !== 'fallback')) return res.sendStatus(204)
      if (!ticket.investigation?.dueAt && !ticket.investigation?.leaseUntil) await ensureQueued(ticket)
      res.sendStatus(202)
    })
  }
  return { start, register, saveMessage, removeAttachment }
}
