import assert from 'node:assert/strict'
import { loadAppEnv, getOpenRouterSettings } from './env.js'
import { analyzeInvestigation } from './investigation-analysis.js'

loadAppEnv()
const settings = getOpenRouterSettings()
if (process.env.AI_EXTERNAL_DATA === 'false' || !settings.key || !settings.model) {
  console.error('Live AI verification is disabled or unconfigured.')
  process.exit(1)
}

function context(title, description, dialogue = []) {
  const sources = new Map([
    ['title', { text: title, type: 'report', label: 'Ticket title' }],
    ['description', { text: description, type: 'report', label: 'Original report' }],
  ])
  const conversation = dialogue.map(([role, text], index) => {
    const source = 'public-' + (index + 1)
    sources.set(source, { text, type: role, label: role === 'requester' ? 'Requester reply' : 'Support reply' })
    return { source, role, text }
  })
  return { publicContext: { title, description, conversation, ticketRevision: dialogue.length,
    latestRequesterReply: conversation.findLast(({ role }) => role === 'requester') ?? null }, internalContext: {}, sources }
}

const invoice = context('Invoice download fails', 'I am unable to download my invoice.')
const pdf = context('PDF upload limit', 'I cannot upload a 15 MB PDF because the application displays a maximum file size of 10 MB. Smaller files upload successfully.')
const outage = context('Sign-in blocked after release', 'All employees are unable to sign in after the latest production release.')
const updated = context('PDF upload issue', 'I am unable to upload a PDF file.', [
  ['support', 'What error message appears, and how large is the file?'],
  ['requester', 'The PDF is 15 MB. It says the maximum file size is 10 MB. Smaller PDFs upload successfully.'],
])
const previous = { outcome: 'NEEDS_INFORMATION', publicOnly: true,
  questions: [{ topic: 'upload-error', informationType: 'error-message', question: 'What error message appears?', asked: true }] }
const cases = [
  ['A', invoice, null, (out) => { assert.equal(out.outcome, 'NEEDS_INFORMATION'); assert(out.questions.length); assert(out.nextActions.length) }],
  ['B', pdf, null, (out) => { assert.equal(out.outcome, 'SOLUTION_AVAILABLE'); assert.deepEqual(out.questions, []); assert.match(out.publicReply, /10\s*MB/i) }],
  ['C', outage, null, (out) => { assert.equal(out.priority, 'P1'); assert(out.majorIncident); assert(out.nextActions.length) }],
  ['F', updated, previous, (out) => { assert.equal(out.outcome, 'SOLUTION_AVAILABLE'); assert.deepEqual(out.questions, []); assert.match(out.publicReply, /10\s*MB/i) }],
]
const budget = process.argv.includes('--updated-only') ? 2 : 6
let calls = 0
const config = { ...settings, maxAttempts: 2, onDiagnostic: (details) => console.log('Response diagnostics', JSON.stringify(details)), async fetchRequest(url, request) {
  if (calls >= budget) throw new Error('Verification request budget exhausted')
  calls++
  const started = Date.now()
  try {
    const response = await fetch(url, request)
    console.log('OpenRouter HTTP status', response.status, 'in', Date.now() - started, 'ms')
    return response
  } catch (error) {
    console.log('OpenRouter request ended after', Date.now() - started, 'ms:', error.cause?.code ?? error.name)
    throw error
  }
} }

for (const [label, sample, prior, check] of cases.filter(([label]) => !process.argv.includes('--updated-only') || label === 'F')) {
  if (calls >= budget) break
  try {
    const result = await analyzeInvestigation(sample, prior, config, () => true)
    if (!result.output) {
      console.error(label + ': ' + result.issue)
      process.exitCode = 1
      if (/daily|credentials|credit balance/i.test(result.issue)) break
      continue
    }
    check(result.output)
    console.log(label + ': ' + result.output.outcome + ' (' + result.output.questions.length + ' new or outstanding questions)')
  } catch (error) {
    process.exitCode = 1
    console.error(label + ': ' + error.message)
  }
}
console.log('OpenRouter requests:', calls)
