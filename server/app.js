import express from 'express'
import session from 'express-session'
import mongoose from 'mongoose'
import { createHmac } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { accountEmail, passwordMaxLength, registrationInput } from '../shared/registration.js'
import { authRateLimit } from './auth-rate-limit.js'
import { getRegistrationRoles } from './env.js'
import { Message, nextTicketNumber, priorities, statuses, tags, Ticket, User } from './models.js'
import { hashPassword, verifyPassword } from './password.js'
import { notify, registerNotifications } from './notifications.js'
import { recordSupportReply, setSla, ticketSla } from './sla.js'
import { registerReports } from './reports.js'
import { createAttachments } from './attachments.js'
import { registerKnowledge } from './knowledge.js'
import { registerIncidents } from './incidents.js'
import { registerAssistant } from './assistant.js'
import { analysisRevision, createInvestigations, requireCurrentAnalysis } from './investigations.js'
import { actionFilter, actionFilters, getActionCenter } from './action-center.js'

const text = (min, max) => z.string().trim().min(min).max(max)
const objectId = z.string().regex(/^[0-9a-f]{24}$/i)
const tagList = z.array(z.enum(tags)).max(3)
const ticketInput = z.strictObject({
  title: text(5, 120),
  description: text(10, 3000),
  version: text(0, 80).optional(),
  reproduction: text(0, 1500).optional(),
})
const ticketUpdate = z.strictObject({
  status: z.enum(statuses).optional(),
  priority: z.enum(priorities).nullable().optional(),
  tags: tagList.optional(),
  category: text(0, 60).optional(),
  assignee: objectId.nullable().optional(),
  resolution: text(0, 1500).optional(),
  investigationReview: z.strictObject({
    summary: text(0, 3000), impact: text(0, 1500), possibleCause: text(0, 2000),
    troubleshooting: text(0, 3000), questions: text(0, 1000), nextAction: text(0, 2200),
    solutions: text(0, 2400), majorIncident: text(0, 1200),
  }).optional(),
  analysisRevision,
})
const accountName = 'name role'
const populateTicket = [
  { path: 'assignee', select: accountName },
  { path: 'requester', select: accountName },
  { path: 'history.actor', select: accountName },
]
const publicTicket = { suggestion: 0, triageRevision: 0, history: 0, __v: 0, incident: 0 }
const loginInput = z.strictObject({
  email: accountEmail,
  password: z.string().min(1).max(passwordMaxLength),
})
const dummyPasswordHash = `${'0'.repeat(32)}:${'0'.repeat(128)}`

async function findAccount(email, selection) {
  const account = await User.findOne({ email }).select(selection)
  // Older accounts can retain their original email casing.
  return account ?? User.findOne({ email }).collation({ locale: 'en', strength: 2 }).select(selection)
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function sessionOperation(request, operation) {
  return new Promise((resolve, reject) => request.session[operation]((error) => error ? reject(error) : resolve()))
}

function requireAgent(request, response, next) {
  if (request.user.role !== 'agent') throw new HttpError(403, 'Agent access required.')
  next()
}

function ticketFilter(user, id) {
  const filter = user.role === 'agent' ? {} : { requester: user.id }
  if (id) filter._id = objectId.parse(id)
  return filter
}

async function findTicket(request, selection = '+investigationRevision') {
  const ticket = await Ticket.findOne(ticketFilter(request.user, request.params.id)).select(selection)
  if (!ticket) throw new HttpError(404, 'Ticket not found.')
  return ticket
}

function addHistory(ticket, user, action) {
  ticket.history.push({ actor: user.id, action })
}

const defaultDist = fileURLToPath(new URL('../dist/', import.meta.url))

export function createApp({ sessionStore, secret, appOrigin, openRouter = {}, dist = defaultDist, environment = process.env, investigationTiming }) {
  const app = express()
  const api = express.Router()
  const workspace = express.Router()
  if (appOrigin?.startsWith('https://')) app.set('trust proxy', 1)
  app.disable('x-powered-by')
  app.use('/api', express.json({ limit: '32kb' }), api)

  api.use((request, response, next) => {
    response.set('Cache-Control', 'no-store')
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next()
    const origin = request.get('Origin')
    if (origin && origin !== (appOrigin || `${request.protocol}://${request.get('host')}`)) {
      throw new HttpError(403, 'Request origin is not allowed.')
    }
    if (request.get('Sec-Fetch-Site') === 'cross-site') throw new HttpError(403, 'Cross-site request blocked.')
    next()
  })

  api.get('/health', (request, response) => {
    const connected = mongoose.connection.readyState === 1
    response.status(connected ? 200 : 503).json({ database: connected ? 'connected' : 'unavailable' })
  })

  const roles = getRegistrationRoles(environment)
  api.get('/auth/registration', (request, response) => response.json({ roles }))

  api.post('/auth/register', authRateLimit(10, 60 * 60 * 1000), async (request, response) => {
    const { firstName, lastName, email, role, password } = registrationInput.parse(request.body)
    if (!roles.includes(role)) throw new HttpError(403, 'This role is unavailable for public registration.')

    // Await the existing unique email index before any registration write.
    await User.init()
    if (await findAccount(email, '_id')) throw new HttpError(409, 'An account already exists for this email address.')
    const passwordHash = await hashPassword(password)
    try {
      await User.create({ firstName, lastName, name: `${firstName} ${lastName}`, email, role, passwordHash })
    } catch (error) {
      if (error.code === 11000 && error.keyPattern?.email) {
        throw new HttpError(409, 'An account already exists for this email address.')
      }
      throw error
    }
    response.status(201).json({ message: 'Account created. Sign in to continue.' })
  })

  const cookieAttributes = { httpOnly: true, sameSite: 'lax', secure: Boolean(appOrigin?.startsWith('https://')) }
  // The common login route needs the selected role's cookie to rotate its previous session.
  const cookieScope = { ...cookieAttributes, path: '/api' }
  const sessionCookies = new Map(['requester', 'agent'].map((role) => {
    const name = `incident.${role}.sid`
    const middleware = session({
      name,
      store: sessionStore,
      // A signed ID issued for one cookie cannot be replayed under the other name.
      secret: createHmac('sha256', secret).update(name).digest('hex'),
      resave: false,
      saveUninitialized: false,
      cookie: { ...cookieScope, maxAge: 28800000 },
    })
    return [role, { name, middleware }]
  }))

  api.post('/auth/login', authRateLimit(20, 15 * 60 * 1000), async (request, response) => {
    const { email, password } = loginInput.parse(request.body)
    const user = await findAccount(email, '+passwordHash')
    const verified = await verifyPassword(password, user?.passwordHash ?? dummyPasswordHash)
    if (!user || !verified) {
      throw new HttpError(401, 'Email or password is incorrect.')
    }
    const scope = sessionCookies.get(user.role)
    if (!scope) throw new HttpError(403, 'This account cannot sign in.')
    await new Promise((resolve, reject) => scope.middleware(request, response, (error) => {
      if (error) reject(error)
      else resolve()
    }))
    await sessionOperation(request, 'regenerate')
    request.session.userId = user.id
    request.session.role = user.role
    await sessionOperation(request, 'save')
    if (/(?:^|;\s*)incident\.sid=/.test(request.headers.cookie ?? '')) {
      response.clearCookie('incident.sid', { ...cookieAttributes, path: '/' })
    }
    response.json({ _id: user.id, name: user.name, email: user.email, role: user.role })
  })

  for (const [role, scope] of sessionCookies) {
    api.use(`/${role}`, scope.middleware, async (request, response, next) => {
      request.sessionRole = role
      if (request.session.role === role && request.session.userId) {
        const user = await User.findById(request.session.userId)
        if (user?.role === role) request.user = user
      }
      next()
    }, workspace)
  }

  workspace.post('/auth/logout', async (request, response) => {
    await sessionOperation(request, 'destroy')
    response.clearCookie(sessionCookies.get(request.sessionRole).name, cookieScope)
    response.sendStatus(204)
  })

  workspace.get('/auth/me', (request, response) => {
    if (!request.user) return response.json(null)
    const { id, name, email, role } = request.user
    response.json({ _id: id, name, email, role })
  })

  workspace.use((request, response, next) => {
    if (!request.user) throw new HttpError(401, 'Sign in to continue.')
    next()
  })
  registerNotifications(workspace, sessionStore)
  registerReports(workspace, requireAgent, findTicket)
  registerKnowledge(workspace, requireAgent)
  registerIncidents(workspace, requireAgent, findTicket)
  registerAssistant(workspace, openRouter, environment, requireAgent)
  const investigations = createInvestigations(openRouter, environment, investigationTiming)
  investigations.register(workspace, requireAgent, findTicket)
  app.locals.startInvestigations = investigations.start
  const attachments = createAttachments(workspace, environment, findTicket, dist, investigations.removeAttachment)

  const utcOffset = z.coerce.number().int().min(-840).max(840).default(0)
  workspace.get('/action-center', requireAgent, async (request, response) => {
    response.json(await getActionCenter(utcOffset.parse(request.query.offset)))
  })

  workspace.get('/agents', requireAgent, async (request, response) => {
    response.json(await User.find({ role: 'agent' }).select(accountName).sort('name').lean())
  })

  workspace.post('/tickets', attachments.parse, async (request, response) => {
    const input = ticketInput.parse(request.body)
    const ticket = new Ticket({
      ...input, number: await nextTicketNumber(), requester: request.user.id,
      history: [{ actor: request.user.id, action: 'Created ticket' }],
    })
    await setSla(ticket, environment)
    await attachments.persist(request, ticket, { kind: 'ticket' }, () => ticket.save())
    await notify(ticket, 'Ticket created')
    response.status(201).json({ _id: ticket.id, number: ticket.number })
  })

  workspace.get('/tickets', async (request, response) => {
    const query = z.object({
      q: text(0, 100).optional(),
      priority: z.enum([...priorities, 'untriaged']).optional(),
      assignee: z.union([objectId, z.literal('unassigned')]).optional(),
      focus: z.enum(actionFilters).optional(),
      offset: utcOffset,
      page: z.coerce.number().int().min(1).max(1000).default(1),
    }).parse(request.query)
    const filter = ticketFilter(request.user)
    if (query.focus && request.user.role === 'agent') filter.$and = [actionFilter(query.focus, new Date(), query.offset)]
    if (query.priority) filter.priority = query.priority === 'untriaged' ? null : query.priority
    if (query.assignee) filter.assignee = query.assignee === 'unassigned' ? null : query.assignee
    if (query.q) {
      const escaped = query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      filter.$or = [{ title: { $regex: escaped, $options: 'i' } }]
      if (/^(IQ-)?\d+$/i.test(query.q)) filter.$or.push({ number: Number(query.q.replace(/^IQ-/i, '')) })
    }
    const [items, total] = await Promise.all([
      Ticket.find(filter)
        .select('number title status priority tags category assignee createdAt updatedAt')
        .populate('assignee', accountName)
        .sort({ updatedAt: -1, _id: -1 }).skip((query.page - 1) * 60).limit(60).lean(),
      Ticket.countDocuments(filter),
    ])
    response.json({ items, total, page: query.page, pageSize: 60 })
  })

  workspace.get('/tickets/:id', async (request, response) => {
    const query = Ticket.findOne(ticketFilter(request.user, request.params.id)).select('-investigation -investigationRevision')
      .populate(populateTicket)
    query.select(request.user.role === 'agent' ? '-suggestion -triageRevision +investigationReview' : publicTicket)
    const ticket = await query.lean()
    if (!ticket) throw new HttpError(404, 'Ticket not found.')
    const { nextSlaCheck, sla, previousCycles, ...visible } = ticket
    if (request.user.role === 'requester' && ticket.status !== 'Resolved') visible.resolution = ''
    response.json({ ...visible, ...await ticketSla(ticket) })
  })

  workspace.patch('/tickets/:id', requireAgent, attachments.parse, async (request, response) => {
    let fields
    try { fields = request.uploads ? JSON.parse(request.body.update || '{}') : request.body }
    catch { throw new HttpError(400, 'Invalid ticket update.') }
    const update = ticketUpdate.parse(fields)
    const ticket = await findTicket(request, update.analysisRevision === undefined ? undefined : '+investigationRevision +investigation.current')
    requireCurrentAnalysis(ticket, update.analysisRevision, { reviewed: true })
    const historyLength = ticket.history.length
    const previousStatus = ticket.status
    if (update.assignee && !await User.exists({ _id: update.assignee, role: 'agent' })) {
      throw new HttpError(400, 'Select an available agent.')
    }
    if ((update.status ?? ticket.status) === 'Resolved' && !(update.resolution ?? ticket.resolution)) {
      throw new HttpError(400, 'Add a resolution summary before resolving this ticket.')
    }
    if (update.status !== undefined && update.status !== ticket.status) {
      addHistory(ticket, request.user, `Moved from ${ticket.status} to ${update.status}`)
      ticket.status = update.status
    }
    if (update.assignee !== undefined && update.assignee !== (ticket.assignee?.toString() ?? null)) {
      ticket.assignee = update.assignee
      addHistory(ticket, request.user, update.assignee ? 'Changed ticket assignee' : 'Unassigned ticket')
    }
    if (update.priority !== undefined || update.tags !== undefined) {
      if (update.priority !== undefined) ticket.priority = update.priority
      if (update.tags !== undefined) ticket.tags = [...new Set(update.tags)]
      addHistory(ticket, request.user, 'Updated priority or tags manually')
    }
    if (update.category !== undefined && update.category !== (ticket.category ?? '')) {
      ticket.category = update.category
      addHistory(ticket, request.user, 'Updated ticket category')
    }
    if (update.resolution !== undefined && update.resolution !== ticket.resolution) {
      ticket.resolution = update.resolution
      addHistory(ticket, request.user, 'Updated resolution summary')
    }
    if (update.investigationReview) {
      ticket.investigationReview = update.investigationReview
      addHistory(ticket, request.user, 'Saved investigation findings')
    }
    if (previousStatus !== ticket.status && ticket.status === 'Resolved') {
      ticket.resolvedAt = new Date()
      ticket.resolutionCycle = (ticket.resolutionCycle ?? 0) + 1
      if (ticket.sla) { ticket.sla.resolvedAt = ticket.resolvedAt; ticket.nextSlaCheck = ticket.resolvedAt }
    } else if (previousStatus === 'Resolved' && ticket.status !== 'Resolved') {
      ticket.reopenedCount = (ticket.reopenedCount ?? 0) + 1
      ticket.resolvedAt = undefined
      await setSla(ticket, environment, new Date(), true)
    } else if (ticket.sla && update.priority !== undefined) {
      await setSla(ticket, environment)
    }
    if (request.uploads?.length) addHistory(ticket, request.user, 'Added resolution documentation')
    if (ticket.history.length > historyLength) {
      ticket.$inc('investigationRevision', 1)
      if (update.analysisRevision !== undefined && previousStatus !== 'Resolved' && ticket.status !== 'Resolved') {
        ticket.set('investigation.current', { ...ticket.investigation.current, revision: update.analysisRevision + 1 })
      }
    }
    await attachments.persist(request, ticket, { kind: 'resolution' }, () => ticket.save())
    for (const entry of ticket.history.slice(historyLength)) {
      const internal = entry.action === 'Saved investigation findings' ||
        (entry.action === 'Updated resolution summary' && ticket.status !== 'Resolved')
      await notify(ticket, entry.action, { internal })
    }
    response.sendStatus(204)
  })

  workspace.post('/tickets/:id/reopen', async (request, response) => {
    if (request.user.role !== 'requester') throw new HttpError(403, 'Only the requester can reopen here.')
    const ticket = await findTicket(request)
    if (ticket.status !== 'Resolved') throw new HttpError(409, 'Only resolved tickets can be reopened.')
    ticket.status = 'Open'
    ticket.resolution = ''
    ticket.reopenedCount = (ticket.reopenedCount ?? 0) + 1
    ticket.resolvedAt = undefined
    await setSla(ticket, environment, new Date(), true)
    addHistory(ticket, request.user, 'Reopened ticket')
    ticket.$inc('investigationRevision', 1)
    await ticket.save()
    await notify(ticket, 'Reopened ticket')
    response.sendStatus(204)
  })

  workspace.get('/tickets/:id/messages', async (request, response) => {
    const ticket = await findTicket(request)
    const filter = { ticket: ticket.id }
    if (request.user.role !== 'agent') filter.visibility = 'public'
    const messages = Message.find(filter).populate('author', accountName).sort('createdAt')
    if (request.user.role === 'agent') messages.select('+investigationEvidence')
    response.json(await messages.lean())
  })

  workspace.post('/tickets/:id/messages', attachments.parse, async (request, response) => {
    const input = z.strictObject({
      body: text(0, 2000).default(''),
      visibility: z.enum(['public', 'internal']).default('public'),
      investigationEvidence: z.enum(['observation', 'verified']).optional(),
      analysisRevision,
    }).parse(request.body)
    if (input.visibility === 'internal' && request.user.role !== 'agent') {
      throw new HttpError(403, 'Agent access required for private notes.')
    }
    if (input.investigationEvidence && input.visibility !== 'internal') throw new HttpError(400, 'Investigation evidence must be recorded as an internal note.')
    if (!input.body && (!request.uploads?.length || input.investigationEvidence)) throw new HttpError(400, 'Enter a message or attach a file.')
    const reviewed = request.user.role === 'agent' && input.analysisRevision !== undefined
    const ticket = await findTicket(request, reviewed ? '+investigationRevision +investigation.current' : undefined)
    if (reviewed) requireCurrentAnalysis(ticket, input.analysisRevision, { reviewed: true })
    const humanReply = input.visibility === 'public' && request.user.role === 'agent' && ticket.status !== 'Resolved'
    const message = new Message({ body: input.body || 'Attached files.', visibility: input.visibility, investigationEvidence: input.investigationEvidence,
      ticket: ticket.id, author: request.user.id,
      ...(humanReply && ticket.sla?.startedAt ? { supportReply: true, cycleStartedAt: ticket.sla.startedAt } : {}) })
    await investigations.saveMessage(ticket, message, {
      requester: request.user.role === 'requester', hasFiles: Boolean(request.uploads?.length),
      expected: request.user.role === 'agent' ? input.analysisRevision : undefined,
    }, () => attachments.persist(request, ticket, { kind: 'message', message: message._id, visibility: input.visibility }, () => message.save()))
    if (humanReply) await recordSupportReply(ticket, message)
    await notify(ticket, input.visibility === 'internal' ? 'Internal note added' : request.user.role === 'agent' ? 'Support replied' : 'Requester replied', { internal: input.visibility === 'internal' })
    await message.populate('author', accountName)
    const { supportReply, cycleStartedAt, ...publicMessage } = message.toObject()
    response.status(201).json(publicMessage)
  })

  api.use((request, response) => response.status(404).json({ message: 'API route not found.' }))
  if (existsSync(resolve(dist, 'index.html'))) {
    app.use(express.static(dist))
    app.get('/{*path}', (request, response) => response.sendFile(resolve(dist, 'index.html')))
  }

  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error)
    if (error instanceof z.ZodError) {
      const issues = error.issues.map(({ path, message }) => ({ field: path.join('.'), message }))
      return response.status(400).json({ message: 'Check the submitted values.', issues })
    }
    if (error instanceof mongoose.Error.VersionError) {
      return response.status(409).json({ message: 'The ticket changed. Refresh and try again.' })
    }
    if (error.status >= 400 && error.status < 600) {
      return response.status(error.status).json({ message: error.type ? 'Invalid request body.' : error.message })
    }
    console.error('Request failed', error.name, error.code ?? '')
    response.status(500).json({ message: 'Something went wrong. Try again shortly.' })
  })
  return app
}
