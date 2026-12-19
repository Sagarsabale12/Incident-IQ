import mongoose from 'mongoose'
import { Message, Ticket } from './models.js'
import { notify } from './notifications.js'

const minute = 60_000
const defaults = { P1: [15, 120], P2: [30, 240], P3: [120, 1440], P4: [240, 2880] }
const Policy = mongoose.model('SlaPolicy', new mongoose.Schema({
  _id: String, responseMinutes: Number, resolutionMinutes: Number, warningPercent: Number,
}))
const SlaEvent = mongoose.model('SlaEvent', new mongoose.Schema({
  _id: String,
  ticket: { type: mongoose.Schema.Types.ObjectId, index: true },
  cycle: Date,
  objective: String,
  status: String,
  deadline: Date,
  createdAt: Date,
  notifiedAt: Date,
}))

function policyNumber(value, fallback, maximum) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= maximum ? parsed : fallback
}

export async function setSla(ticket, environment, now = new Date(), reopen = false) {
  if (reopen && ticket.sla?.startedAt) {
    ticket.previousCycles ??= []
    ticket.previousCycles.push(ticket.sla.toObject())
  }
  if (reopen) ticket.sla = undefined
  const policy = ticket.priority || 'P3'
  if (ticket.sla?.policy === policy || ticket.status === 'Resolved') return
  const [responseDefault, resolutionDefault] = defaults[policy]
  const settings = await Policy.findOneAndUpdate({ _id: policy }, { $set: {
    responseMinutes: policyNumber(environment['SLA_' + policy + '_RESPONSE_MINUTES'], responseDefault, 525600),
    resolutionMinutes: policyNumber(environment['SLA_' + policy + '_RESOLUTION_MINUTES'], resolutionDefault, 525600),
    warningPercent: policyNumber(environment.SLA_WARNING_PERCENT, 75, 99),
  } }, { upsert: true, returnDocument: 'after' }).lean()
  const startedAt = ticket.sla?.startedAt ?? now
  ticket.sla = {
    startedAt, policy, warningPercent: settings.warningPercent,
    responseDue: ticket.sla?.firstResponseAt ? ticket.sla.responseDue : new Date(+startedAt + settings.responseMinutes * minute),
    resolutionDue: new Date(+startedAt + settings.resolutionMinutes * minute),
    firstResponseAt: ticket.sla?.firstResponseAt,
  }
  ticket.nextSlaCheck = now
}

export function describeSla(cycle, now = new Date(), previousBreaches = []) {
  if (!cycle?.startedAt) return null
  const result = { serverTime: now, startedAt: cycle.startedAt }
  for (const [name, due, completed] of [
    ['response', cycle.responseDue, cycle.firstResponseAt],
    ['resolution', cycle.resolutionDue, cycle.resolvedAt],
  ]) {
    const end = completed || cycle.resolvedAt || now
    const elapsed = +end - +cycle.startedAt
    const duration = +due - +cycle.startedAt
    const progress = Math.min(100, Math.max(0, 100 * elapsed / duration))
    const status = previousBreaches.includes(name) || +end > +due || (!completed && !cycle.resolvedAt && +end >= +due) ? 'Breached'
      : completed ? 'Met' : cycle.resolvedAt ? 'Unavailable' : progress >= cycle.warningPercent ? 'At Risk' : 'On Track'
    result[name] = { due, completed, status, progress, remainingMs: completed || cycle.resolvedAt ? null : +due - +now }
  }
  return result
}

export async function ticketSla(ticket) {
  if (!ticket.sla) return { slaStatus: null }
  const events = await SlaEvent.find({ ticket: ticket._id }).select('-notifiedAt -__v').sort({ createdAt: -1 }).lean()
  const forCycle = (cycle) => describeSla(cycle, new Date(), events.filter((event) =>
    +event.cycle === +cycle.startedAt && event.status === 'Breached').map((event) => event.objective))
  return { slaStatus: forCycle(ticket.sla), slaHistory: ticket.previousCycles?.map(forCycle) ?? [], slaEvents: events }
}

export async function recordSupportReply(ticket, message) {
  if (!ticket.sla?.startedAt || ticket.status === 'Resolved') return
  await Ticket.updateOne({
    _id: ticket._id, 'sla.startedAt': ticket.sla.startedAt,
    $or: [{ 'sla.firstResponseAt': { $exists: false } }, { 'sla.firstResponseAt': { $gt: message.createdAt } }],
  }, { $min: { 'sla.firstResponseAt': message.createdAt }, $inc: { __v: 1 } }, { timestamps: false })
}

export async function sweepSla(now = new Date()) {
  const tickets = await Ticket.find({ nextSlaCheck: { $lte: now } }).sort('nextSlaCheck').limit(100).lean()
  for (const ticket of tickets) {
    if (ticket.sla && !ticket.sla.firstResponseAt) {
      const earliest = await Message.findOne({ ticket: ticket._id, supportReply: true, cycleStartedAt: ticket.sla.startedAt,
        ...(ticket.sla.resolvedAt ? { createdAt: { $lte: ticket.sla.resolvedAt } } : {}) }).sort('createdAt').lean()
      if (earliest) {
        await Ticket.updateOne({ _id: ticket._id, __v: ticket.__v }, {
          'sla.firstResponseAt': earliest.createdAt, $inc: { __v: 1 },
        }, { timestamps: false })
        continue
      }
    }
    const cycle = ticket.sla
    const next = []
    for (const [objective, detail] of Object.entries(describeSla(cycle, now) ?? {}).filter(([name]) => ['response', 'resolution'].includes(name))) {
      if (['At Risk', 'Breached'].includes(detail.status)) {
        const key = `sla:${ticket._id}:${+cycle.startedAt}:${objective}:${detail.status}`
        const event = await SlaEvent.findOneAndUpdate({ _id: key }, { $setOnInsert: {
          ticket: ticket._id, cycle: cycle.startedAt, objective, status: detail.status, deadline: detail.due, createdAt: now,
        } }, { upsert: true, returnDocument: 'after' }).lean()
        if (!event.notifiedAt) {
          await notify(ticket, detail.status === 'Breached' ? `SLA escalated: ${objective} deadline breached` : `SLA warning: ${objective} deadline approaching`, { key })
          await SlaEvent.updateOne({ _id: key }, { notifiedAt: now })
        }
      }
      if (detail.remainingMs > 0 && detail.status !== 'Breached') {
        const warning = +cycle.startedAt + (+detail.due - +cycle.startedAt) * cycle.warningPercent / 100
        next.push(detail.status === 'On Track' ? warning : +detail.due)
      }
    }
    await Ticket.updateOne({ _id: ticket._id, __v: ticket.__v, nextSlaCheck: ticket.nextSlaCheck },
      next.length ? { nextSlaCheck: new Date(Math.min(...next)) } : { $unset: { nextSlaCheck: 1 } }, { timestamps: false })
  }
}

export function startSlaMonitor() {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try { await sweepSla() }
    catch (error) { console.error('SLA monitoring failed', error.name, error.code ?? '') }
    finally { running = false }
  }
  void tick()
  const timer = setInterval(tick, 15_000)
  timer.unref()
}
