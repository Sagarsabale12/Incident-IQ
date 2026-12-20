import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import MongoStore from 'connect-mongo'
import mongoose from 'mongoose'
import { chromium, devices } from 'playwright-core'
import { createApp } from '../app.js'
import { User } from '../models.js'
import { hashPassword } from '../password.js'

test('desktop and mobile workflows in Chromium', {
  skip: !(process.env.MONGO_TEST_URI && process.env.TEST_BROWSER_EXECUTABLE) && 'Set MONGO_TEST_URI and TEST_BROWSER_EXECUTABLE after building.',
  timeout: 120_000,
}, async (t) => {
  const dbName = 'incident_browser_test_' + randomUUID().replaceAll('-', '')
  await mongoose.connect(process.env.MONGO_TEST_URI, { dbName, serverSelectionTimeoutMS: 5000 })
  const sessionStore = MongoStore.create({ mongoUrl: process.env.MONGO_TEST_URI, dbName })
  const storage = await mkdtemp(join(tmpdir(), 'incident-browser-test-'))
  const requests = []
  const staleStarted = Promise.withResolvers()
  const releaseStale = Promise.withResolvers()
  const pdfDescription = 'I am unable to upload a PDF file.'
  const replies = [
    'Using the employee portal version 2.1.0.',
    'The PDF file is 15 MB.',
    'The application displays "Maximum file size exceeded. The upload limit is 10 MB."',
    'Smaller PDF files upload successfully.',
    'The issue affects one known user in production.',
  ]
  const cause = 'The upload limit is 10 MB.'
  const testedFix = 'Compressed the PDF to 8 MB and verified that it uploaded successfully.'
  const observation = 'Agent observed that the upload control stays available.'
  const compressionReply = 'The larger PDF succeeds after compression.'
  const supportFinding = 'I reproduced the limit warning on a test PDF.'
  const questions = [
    { topic: 'file-size', informationType: 'file-size', question: 'How large is the PDF you are trying to upload?', asked: null },
    { topic: 'error-message', informationType: 'error-message', question: 'What error message appears when you upload the PDF?', asked: null },
  ]
  const step = 'Compress the PDF below 10 MB and upload the copy.'
  let held = false
  let failures = 0
  const openRouter = { key: 'mock', model: 'test/model', fetchRequest: async (_url, { body }) => {
    const request = JSON.parse(body)
    const input = JSON.parse(request.messages[1].content)
    const name = request.response_format?.json_schema?.name
    requests.push({ name, input })
    const respond = (draft) => Response.json({ choices: [{ message: { content: JSON.stringify(draft) } }] })
    if (name === 'workspace_answer') {
      if (/Summarize/.test(input.request)) return respond({ answer: 'Support replied: ' + input.conversation.at(-1).text, ticketDraft: null })
      if (/Help me draft/.test(input.request)) return respond({ answer: 'What happened when you tried to download an invoice?', ticketDraft: null })
      assert(input.dialogue.some(({ text }) => /Help me draft/.test(text)))
      return respond({ answer: 'Here is a draft you can review.', ticketDraft: {
        title: 'Unable to download invoice', description: 'I select Download on my invoice and the page shows a blank screen.',
      } })
    }
    if (name === 'incident_postmortem') return respond({ summary: input.tickets[0].description, rootCause: '', resolution: '', prevention: 'Review release verification.' })
    const exact = (reply) => {
      const message = input.conversation.find(({ text }) => text === reply)
      return message && { source: message.source, quote: reply }
    }
    const answers = [exact(replies[1]), exact(replies[2])]
    const answered = questions.flatMap(({ asked, ...question }, index) => answers[index] ? [{ ...question, answer: answers[index] }] : [])
    if (name === 'ticket_public_draft') {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ outstanding: [], answered, publicSteps: [step] }) } }] })
    }
    if (failures > 0) { failures--; return new Response(null, { status: 503 }) }
    const report = { source: 'description', quote: input.description }
    const ready = replies.every(exact)
    const started = input.conversation.some(({ role }) => role === 'requester')
    const supported = exact(supportFinding)
    const verified = input.verifiedFindings[0]
    let next = ready ? step : 'Ask for the PDF size and the exact error.'
    if (supported) next = 'Check the configured limit against the reproduced warning.'
    if (started && !held) {
      held = true
      staleStarted.resolve()
      await releaseStale.promise
      next = 'Stale provider response must never appear.'
    }
    const facts = [report, ...replies.map(exact).filter(Boolean), ...(verified ? [{ source: verified.source, quote: cause }] : [])]
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      outcome: ready ? 'SOLUTION_AVAILABLE' : 'NEEDS_INFORMATION', category: 'Uploads', tags: ['data'],
      summary: facts.slice(0, 4), facts: [...facts, { source: 'description', quote: 'Invented outage' }, { source: 'observation-1', quote: observation }],
      missing: ready ? [] : ['PDF size and exact error'], outstanding: ready ? [] : questions, answered,
      nextActions: [verified ? 'Review the verified upload result.' : next], troubleshooting: [step],
      causes: ready ? [] : ['A file size limit may be rejecting the upload.'], priority: ready ? 'P3' : null,
      solution: ready ? { cause: { source: verified?.source ?? answers[1].source, quote: cause }, steps: [step],
        confirmedFix: verified ? { source: verified.source, quote: testedFix } : null, publicFix: exact(compressionReply) ?? null } : null,
    }) } }] })
  } }
  const server = createApp({ sessionStore, secret: 'isolated-browser-test-session-key', environment: { ATTACHMENT_DIR: storage }, openRouter,
    investigationTiming: { debounceMs: 250, cooldownMs: 150 } }).listen(0, '127.0.0.1')
  let browser
  t.after(async () => {
    releaseStale.resolve()
    await browser?.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await sessionStore.close()
    await mongoose.connection.dropDatabase()
    await mongoose.disconnect()
    for (const file of await readdir(storage)) if (/^[a-f0-9-]{36}$/.test(file)) await unlink(join(storage, file))
    await rmdir(storage)
  })
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const password = 'BrowserPassword123!'
  const passwordHash = await hashPassword(password)
  await User.create([
    { name: 'Browser Agent', email: 'agent@browser.invalid', role: 'agent', passwordHash },
    { name: 'Browser Requester', email: 'requester@browser.invalid', role: 'requester', passwordHash },
  ])
  browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER_EXECUTABLE, headless: true })
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
  desktop.setDefaultTimeout(12_000)
  const findings = []
  function observe(page) {
    page.on('pageerror', (error) => { findings.push(error.message); t.diagnostic(error.stack) })
    page.on('console', (message) => { if (message.type() === 'error') { findings.push(message.text()); t.diagnostic(message.text()) } })
    page.on('response', (response) => { if (response.status() >= 500) findings.push(String(response.status()) + ' ' + response.url()) })
  }
  async function login(page, workspace) {
    observe(page)
    await page.goto(origin + '/signin')
    await page.getByLabel('Email').fill(workspace + '@browser.invalid')
    await page.getByLabel('Password', { exact: true }).fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.waitForURL('**/' + workspace)
  }
  const requester = await desktop.newPage()
  const agent = await desktop.newPage()
  await login(requester, 'requester')
  await login(agent, 'agent')
  await agent.getByRole('heading', { name: 'Action Center' }).waitFor()
  await requester.getByRole('button', { name: 'New ticket', exact: true }).click()
  await requester.getByLabel('Title', { exact: true }).fill('Browser VPN test')
  await requester.getByLabel('Description', { exact: true }).fill('The browser VPN test displays a connection error.')
  await requester.getByRole('button', { name: 'Create ticket', exact: true }).click()
  await requester.getByRole('dialog').getByRole('heading', { name: 'Browser VPN test' }).waitFor()
  await agent.getByRole('button', { name: /New tickets today/ }).click()
  await agent.getByRole('button', { name: /IQ-1.*Browser VPN test/ }).click()
  const drawer = agent.getByRole('dialog')
  await drawer.getByLabel('Reply', { exact: true }).fill('Try reconnecting to the VPN.')
  await drawer.getByRole('button', { name: 'Send reply' }).click()
  await drawer.getByText('Try reconnecting to the VPN.', { exact: true }).waitFor()
  await requester.getByText('Try reconnecting to the VPN.', { exact: true }).waitFor()
  await requester.getByRole('button', { name: 'Ask IncidentIQ AI about this ticket' }).click()
  await requester.getByRole('button', { name: 'Summarize the latest updates on this ticket' }).click()
  await requester.getByRole('log').getByText(/Try reconnecting to the VPN/).waitFor()
  await requester.getByRole('button', { name: 'Close AI assistant' }).click()
  await requester.getByRole('button', { name: 'IncidentIQ AI', exact: true }).click()
  await requester.getByRole('button', { name: 'Help me draft a ticket' }).click()
  await requester.getByRole('log').getByText('What happened when you tried to download an invoice?').waitFor()
  await requester.getByLabel('Message IncidentIQ AI').fill('The invoice screen turns blank when I select Download.')
  await requester.getByRole('button', { name: 'Send message' }).click()
  await requester.getByRole('button', { name: 'Use this draft' }).click()
  assert.equal(await requester.getByRole('dialog').getByLabel('Title').inputValue(), 'Unable to download invoice')
  assert.equal(await requester.getByRole('dialog').getByLabel('Software version').count(), 0)
  await requester.getByRole('button', { name: 'Cancel', exact: true }).click()
  await requester.getByRole('button', { name: 'New ticket', exact: true }).click()
  await requester.getByLabel('Title', { exact: true }).fill('Browser PDF upload test')
  await requester.getByLabel('Description', { exact: true }).fill(pdfDescription)
  const createdPdf = requester.waitForResponse((response) => response.url().endsWith('/api/requester/tickets') && response.status() === 201)
  await requester.getByRole('button', { name: 'Create ticket', exact: true }).click()
  const { _id: pdfId } = await (await createdPdf).json()
  const pdfPath = '/tickets/' + pdfId
  const agentGet = (suffix = '') => agent.request.get(origin + '/api/agent' + pdfPath + suffix)
  const requesterGet = (suffix = '') => requester.request.get(origin + '/api/requester' + pdfPath + suffix)
  const analysis = async () => (await agentGet('/analysis')).json()
  const panel = drawer.getByRole('region', { name: 'AI Investigation' })
  await agent.getByRole('button', { name: 'Close ticket', exact: true }).click()
  await agent.getByRole('button', { name: /IQ-2.*Browser PDF upload test/ }).click()

  async function internalNote(text, access = '') {
    await drawer.locator('.drawer-body[aria-busy="false"]').waitFor()
    await drawer.getByLabel('Message type').selectOption('internal')
    await drawer.getByLabel('AI investigation access').selectOption(access)
    await drawer.getByLabel('Internal note', { exact: true }).fill(text)
    await drawer.getByRole('button', { name: 'Add note', exact: true }).click()
    await drawer.locator('.message.internal').getByText(text, { exact: true }).waitFor()
  }
  const privateNote = 'PRIVATE internal observation for the support team only.'
  assert.equal(await panel.count(), 1)
  assert.equal(await drawer.getByRole('heading', { name: /AI Triage|AI Analysis/i }).count(), 0)
  await internalNote(privateNote)
  await drawer.getByLabel('Category', { exact: true }).fill('Manual category')
  await panel.getByRole('button', { name: 'Analyze ticket with AI' }).click()
  await panel.getByText('Needs information', { exact: true }).first().waitFor()
  const initial = await analysis()
  assert.equal(initial.latest.output.outcome, 'NEEDS_INFORMATION')
  assert.equal(await drawer.getByText('Investigation fields', { exact: true }).count(), 0)
  assert.equal(await drawer.getByLabel('Category', { exact: true }).inputValue(), 'Manual category')
  await drawer.getByRole('button', { name: 'Discard AI changes' }).click()
  assert.equal(await drawer.getByLabel('Category', { exact: true }).inputValue(), 'Manual category')
  await panel.getByRole('button', { name: 'Analyze ticket with AI' }).click()
  await drawer.getByLabel('Category', { exact: true }).fill('Uploads')
  assert.equal(initial.latest.output.summary, pdfDescription)
  assert.equal(initial.latest.output.questions.length, 2)
  assert.equal(initial.latest.output.priority, null)
  assert.deepEqual(await (await requesterGet('/messages')).json(), [])
  assert.equal((await requesterGet('/analysis')).status(), 403)
  assert.equal((await requester.request.post(origin + '/api/requester' + pdfPath + '/analysis')).status(), 403)
  await panel.getByRole('button', { name: 'Use draft in conversation' }).click()
  assert.match(await drawer.getByLabel('Reply', { exact: true }).inputValue(), /How large is the PDF/)
  assert.equal(await drawer.getByLabel('Assignee').locator('option:checked').textContent(), 'Browser Agent')
  await drawer.getByRole('button', { name: 'Save changes' }).click()
  await drawer.getByText('Review the AI draft before saving.').waitFor({ state: 'hidden' })
  const approved = await analysis()
  assert.equal(approved.revision, initial.revision + 1)
  assert.equal(approved.current, true)
  assert.deepEqual(await (await requesterGet('/messages')).json(), [])
  await drawer.getByRole('button', { name: 'Send reply' }).click()
  const requesterDrawer = requester.getByRole('dialog')
  await requesterDrawer.getByText(/How large is the PDF/).waitFor()
  assert.equal(await requesterDrawer.getByText(privateNote).count(), 0)
  await drawer.locator('select[name=status]').selectOption('Waiting for Requester')
  await drawer.getByRole('button', { name: 'Save changes' }).click()
  await requesterDrawer.getByText('Waiting for Requester', { exact: true }).first().waitFor()

  await requesterDrawer.getByLabel('Reply', { exact: true }).fill(replies[0])
  await requesterDrawer.locator('.message-form input[type=file]').setInputFiles({
    name: 'error.txt', mimeType: 'text/plain', buffer: Buffer.from('PRIVATE attachment bytes kept in the ticket.'),
  })
  await requesterDrawer.getByRole('button', { name: 'Send reply' }).click()
  await panel.getByText(/Ticket information changed/).waitFor()
  await panel.getByRole('button', { name: 'Analyze ticket with AI' }).click()
  await Promise.race([staleStarted.promise, delay(10_000, undefined, { ref: false }).then(() => assert.fail('Requester reply did not start an updated analysis.'))])
  await requesterDrawer.getByText(replies[0], { exact: true }).waitFor()
  for (const reply of replies.slice(1)) {
    await requesterDrawer.locator('.drawer-body[aria-busy="false"]').waitFor()
    await requesterDrawer.getByLabel('Reply', { exact: true }).fill(reply)
    await requesterDrawer.getByRole('button', { name: 'Send reply' }).click()
    await requesterDrawer.getByText(reply, { exact: true }).waitFor()
  }
  releaseStale.resolve()
  await panel.getByRole('button', { name: 'Analyze ticket with AI' }).click()
  await panel.getByText('Solution available', { exact: true }).first().waitFor()
  await drawer.getByRole('link', { name: 'error.txt' }).waitFor()
  const updated = await analysis()
  assert(updated.latest.revision > initial.latest.revision)
  assert.equal(updated.latest.output.outcome, 'SOLUTION_AVAILABLE')
  assert.deepEqual(updated.latest.output.questions, [])
  assert.equal(updated.latest.output.answeredQuestions.length, 2)
  assert.match(updated.latest.output.publicReply, /10 MB/)
  assert.doesNotMatch(updated.latest.output.publicReply, /How large|What error/)
  assert.equal(requests.filter(({ name }) => name === 'ticket_public_draft').length, 0)
  assert.equal(updated.history.length, 1)
  assert.doesNotMatch(JSON.stringify(updated), /Stale provider response|Invented outage/)
  const finalInput = requests.at(-1).input
  assert.deepEqual(finalInput.conversation.filter(({ role }) => role === 'requester').map(({ text }) => text), replies)
  assert.equal(finalInput.latestRequesterReply.text, replies.at(-1))
  assert.equal(finalInput.ticketRevision, updated.revision)
  assert.equal(finalInput.previousAnalysis.outcome, 'NEEDS_INFORMATION')
  const savedReplies = await (await requesterGet('/messages')).json()
  assert.deepEqual(savedReplies.slice(1).map(({ body }) => body), replies)
  const protectedCalls = JSON.stringify(requests)
  assert.match(protectedCalls, /"type":"text\/plain","bytes":/)
  assert.doesNotMatch(protectedCalls, /PRIVATE|browser\.invalid|error\.txt/)
  const notifications = await (await agent.request.get(origin + '/api/agent/notifications')).json()
  assert(notifications.items.some((item) => item.event === 'Requester replied' && item.ticket === pdfId))

  const callCount = requests.length
  const requestReply = (body) => requester.request.post(origin + '/api/requester' + pdfPath + '/messages', { data: { body } })
  assert.equal((await requestReply(replies[0])).status(), 201)
  assert.equal((await requestReply('Thanks!')).status(), 201)
  assert.equal((await agent.request.post(origin + '/api/agent' + pdfPath + '/analysis')).status(), 204)
  await delay(400)
  assert.equal(requests.length, callCount)
  assert.equal((await analysis()).revision, updated.revision)

  const staleSend = await agent.request.post(origin + '/api/agent' + pdfPath + '/messages', {
    data: { body: initial.latest.output.publicReply, analysisRevision: initial.latest.revision },
  })
  assert.equal(staleSend.status(), 409)
  await panel.getByRole('button', { name: 'Use draft in conversation' }).click()
  assert.match(await drawer.getByLabel('Reply', { exact: true }).inputValue(), /10 MB/)
  assert.equal((await (await requesterGet('/messages')).json()).length, savedReplies.length + 2)
  await drawer.getByRole('button', { name: 'Send reply' }).click()
  await requesterDrawer.getByText(updated.latest.output.publicReply, { exact: true }).waitFor()
  await panel.getByText('Solution available', { exact: true }).first().waitFor()
  const sent = await analysis()
  assert.equal(sent.latest.output.publicReply, null)
  assert.equal(requests.length, callCount)

  failures = 3
  assert.equal((await requestReply(compressionReply)).status(), 201)
  await panel.getByText(/Ticket information changed/).waitFor()
  await panel.getByRole('button', { name: 'Analyze ticket with AI' }).click()
  await panel.getByText(/OpenRouter returned a service error/).waitFor()
  await panel.getByText('Evidence-based fallback').waitFor()
  assert.equal((await analysis()).latest.output.source, 'fallback')
  await drawer.getByLabel('Message type').selectOption('public')
  await drawer.getByLabel('Reply', { exact: true }).fill(supportFinding)
  await drawer.getByRole('button', { name: 'Send reply' }).click()
  await requesterDrawer.getByText(supportFinding, { exact: true }).waitFor()
  await panel.getByText(/Ticket information changed/).waitFor()
  await panel.getByRole('button', { name: 'Analyze ticket with AI' }).click()
  await panel.getByText('Check the configured limit against the reproduced warning.').waitFor()
  const supportUpdate = await analysis()
  assert.equal(supportUpdate.latest.output.outcome, 'SOLUTION_AVAILABLE')

  await internalNote(observation, 'observation')
  await internalNote(cause + ' ' + testedFix, 'verified')
  await panel.getByText(/Ticket information changed/).waitFor()
  await panel.getByRole('button', { name: 'Analyze ticket with AI' }).click()
  const resolutionDraft = [cause, testedFix, compressionReply].join('\n')
  await agent.waitForFunction((expected) => document.querySelector('textarea[name="resolution"]')?.value === expected, resolutionDraft)
  const verified = await analysis()
  assert.equal(verified.latest.output.outcome, 'SOLUTION_AVAILABLE')
  assert(verified.latest.output.confirmed.some(({ quote, source }) => quote === cause && source === 'Agent-verified finding'))
  assert.equal(verified.latest.output.resolution, resolutionDraft)
  assert.equal(verified.latest.output.questions.length, 0)
  assert.match(verified.latest.output.publicReply, /succeeds after compression/)
  assert.ok(verified.history.some(({ revision }) => revision === sent.latest.revision))
  assert.match(JSON.stringify(requests.at(-1).input.observations), /upload control stays available/)
  const untouched = await (await requesterGet()).json()
  assert.equal(untouched.description, pdfDescription)
  assert.equal(untouched.status, 'Waiting for Requester')
  assert.equal(untouched.priority, null)
  assert.equal(untouched.assignee?.name, 'Browser Agent')
  assert.equal(untouched.resolution, '')
  assert.equal(untouched.investigation, undefined)
  assert.equal(untouched.investigationReview, undefined)
  const publicConversation = await (await requesterGet('/messages')).json()
  assert.doesNotMatch(JSON.stringify(publicConversation), /PRIVATE|verified that it uploaded/)
  await panel.getByRole('button', { name: 'Use draft in conversation' }).click()
  assert.match(await drawer.getByLabel('Reply', { exact: true }).inputValue(), /succeeds after compression/)
  assert.deepEqual(await (await requesterGet('/messages')).json(), publicConversation)
  await drawer.getByRole('button', { name: 'Discard AI reply' }).click()
  await panel.getByText('Previous analysis history').click()
  await panel.getByText(/Outdated$/).first().waitFor()
  assert.equal(await drawer.getByRole('textbox', { name: 'Resolution summary', exact: true }).inputValue(), resolutionDraft)
  await drawer.getByLabel('Status').selectOption('Resolved')
  agent.once('dialog', (dialog) => dialog.accept())
  await drawer.getByRole('button', { name: 'Save changes' }).click()
  await requesterDrawer.getByText(testedFix).waitFor()
  const resolvedPdf = await (await requesterGet()).json()
  assert.equal(resolvedPdf.description, pdfDescription)
  assert.equal(resolvedPdf.status, 'Resolved')
  assert.equal(resolvedPdf.priority, 'P3')
  assert.equal(resolvedPdf.category, 'Uploads')
  assert.deepEqual(resolvedPdf.tags, ['data'])
  await requesterDrawer.getByRole('radio', { name: '5 stars', exact: true }).check()
  await requesterDrawer.getByRole('button', { name: /submit rating/i }).click()
  await requesterDrawer.getByText(/5 \/ 5/).waitFor()
  await agent.getByRole('button', { name: 'Close ticket', exact: true }).click()
  const incidentDescription = 'All employees are unable to sign in after the latest production release.'
  const incidentTicket = await requester.request.post(origin + '/api/requester/tickets', {
    data: { title: 'Production sign-in outage', description: incidentDescription },
  })
  assert.equal(incidentTicket.status(), 201)
  await agent.getByRole('button', { name: 'Support board', exact: true }).click()
  await agent.getByRole('button', { name: /Production sign-in outage/ }).click()
  await drawer.getByText('Related tickets and major incident', { exact: true }).click()
  agent.once('dialog', (dialog) => dialog.accept())
  await drawer.getByRole('button', { name: 'Declare as parent incident' }).click()
  await agent.getByRole('button', { name: 'Generate AI Draft' }).click()
  await agent.getByText('AI draft ready. Review before saving.').waitFor()
  assert.equal(await agent.getByRole('textbox', { name: 'What happened?' }).inputValue(), incidentDescription)
  await agent.getByRole('textbox', { name: 'Preventive action' }).fill('Add a smoke test for production sign-in.')
  const postmortemSave = agent.waitForResponse((response) => response.url().includes('/api/agent/incidents/') &&
    response.request().method() === 'PATCH')
  await agent.getByRole('button', { name: 'Save postmortem' }).click()
  const savedReport = await postmortemSave
  assert.equal(savedReport.status(), 204)
  const report = await (await agent.request.get(savedReport.url())).json()
  assert.equal(report.analysis.prevention, 'Add a smoke test for production sign-in.')
  await agent.getByRole('button', { name: 'Reports', exact: true }).click()
  await agent.getByRole('heading', { name: 'Tickets by status' }).waitFor()
  await agent.getByRole('button', { name: 'Knowledge base', exact: true }).click()
  await agent.getByRole('button', { name: 'New article', exact: true }).click()
  await agent.getByLabel('Title', { exact: true }).fill('VPN browser troubleshooting')
  await agent.getByLabel('Summary', { exact: true }).fill('Reset your VPN connection.')
  await agent.getByLabel('Category', { exact: true }).last().fill('Networking')
  await agent.getByLabel('Visibility', { exact: true }).selectOption('published')
  await agent.getByLabel('Article (Markdown)').fill('## Reconnect the VPN')
  await agent.getByRole('button', { name: 'Save article' }).click()
  await agent.getByRole('heading', { name: 'Reconnect the VPN' }).waitFor()
  await requester.reload()
  await requester.getByRole('heading', { name: 'My tickets' }).waitFor()
  const mobile = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: 'chromium' })
  const phone = await mobile.newPage()
  await login(phone, 'requester')
  await phone.getByRole('button', { name: 'Knowledge base', exact: true }).click()
  await phone.getByRole('button', { name: /VPN browser troubleshooting/ }).click()
  await phone.getByRole('heading', { name: 'Reconnect the VPN' }).waitFor()
  await phone.getByRole('button', { name: 'Dark theme' }).click()
  assert.equal(await phone.locator('html').getAttribute('data-theme'), 'dark')
  await phone.getByRole('button', { name: 'IncidentIQ AI', exact: true }).click()
  const bounds = await phone.getByRole('complementary', { name: 'IncidentIQ AI assistant' }).boundingBox()
  assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= phone.viewportSize().width + 1)
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.deepEqual(findings, [])
})
