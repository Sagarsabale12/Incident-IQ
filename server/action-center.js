import { Ticket, User } from './models.js'

export const actionFilters = ['today', 'critical', 'unassigned', 'sla-risk', 'attention', 'active']
const active = { status: { $ne: 'Resolved' } }

export function actionFilter(filter, now = new Date(), offset = 0) {
  const local = new Date(+now - offset * 60_000)
  local.setUTCHours(0, 0, 0, 0)
  const dayStart = new Date(+local + offset * 60_000)
  const objective = (due, completed, risk) => ({
    [completed]: null, [due]: { $type: 'date', ...(risk ? { $gt: now } : { $lte: now }) },
    ...(risk && { $expr: { $gte: [
      { $subtract: [now, '$sla.startedAt'] },
      { $multiply: [{ $subtract: ['$' + due, '$sla.startedAt'] }, { $divide: [{ $ifNull: ['$sla.warningPercent', 75] }, 100] }] },
    ] } }),
  })
  const deadlines = (risk) => ['response', 'resolution'].map((kind) =>
    objective('sla.' + kind + 'Due', kind === 'response' ? 'sla.firstResponseAt' : 'sla.resolvedAt', risk))
  switch (filter) {
    case 'today': return { createdAt: { $gte: dayStart, $lt: new Date(+dayStart + 86_400_000) } }
    case 'critical': return { ...active, priority: 'P1' }
    case 'unassigned': return { ...active, assignee: null }
    case 'sla-risk': return { ...active, 'sla.startedAt': { $type: 'date' }, $or: deadlines(true) }
    case 'attention': return { ...active, $or: [{ priority: 'P1' },
      { 'sla.startedAt': { $type: 'date' }, $or: deadlines(false) }] }
    case 'overdue': return { ...active, 'sla.startedAt': { $type: 'date' }, $or: deadlines(false) }
    case 'active': return active
    default: return {}
  }
}

export async function agentWorkloads() {
  const [agents, counts] = await Promise.all([
    User.find({ role: 'agent' }).select('name').lean(),
    Ticket.aggregate([{ $match: { ...active, assignee: { $ne: null } } }, {
      $group: { _id: '$assignee', active: { $sum: 1 }, critical: { $sum: { $cond: [{ $eq: ['$priority', 'P1'] }, 1, 0] } } },
    }]),
  ])
  const byAgent = new Map(counts.map((row) => [String(row._id), row]))
  return agents.map(({ _id, name }) => ({
    _id: String(_id), name, active: byAgent.get(String(_id))?.active ?? 0, critical: byAgent.get(String(_id))?.critical ?? 0,
  }))
}

export function recommendAssignee(workloads, ticket, priority = ticket.priority) {
  if (ticket.status === 'Resolved') return null
  const assigned = String(ticket.assignee ?? '')
  const candidates = workloads.map((agent) => ({
    ...agent, active: Math.max(0, agent.active - Number(agent._id === assigned)),
    critical: Math.max(0, agent.critical - Number(agent._id === assigned && ticket.priority === 'P1')),
  }))
  const [agent] = candidates.sort((a, b) =>
    (priority === 'P1' ? a.critical - b.critical : 0) ||
    a.active + 2 * a.critical - (b.active + 2 * b.critical) ||
    Number(b._id === assigned) - Number(a._id === assigned) || a.name.localeCompare(b.name) || a._id.localeCompare(b._id))
  return agent ? { ...agent, reason: `${agent.name} has ${agent.active} other active tickets, including ${agent.critical} P1. Workload is based on open assignments. Agent availability is unknown.` } : null
}

export async function getActionCenter(offset = 0) {
  const now = new Date()
  const filters = actionFilters.filter((filter) => filter !== 'active')
  const [counts, workloads] = await Promise.all([
    Ticket.aggregate([{ $facet: Object.fromEntries(filters.map((filter) =>
      [filter, [{ $match: actionFilter(filter, now, offset) }, { $count: 'total' }]])) }]),
    agentWorkloads(),
  ])
  return { metrics: Object.fromEntries(filters.map((filter) => [filter, counts[0]?.[filter]?.[0]?.total ?? 0])),
    workloads: workloads.sort((a, b) => b.active - a.active || a.name.localeCompare(b.name)) }
}
