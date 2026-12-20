import mongoose from 'mongoose'
import { z } from 'zod'
import { Message, Ticket, User } from './models.js'
import { notify } from './notifications.js'

const { ObjectId } = mongoose.Schema.Types
const relationSchema = new mongoose.Schema({
  pair: { type: String, unique: true }, tickets: [ObjectId],
  duplicateOf: ObjectId, author: ObjectId,
}, { timestamps: true })
relationSchema.index({ tickets: 1 })
const Relation = mongoose.model('TicketRelation', relationSchema)
const incidentSchema = new mongoose.Schema({
  parent: { type: ObjectId, ref: 'Ticket', unique: true, required: true },
  title: String,
  author: ObjectId,
  analysis: new mongoose.Schema({
    summary: String, impact: String, services: String, rootCause: String, factors: String,
    resolution: String, prevention: String, lessons: String,
    actions: [new mongoose.Schema({ text: String, owner: { type: ObjectId, ref: 'User' }, deadline: String }, { _id: false })],
  }, { _id: false }),
  history: [{ action: String, actor: ObjectId, createdAt: Date }],
}, { timestamps: true })
export const Incident = mongoose.model('Incident', incidentSchema)
const id = z.string().regex(/^[a-f0-9]{24}$/i)
const text = (max) => z.string().trim().max(max)
const analysisInput = z.strictObject({
  summary: text(2000), impact: text(2000), services: text(1000), rootCause: text(2000), factors: text(2000),
  resolution: text(2000), prevention: text(2000), lessons: text(2000),
  actions: z.array(z.strictObject({ text: text(700).min(1), owner: id, deadline: z.iso.date() })).max(15),
})
const normalize = (value) => String(value ?? '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const stopWords = new Set(['the', 'and', 'with', 'from', 'when', 'this', 'that', 'have', 'has', 'issue', 'error', 'ticket', 'test',
  'unable', 'cannot', 'working', 'failed', 'fails', 'problem', 'application', 'please', 'help'])
function words(value) { return new Set(normalize(value).split(' ').filter((word) => word.length > 2 && !stopWords.has(word))) }
function jaccard(a, b) {
  const shared = [...a].filter((word) => b.has(word)).length
  return shared ? shared / (a.size + b.size - shared) : 0
}
const overview = 'number title status tags category createdAt'
export async function relatedSuggestions(ticket, latestEvidence) {
  const trackedTags = ticket.tags ?? []
  const earliest = new Date(+new Date(ticket.createdAt) - 60 * 86_400_000)
  const recent = await Ticket.find({ _id: { $ne: ticket._id }, createdAt: { $gte: earliest } })
    .select(overview + ' description incident').sort('-createdAt').limit(300).lean()
  const titleWords = words(ticket.title)
  const bodyWords = words(ticket.description)
  return recent.flatMap((candidate) => {
    const candidateTitle = words(candidate.title)
    const candidateBody = words(candidate.description)
    const title = normalize(ticket.title) === normalize(candidate.title) ? 1 : jaccard(titleWords, candidateTitle)
    const conversationMatch = latestEvidence ? jaccard(words(latestEvidence), candidateBody) : 0
    const body = Math.max(jaccard(bodyWords, candidateBody), conversationMatch)
    const category = ticket.category && normalize(ticket.category) === normalize(candidate.category) ? 1
      : jaccard(new Set(trackedTags), new Set(candidate.tags ?? []))
    const proximity = Math.max(0, 1 - Math.abs(+new Date(ticket.createdAt) - +candidate.createdAt) / (30 * 86_400_000))
    const similarity = Math.round(100 * (.6 * title + .23 * body + .12 * category + .05 * proximity))
    const sameIncident = Boolean(ticket.incident && String(ticket.incident) === String(candidate.incident))
    const sharedTitle = [...titleWords].filter((word) => candidateTitle.has(word))
    if (!sameIncident && (similarity < 23 || (title !== 1 && sharedTitle.length < 2 && body < .25))) return []
    const reason = [sameIncident && 'linked to the same incident', title >= .4 && 'similar title', body >= .15 && 'shared description keywords', category > 0 && 'matching classification',
      proximity > .7 && 'reported around the same time'].filter(Boolean).join(', ')
    const { description, ...item } = candidate
    return [{ ...item, similarity, reason: reason || 'Shared title or description keywords' }]
  }).sort((a, b) => b.similarity - a.similarity).slice(0, 8)
}

async function incidentEvent(incident, user, action) {
  await Incident.updateOne({ _id: incident._id }, { $push: { history: { action, actor: user.id, createdAt: new Date() } } })
}

export function registerIncidents(router, requireAgent, findTicket) {
  router.get('/tickets/:id/related', requireAgent, async (req, res) => {
    const ticket = await findTicket(req)
    const links = await Relation.find({ tickets: ticket._id }).lean()
    const ids = links.flatMap((link) => link.tickets.filter((ref) => !ref.equals(ticket._id)))
    const [records, suggestions] = await Promise.all([
      Ticket.find({ _id: { $in: ids } }).select(overview).lean(), relatedSuggestions(ticket),
    ])
    res.json({ suggestions: suggestions.filter((item) => !ids.some((ref) => ref.equals(item._id))),
      links: links.flatMap((link) => {
        const record = records.find((item) => link.tickets.some((ref) => ref.equals(item._id)))
        return record ? [{ ...record, linkId: link._id, duplicateOf: link.duplicateOf }] : []
      }) })
  })
  router.put('/tickets/:id/related', requireAgent, async (req, res) => {
    const ticket = await findTicket(req)
    const input = z.strictObject({ ticketId: id, type: z.enum(['related', 'duplicate']) }).parse(req.body)
    const other = await Ticket.findById(input.ticketId).select('number requester')
    if (!other || other._id.equals(ticket._id)) return res.status(400).json({ message: 'Select a different existing ticket.' })
    const tickets = [ticket.id, other.id].sort()
    await Relation.init()
    await Relation.updateOne({ pair: tickets.join(':') }, {
      $setOnInsert: { tickets }, $set: { author: req.user.id, duplicateOf: input.type === 'duplicate' ? other._id : null },
    }, { upsert: true })
    await Promise.all([notify(ticket, 'Ticket relationship updated', { internal: true }), notify(other, 'Ticket relationship updated', { internal: true })])
    res.sendStatus(204)
  })
  router.delete('/tickets/:id/related/:linkId', requireAgent, async (req, res) => {
    const ticket = await findTicket(req)
    const link = await Relation.findOneAndDelete({ _id: id.parse(req.params.linkId), tickets: ticket._id })
    if (!link) return res.sendStatus(404)
    const linked = await Ticket.find({ _id: { $in: link.tickets } }).select('number requester').lean()
    await Promise.all(linked.map((item) => notify(item, 'Ticket relationship removed', { internal: true })))
    res.sendStatus(204)
  })
  router.get('/incidents', requireAgent, async (req, res) => {
    res.json(await Incident.find().select('title parent updatedAt').sort('-updatedAt').limit(100).populate('parent', overview).lean())
  })
  router.post('/incidents', requireAgent, async (req, res) => {
    const { parent, title } = z.strictObject({ parent: id, title: text(120).min(3) }).parse(req.body)
    const ticket = await Ticket.findById(parent)
    if (!ticket) return res.sendStatus(404)
    await Incident.init()
    const incident = await Incident.findOneAndUpdate({ parent }, { $setOnInsert: {
      title, author: req.user.id, history: [{ action: 'Declared major incident', actor: req.user.id, createdAt: new Date() }],
    } }, { upsert: true, returnDocument: 'after' })
    await notify(ticket, 'Major incident declared', { internal: true, key: 'incident:' + incident.id })
    res.status(201).json(incident)
  })
  router.get('/incidents/:incidentId', requireAgent, async (req, res) => {
    const incident = await Incident.findById(id.parse(req.params.incidentId)).lean()
    if (!incident) return res.sendStatus(404)
    const tickets = await Ticket.find({ $or: [{ _id: incident.parent }, { incident: incident._id }] }).select(overview + ' history').lean()
    const messages = await Message.find({ ticket: { $in: tickets.map(({ _id }) => _id) } })
      .select('ticket visibility createdAt').sort('-createdAt').limit(300).lean()
    const numbers = new Map(tickets.map((ticket) => [String(ticket._id), ticket.number]))
    const timeline = [
      ...incident.history, ...tickets.flatMap((ticket) => ticket.history.map((entry) => ({ ...entry, number: ticket.number }))),
      ...messages.map((message) => ({ createdAt: message.createdAt, number: numbers.get(String(message.ticket)),
        action: message.visibility === 'internal' ? 'Internal note added' : 'Public reply added' })),
    ].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt))
    res.json({ ...incident, tickets: tickets.map(({ history, ...ticket }) => ticket), timeline })
  })
  router.patch('/incidents/:incidentId', requireAgent, async (req, res) => {
    const incidentId = id.parse(req.params.incidentId)
    const update = z.strictObject({ title: text(120).min(3).optional(), analysis: analysisInput.partial() }).parse(req.body)
    const owners = [...new Set(update.analysis.actions?.map(({ owner }) => owner) ?? [])]
    if (await User.countDocuments({ _id: { $in: owners }, role: 'agent' }) !== owners.length) {
      return res.status(400).json({ message: 'Select an available support agent for each action.' })
    }
    const fields = Object.fromEntries(Object.entries(update.analysis).map(([key, value]) => ['analysis.' + key, value]))
    if (update.title) fields.title = update.title
    const incident = await Incident.findByIdAndUpdate(incidentId, { $set: fields, $push: { history: {
      action: 'Updated reviewed postmortem', actor: req.user.id, createdAt: new Date(),
    } } }, { returnDocument: 'after' })
    if (!incident) return res.sendStatus(404)
    res.sendStatus(204)
  })
  router.put('/tickets/:id/incident', requireAgent, async (req, res) => {
    const ticket = await findTicket(req)
    const { incidentId } = z.strictObject({ incidentId: id.nullable() }).parse(req.body)
    if (incidentId && !await Incident.exists({ _id: incidentId })) return res.sendStatus(404)
    const previous = ticket.incident
    ticket.incident = incidentId
    await ticket.save()
    if (String(previous ?? '') !== String(incidentId ?? '')) {
      const action = 'IQ-' + ticket.number
      if (previous) await incidentEvent({ _id: previous }, req.user, 'Removed ' + action)
      if (incidentId) await incidentEvent({ _id: incidentId }, req.user, 'Associated ' + action)
      await notify(ticket, 'Major incident association updated', { internal: true })
    }
    res.sendStatus(204)
  })
}
