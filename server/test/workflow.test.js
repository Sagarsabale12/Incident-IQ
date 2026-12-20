import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import mongoose from 'mongoose'
import MongoStore from 'connect-mongo'
import { createApp } from '../app.js'
import { Ticket, User } from '../models.js'
import { Article } from '../knowledge.js'
import { hashPassword } from '../password.js'

test('ticket workflow with MongoDB, sessions, and reviewed AI investigation', {
  skip: !process.env.MONGO_TEST_URI && 'Set MONGO_TEST_URI to run the database integration test.',
}, async (t) => {
  const dbName = `incident_iq_test_${randomUUID().replaceAll('-', '')}`
  await mongoose.connect(process.env.MONGO_TEST_URI, { dbName, serverSelectionTimeoutMS: 5000 })
  const sessionStore = MongoStore.create({ mongoUrl: process.env.MONGO_TEST_URI, dbName })
  let server
  t.after(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve))
      await sessionStore.close()
      await mongoose.connection.dropDatabase()
    } finally {
      await mongoose.disconnect()
    }
  })
  const password = 'test-password'
  const passwordHash = await hashPassword(password)
  await User.create(['requester', 'another', 'agent'].map((name) => ({
    name, email: `${name}@example.com`, role: name === 'agent' ? 'agent' : 'requester', passwordHash,
  })))
  const contexts = []
  let providerDown = false
  const secret = 'integration-test-only-session-secret'
  const appOrigin = 'https://support.example.com'
  server = createApp({
    sessionStore,
    secret,
    appOrigin,
    investigationTiming: { debounceMs: 100, cooldownMs: 100 },
    openRouter: {
      key: 'test', model: 'test/model',
      fetchRequest: async (_url, { body }) => {
        if (providerDown) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
        const request = JSON.parse(body)
        const context = JSON.parse(request.messages[1].content)
        contexts.push(context)
        const report = { source: 'description', quote: context.description }
        const question = { topic: 'download-behavior', informationType: 'observed-behavior',
          question: 'What happens when you select Download?', asked: null }
        const response = (output) => Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] })
        if (request.response_format.json_schema?.name === 'ticket_public_draft') {
          return response({ outstanding: [question], answered: [], publicSteps: [] })
        }
        const result = { outcome: 'INVESTIGATION_REQUIRED', summary: [report], facts: [report], missing: [],
          causes: [], priority: 'P2', category: 'Billing', tags: ['billing'], nextActions: ['Review invoice export logs.'],
          troubleshooting: [], outstanding: [], answered: [], solution: null }
        if (context.description === 'I am unable to download my invoice.') {
          return response({ ...result, outcome: 'NEEDS_INFORMATION', priority: null, outstanding: [question], missing: ['Observed download behavior'] })
        }
        if (context.description.includes('15 MB PDF')) {
          return response({ ...result, outcome: 'SOLUTION_AVAILABLE', category: 'Uploads', priority: 'P3', tags: ['data'],
            solution: { cause: { source: 'description', quote: 'maximum file size of 10 MB' },
              steps: ['Upload a copy within the 10 MB limit.'], confirmedFix: null, publicFix: null } })
        }
        if (context.description.includes('All employees')) {
          return response({ ...result, priority: 'P1', category: 'Authentication', tags: ['authentication'],
            nextActions: ['Verify the sign-in outage and inspect the production release logs.'] })
        }
        return response(result)
      },
    },
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}/api`

  function call(path, { cookie, role, method = 'GET', body, headers } = {}) {
    return fetch(base + (role ? `/${role}` : '') + path, {
      method,
      headers: {
        'X-Forwarded-Proto': 'https', ...headers,
        ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  }

  async function login(name, cookie) {
    const response = await call('/auth/login', { cookie, method: 'POST', body: { email: `${name}@example.com`, password } })
    assert.equal(response.status, 200)
    const user = await response.json()
    const cookies = response.headers.getSetCookie()
    const session = cookies.find((value) => value.startsWith(`incident.${user.role}.sid=`))
    assert.match(session, /; Path=\/api; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$/)
    return { cookie: session.split(';')[0], cookies, role: user.role, user }
  }

  const guestSession = await call('/auth/me', { role: 'requester' })
  assert.equal(guestSession.status, 200)
  assert.equal(await guestSession.json(), null)
  assert.equal(guestSession.headers.get('set-cookie'), null)
  assert.equal((await call('/tickets', { role: 'requester' })).status, 401)

  const another = await login('another')
  const legacyId = randomUUID()
  const legacyExpires = new Date(Date.now() + 60_000)
  await mongoose.connection.collection('sessions').insertOne({
    _id: legacyId, expires: legacyExpires,
    session: JSON.stringify({ userId: another.user._id, cookie: { expires: legacyExpires } }),
  })
  const legacySignature = createHmac('sha256', secret).update(legacyId).digest('base64').replace(/=+$/, '')
  const legacyCookie = `incident.sid=${encodeURIComponent(`s:${legacyId}.${legacySignature}`)}`
  assert.equal(await (await call('/auth/me', { role: 'requester', cookie: legacyCookie })).json(), null)
  assert.equal((await call('/tickets', { role: 'agent', cookie: legacyCookie })).status, 401)

  const requesterLogin = await login('requester', `${another.cookie}; ${legacyCookie}`)
  assert.notEqual(requesterLogin.cookie, another.cookie)
  assert.ok(requesterLogin.cookies.some((value) => /^incident\.sid=; Path=\/; Expires=/.test(value)))
  assert.equal(await (await call('/auth/me', another)).json(), null)
  const secondRequester = await login('another')
  const agentLogin = await login('agent', requesterLogin.cookie)
  assert.equal(agentLogin.cookies.length, 1)
  const bothCookies = `${requesterLogin.cookie}; ${agentLogin.cookie}`
  const requester = { ...requesterLogin, cookie: bothCookies }
  const agent = { ...agentLogin, cookie: bothCookies }
  for (const scope of [requester, agent]) {
    assert.deepEqual(await (await call('/auth/me', scope)).json(), scope.user)
  }
  assert.equal((await call('/auth/me', { cookie: bothCookies })).status, 404)
  assert.equal((await call('/tickets', { cookie: bothCookies })).status, 404)
  assert.equal((await call('/agents', { role: 'agent', cookie: requesterLogin.cookie })).status, 401)
  const renamedAgentCookie = agentLogin.cookie.replace('incident.agent.sid', 'incident.requester.sid')
  assert.equal((await call('/tickets', { role: 'requester', cookie: renamedAgentCookie })).status, 401)
  for (const headers of [{ Origin: 'https://untrusted.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await call('/auth/logout', { ...agent, method: 'POST', headers })).status, 403)
  }
  const input = { title: 'Invoice PDF is blank', description: 'Our team cannot export invoices from the billing page.' }
  assert.equal((await call('/tickets', { ...requester, method: 'POST', body: { title: 'A' } })).status, 400)
  const created = await call('/tickets', { ...requester, method: 'POST', body: input, headers: { Origin: appOrigin } })
  assert.equal(created.status, 201)
  const { _id, number } = await created.json()
  const path = `/tickets/${_id}`
  assert.equal((await Ticket.findById(_id)).number, number)
  assert.equal((await call(path, secondRequester)).status, 404)
  await Ticket.collection.updateOne({ _id: new mongoose.Types.ObjectId(_id) }, {
    $set: { suggestion: { priority: 'P1', questions: ['Legacy question?'] }, triageRevision: 2 },
  })
  assert.equal((await (await call(path, agent)).json()).suggestion, undefined)
  assert.equal((await call(path + '/triage', { ...agent, method: 'POST' })).status, 404)
  const found = await (await call(`/tickets?q=IQ-${number}`, agent)).json()
  assert.equal(found.total, 1)
  assert.equal((await call(path + '/analysis', { ...requester, method: 'POST' })).status, 403)
  const generated = await Promise.all([1, 2].map(() => call(path + '/analysis', { ...agent, method: 'POST' })))
  assert.ok(generated.some(({ status }) => status === 202))
  assert.ok(generated.every(({ status }) => status === 202 || status === 204))
  let analysis
  for (let attempt = 0; attempt < 50; attempt++) {
    analysis = await (await call(path + '/analysis', agent)).json()
    if (analysis.current) break
    await delay(100)
  }
  assert.equal(analysis.latest?.output.priority, 'P2')
  assert.equal((await call(path + '/analysis', { ...agent, method: 'POST' })).status, 204)
  assert.equal((await Ticket.findById(_id)).priority, null)
  const approval = { analysisRevision: analysis.revision, priority: 'P3', tags: ['billing'] }
  assert.equal((await call(path, { ...agent, method: 'PATCH', body: approval })).status, 204)
  assert.equal((await Ticket.findById(_id)).priority, 'P3')
  assert.equal((await call(path, { ...agent, method: 'PATCH', body: approval })).status, 409)
  assert.equal(contexts.length, 1)
  assert.equal(contexts[0].description, input.description)
  assert.equal((await Ticket.collection.findOne({ _id: new mongoose.Types.ObjectId(_id) })).suggestion.priority, 'P1')
  assert.equal((await call(path, { ...agent, method: 'PATCH', body: { status: 'Resolved' } })).status, 400)
  assert.equal((await call(path + '/messages', {
    ...agent, method: 'POST', body: { visibility: 'internal', body: 'Private debugging details.' },
  })).status, 201)
  assert.equal((await call(path + '/messages', {
    ...agent, method: 'POST', body: { visibility: 'public', body: 'We repaired invoice exports.' },
  })).status, 201)
  const messages = await (await call(path + '/messages', requester)).json()
  assert.equal(messages.length, 1)
  assert.equal(messages[0].visibility, 'public')
  assert.equal((await call(path, {
    ...agent, method: 'PATCH', body: { status: 'Resolved', resolution: 'Repaired invoice exports.', assignee: agent.user._id },
  })).status, 204)
  const resolved = await (await call(path, requester)).json()
  assert.equal(resolved.status, 'Resolved')
  assert.equal(resolved.resolution, 'Repaired invoice exports.')
  assert.equal(resolved.history, undefined)
  assert.equal((await call(path + '/reopen', { ...requester, method: 'POST' })).status, 204)
  const reopened = await (await call(path, agent)).json()
  assert.equal(reopened.status, 'Open')
  assert.equal(reopened.history.at(-1).action, 'Reopened ticket')

  const lessBusy = await User.create({ name: 'Second support agent', email: 'second-agent@example.com', role: 'agent', passwordHash })
  async function createSample(title, description) {
    const result = await call('/tickets', { ...requester, method: 'POST', body: { title, description } })
    assert.equal(result.status, 201)
    return result.json()
  }
  async function analyzeSample(sample) {
    const endpoint = '/tickets/' + sample._id + '/analysis'
    assert.equal((await call(endpoint, { ...agent, method: 'POST' })).status, 202)
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await (await call(endpoint, agent)).json()
      if (result.current) return result.latest.output
      await delay(60)
    }
    assert.fail('Investigation did not complete for IQ-' + sample.number)
  }
  const similar = await createSample('Invoice download fails', 'I cannot download the invoice from the billing page.')
  const invoice = await createSample('Invoice download fails', 'I am unable to download my invoice.')
  await Ticket.updateOne({ _id }, { $set: { status: 'In Progress', priority: 'P1' } })
  await Ticket.updateOne({ _id: similar._id }, { $set: { status: 'Resolved', assignee: lessBusy._id, priority: 'P1' } })
  const billing = await analyzeSample(invoice)
  assert.equal(billing.outcome, 'NEEDS_INFORMATION')
  assert.equal(billing.questions.length, 1)
  assert.ok(billing.nextActions.length)
  assert.equal(billing.assignee._id, lessBusy.id)
  assert.equal(billing.assignee.active, 0)
  assert.equal(billing.assignee.critical, 0)
  assert(billing.relatedTickets.some((item) => item.number === similar.number && item.reason))
  const relationships = await (await call('/tickets/' + invoice._id + '/related', agent)).json()
  assert.deepEqual(relationships.links, [])
  assert.equal((await Ticket.findById(invoice._id)).assignee, null)
  const pdf = await analyzeSample(await createSample('File upload limit', 'I cannot upload a 15 MB PDF because the application displays a maximum file size of 10 MB. Smaller files upload successfully.'))
  assert.equal(pdf.outcome, 'SOLUTION_AVAILABLE')
  assert.deepEqual(pdf.questions, [])
  assert.match(pdf.publicReply, /10 MB/)
  const outage = await analyzeSample(await createSample('Sign-in outage after release', 'All employees are unable to sign in after the latest production release.'))
  assert.equal(outage.priority, 'P1')
  assert.match(outage.majorIncident, /major incident/)
  assert.match(outage.nextActions[0], /release logs/)
  await Article.create([
    { title: 'Diagnose upload HTTP 413', summary: 'Check PDF upload size limits.', content: 'Compare permitted test uploads and inspect the gateway logs.', status: 'published' },
    { title: 'Confidential upload HTTP 413', summary: 'Private draft.', content: 'Private.', status: 'draft' },
    { title: 'Invoice branding', summary: 'Change a company logo.', content: 'Use the branding settings.', status: 'published' },
  ])
  providerDown = true
  const upload = await createSample('Unable to upload PDF', 'I am unable to upload a PDF file.')
  const uploadPath = '/tickets/' + upload._id
  const clarification = await analyzeSample(upload)
  assert.equal(clarification.source, 'fallback')
  assert.equal(clarification.outcome, 'NEEDS_INFORMATION')
  const initialUpload = await (await call(uploadPath + '/analysis', agent)).json()
  assert.match(initialUpload.issue, /rate limiting/)
  assert.equal((await call(uploadPath + '/messages', { ...agent, method: 'POST',
    body: { body: clarification.publicReply, analysisRevision: initialUpload.revision } })).status, 201)
  assert.equal((await call(uploadPath, { ...agent, method: 'PATCH', body: { status: 'Waiting for Requester' } })).status, 204)
  const evidence = 'PDF files larger than 5 MB fail to upload with HTTP 413. Smaller files upload successfully. Three employees have reported this issue.'
  assert.equal((await call(uploadPath + '/messages', { ...requester, method: 'POST', body: { body: evidence } })).status, 201)
  const updatedUpload = await (await call(uploadPath + '/analysis', agent)).json()
  assert.equal(updatedUpload.pending, false)
  assert.equal(updatedUpload.current, false)
  const observed = await analyzeSample(upload)
  assert.equal(observed.outcome, 'INVESTIGATION_REQUIRED')
  assert.deepEqual(observed.questions, [])
  assert.match(observed.possibleCauses.join(' '), /request-body limit/)
  assert.deepEqual(observed.knowledgeBase.map(({ title }) => title), ['Diagnose upload HTTP 413'])
  const upgrade = await (await call(uploadPath + '/analysis', agent)).json()
  const { priority, category, tags, assignee } = observed
  assert.equal((await call(uploadPath, { ...agent, method: 'PATCH',
    body: { analysisRevision: upgrade.revision, priority, category, tags, assignee: assignee._id } })).status, 204)
  const savedUpload = await Ticket.findById(upload._id).lean()
  assert.equal(savedUpload.status, 'Waiting for Requester')
  assert.equal(savedUpload.category, 'Uploads')
  assert.equal(String(savedUpload.assignee), assignee._id)
  assert.equal(savedUpload.description, 'I am unable to upload a PDF file.')

  const blank = await analyzeSample(await createSample('Invoice download returns a blank PDF',
    'Multiple invoices generate blank PDF files when downloaded. The problem continues across browsers.'))
  assert.equal(blank.outcome, 'INVESTIGATION_REQUIRED')
  assert.match(blank.troubleshooting.join(' '), /rendering errors/)
  assert.doesNotMatch(blank.publicReply, /upload/i)
  assert.deepEqual(blank.knowledgeBase, [])
  providerDown = false
  const now = Date.now()
  await Ticket.updateOne({ _id: invoice._id }, { $set: { sla: {
    startedAt: new Date(now - 45 * 60_000), warningPercent: 75, responseDue: new Date(now + 10 * 60_000),
    resolutionDue: new Date(now + 120 * 60_000),
  } } })
  const center = await (await call('/action-center', agent)).json()
  assert.equal(center.metrics.critical, 1)
  assert.equal(center.metrics['sla-risk'], 1)
  assert.equal((await (await call('/tickets?focus=sla-risk', agent)).json()).items[0]._id, invoice._id)
  const critical = await (await call('/tickets?focus=critical', agent)).json()
  assert.equal(critical.total, center.metrics.critical)
  assert.equal((await call('/action-center', requester)).status, 403)

  const requesterLogout = await call('/auth/logout', { ...requester, method: 'POST' })
  assert.equal(requesterLogout.status, 204)
  assert.match(requesterLogout.headers.get('set-cookie'), /^incident\.requester\.sid=; Path=\/api;/)
  assert.equal((await call('/tickets', requester)).status, 401)
  assert.deepEqual(await (await call('/auth/me', agent)).json(), agent.user)

  // The same browser is now signed in as the agent first.
  const reverseRequester = await login('requester', agentLogin.cookie)
  const reverseCookies = `${agentLogin.cookie}; ${reverseRequester.cookie}`
  assert.deepEqual(await (await call('/auth/me', { ...agent, cookie: reverseCookies })).json(), agent.user)
  assert.deepEqual(await (await call('/auth/me', { ...requester, cookie: reverseCookies })).json(), requester.user)
  const agentLogout = await call('/auth/logout', { ...agent, cookie: reverseCookies, method: 'POST' })
  assert.equal(agentLogout.status, 204)
  assert.match(agentLogout.headers.get('set-cookie'), /^incident\.agent\.sid=; Path=\/api;/)
  assert.equal((await call(path, { ...agent, cookie: reverseCookies })).status, 401)
  assert.equal((await call(path, { ...requester, cookie: reverseCookies })).status, 200)

  const nextAgent = await login('agent', reverseRequester.cookie)
  const requesterId = decodeURIComponent(reverseRequester.cookie.split('=')[1]).slice(2).split('.')[0]
  const expired = await mongoose.connection.collection('sessions').updateOne(
    { _id: requesterId }, { $set: { expires: new Date(Date.now() - 1000) } },
  )
  assert.equal(expired.matchedCount, 1)
  const expiredCookies = `${reverseRequester.cookie}; ${nextAgent.cookie}`
  assert.equal(await (await call('/auth/me', { ...requester, cookie: expiredCookies })).json(), null)
  assert.equal((await call(path, { ...requester, cookie: expiredCookies })).status, 401)
  assert.equal((await call(path, { ...nextAgent, cookie: expiredCookies })).status, 200)

  await User.updateOne({ _id: nextAgent.user._id }, { role: 'requester' })
  assert.equal((await call('/agents', nextAgent)).status, 401)
})
