import mongoose from 'mongoose'
import { z } from 'zod'
import { Ticket } from './models.js'
import { notify } from './notifications.js'

const day = 86_400_000
const ratingSchema = new mongoose.Schema({
  ticket: { type: mongoose.Schema.Types.ObjectId, required: true },
  requester: { type: mongoose.Schema.Types.ObjectId, required: true },
  cycle: { type: Number, required: true },
  rating: { type: Number, min: 1, max: 5, required: true },
  feedback: String,
}, { timestamps: true })
ratingSchema.index({ ticket: 1, cycle: 1 }, { unique: true })
ratingSchema.index({ createdAt: 1 })
export const Rating = mongoose.model('Rating', ratingSchema)

export function reportRange(query, now = new Date()) {
  const input = z.object({
    period: z.enum(['today', '7', '30', 'custom']).default('7'),
    start: z.iso.date().optional(), end: z.iso.date().optional(),
  }).parse(query)
  const today = new Date(now.toISOString().slice(0, 10))
  const end = input.end && input.period === 'custom' ? +new Date(input.end) + day : +today + day
  const start = input.start && input.period === 'custom' ? +new Date(input.start) : end - (Number(input.period) || 1) * day
  if ((input.period === 'custom' && (!input.start || !input.end)) || start >= end || end - start > 366 * day) {
    throw Object.assign(new Error('Choose a valid date range of up to 366 days.'), { status: 400 })
  }
  return { start: new Date(start), end: new Date(end) }
}

const groupCounts = (field) => [{ $group: { _id: field, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }]
const dateKey = (field) => ({ $dateToString: { date: field, format: '%Y-%m-%d' } })
const duration = (field) => ({ $divide: [{ $subtract: [field, '$cycles.startedAt'] }, 60_000] })
export async function getReports({ start, end }) {
  const range = { $gte: start, $lt: end }
  const now = new Date()
  const [tickets, cycleResults, ratingResults] = await Promise.all([
    Ticket.aggregate([
      { $match: { createdAt: range } },
      { $facet: {
        status: groupCounts('$status'), priority: groupCounts('$priority'),
        category: groupCounts({ $cond: [
          { $ne: [{ $ifNull: ['$category', ''] }, ''] }, '$category',
          { $ifNull: [{ $arrayElemAt: ['$tags', 0] }, 'Uncategorized'] },
        ] }),
        created: groupCounts(dateKey('$createdAt')),
        summary: [{ $group: { _id: null, total: { $sum: 1 },
          unassigned: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$assignee', null] }, null] }, 1, 0] } },
          reopened: { $sum: { $cond: [{ $or: [
            { $gt: ['$reopenedCount', 0] }, { $in: ['Reopened ticket', { $ifNull: ['$history.action', []] }] },
          ] }, 1, 0] } },
        } }],
        workload: [
          { $match: { assignee: { $ne: null } } },
          { $group: { _id: '$assignee', count: { $sum: 1 }, active: { $sum: { $cond: [{ $ne: ['$status', 'Resolved'] }, 1, 0] } } } },
          { $lookup: { from: 'users', localField: '_id', foreignField: '_id', pipeline: [{ $project: { name: 1 } }], as: 'account' } },
          { $project: { count: 1, active: 1, name: { $first: '$account.name' } } }, { $sort: { active: -1, count: -1 } },
        ],
      } },
    ]),
    Ticket.aggregate([
      { $match: { sla: { $exists: true } } },
      { $project: { cycles: { $concatArrays: [[ '$sla' ], { $ifNull: ['$previousCycles', []] }] } } },
      { $unwind: '$cycles' },
      { $facet: {
        resolved: [{ $match: { 'cycles.resolvedAt': range } }, ...groupCounts(dateKey('$cycles.resolvedAt'))],
        response: [{ $match: { 'cycles.firstResponseAt': range } }, { $group: { _id: dateKey('$cycles.firstResponseAt'), minutes: { $avg: duration('$cycles.firstResponseAt') }, count: { $sum: 1 } } }],
        resolution: [{ $match: { 'cycles.resolvedAt': range } }, { $group: { _id: dateKey('$cycles.resolvedAt'), minutes: { $avg: duration('$cycles.resolvedAt') }, count: { $sum: 1 } } }],
        compliance: [
          { $match: { 'cycles.startedAt': range } },
          { $lookup: { from: 'slaevents', localField: '_id', foreignField: 'ticket', pipeline: [{ $match: { status: 'Breached' } }, { $project: { cycle: 1 } }], as: 'breaches' } },
          { $project: { outcome: { $switch: {
            branches: [
              { case: { $or: [
                { $in: ['$cycles.startedAt', '$breaches.cycle'] },
                { $gt: [{ $ifNull: ['$cycles.firstResponseAt', { $ifNull: ['$cycles.resolvedAt', now] }] }, '$cycles.responseDue'] },
                { $gt: [{ $ifNull: ['$cycles.resolvedAt', now] }, '$cycles.resolutionDue'] },
              ] }, then: 'Breached' },
              { case: { $and: ['$cycles.firstResponseAt', '$cycles.resolvedAt'] }, then: 'Met' },
            ], default: 'Incomplete',
          } } } },
          ...groupCounts('$outcome'),
        ],
      } },
    ]),
    Rating.aggregate([{ $match: { createdAt: range, rating: { $in: [1, 2, 3, 4, 5] } } }, ...groupCounts('$rating')]),
  ])
  const [cohort] = tickets
  const [cycles] = cycleResults
  const countOf = (rows, name) => rows.find((row) => row._id === name)?.count ?? 0
  const average = (rows) => rows.length ? rows.reduce((sum, row) => sum + row.count * row.minutes, 0) / rows.reduce((sum, row) => sum + row.count, 0) : null
  const ratingCount = ratingResults.reduce((sum, row) => sum + row.count, 0)
  const total = cohort.summary[0]?.total ?? 0
  const resolved = countOf(cohort.status, 'Resolved')
  const breached = countOf(cycles.compliance, 'Breached')
  const met = countOf(cycles.compliance, 'Met')
  return { start, end, ...cohort, ...cycles, ratings: ratingResults, metrics: {
    total, open: countOf(cohort.status, 'Open'), inProgress: countOf(cohort.status, 'In Progress'),
    waiting: countOf(cohort.status, 'Waiting for Requester'), resolved,
    unassigned: cohort.summary[0]?.unassigned ?? 0, reopened: cohort.summary[0]?.reopened ?? 0,
    responseMinutes: average(cycles.response), resolutionMinutes: average(cycles.resolution),
    slaCompliance: met + breached ? 100 * met / (met + breached) : null, slaBreaches: breached,
    resolutionRate: total ? 100 * resolved / total : null,
    csat: ratingCount ? 100 * (countOf(ratingResults, 4) + countOf(ratingResults, 5)) / ratingCount : null,
    averageRating: ratingCount ? ratingResults.reduce((sum, row) => sum + row._id * row.count, 0) / ratingCount : null,
  } }
}

export function registerReports(router, requireAgent, findTicket) {
  router.get('/reports', requireAgent, async (req, res) => {
    res.json(await getReports(reportRange(req.query)))
  })
  router.get('/tickets/:id/ratings', async (req, res) => {
    const ticket = await findTicket(req)
    const filter = { ticket: ticket._id }
    if (req.user.role === 'requester') filter.requester = req.user.id
    res.json(await Rating.find(filter).select('cycle rating feedback createdAt').sort('-cycle').lean())
  })
  router.post('/tickets/:id/ratings', async (req, res) => {
    if (req.user.role !== 'requester') return res.sendStatus(403)
    const input = z.strictObject({ rating: z.number().int().min(1).max(5), feedback: z.string().trim().max(1500).optional() }).parse(req.body)
    const ticket = await findTicket(req)
    if (ticket.status !== 'Resolved') return res.status(409).json({ message: 'The ticket must be resolved to submit a rating.' })
    await Rating.init()
    try {
      await Rating.create({ ...input, ticket: ticket._id, requester: req.user.id, cycle: ticket.resolutionCycle ?? 0 })
    } catch (error) {
      if (error.code !== 11000) throw error
      return res.status(409).json({ message: 'This resolution already has a rating.' })
    }
    await notify(ticket, 'Requester rated the resolution', { internal: true })
    res.sendStatus(201)
  })
}
