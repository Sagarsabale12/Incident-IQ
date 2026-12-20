import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeInvestigation, fallbackInvestigation } from '../investigation-analysis.js'
import { requestStructuredDraft } from '../openrouter.js'
import { z } from 'zod'

const report = 'PDF upload fails with this file.'
const size = 'The PDF is 18 MB.'
const cause = 'The configured 10 MB limit rejected the 18 MB PDF.'
const observation = 'The upload proxy might also time out.'
const fix = 'I uploaded the PDF successfully after compressing it.'
const step = 'Compress a copy under 10 MB and upload the copy.'
const reference = (source, quote) => ({ source, quote })
const reportCitation = reference('description', report)

function ticket({ publicReply, verified = false, privateNote = false } = {}) {
  const publicContext = { description: report, conversation: publicReply ? [{ role: 'requester', source: 'public-1', text: publicReply }] : [] }
  return { publicContext,
    internalContext: { verifiedFindings: verified ? [{ source: 'verified-1', text: cause }] : [], observations: privateNote ? [{ source: 'observation-1', text: observation }] : [] },
    sources: new Map([
      ['description', { type: 'report', label: 'Original report', text: report }],
      ['public-1', { type: 'requester', label: 'Requester reply', text: publicReply }],
      ['verified-1', { type: 'verified', label: 'Agent-verified finding', text: verified ? cause : undefined }],
      ['observation-1', { type: 'observation', label: 'Agent observation', text: observation }],
    ]),
  }
}

async function run(context, internal, { previous = null, draft } = {}) {
  const calls = []
  const result = await analyzeInvestigation(context, previous, { key: 'mock', model: 'test/model', async fetchRequest(_url, request) {
    const body = JSON.parse(request.body)
    const name = body.response_format.json_schema.name
    calls.push({ name, input: JSON.parse(body.messages[1].content) })
    const output = name === 'ticket_public_draft' ? draft : {
      summary: [reportCitation], facts: [reportCitation], missing: [], causes: [], priority: null, category: 'Uploads', tags: ['data'],
      outstanding: [], answered: [], nextActions: [step], troubleshooting: [step], solution: null, ...internal,
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] })
  } }, async () => true)
  assert.ok(result.output, result.issue)
  return { output: result.output, calls }
}

test('clarification suppresses paraphrased answered and previously sent questions', async () => {
  const priorSize = { topic: 'pdf-size', informationType: 'file-size', question: 'How large is the PDF?', asked: true }
  const renamedSize = { topic: 'size-in-mb', informationType: 'file-size', question: 'How many MB is the PDF?', asked: null }
  const priorError = { topic: 'failure-notice', informationType: 'error-message', question: 'What error appears during upload?', asked: true }
  const renamedError = { topic: 'displayed-warning', informationType: 'error-message', question: 'Which warning appears?', asked: null }
  const browser = { topic: 'browser-version', informationType: 'browser-version', question: 'Which browser version are you using?', asked: null }
  const { output, calls } = await run(ticket({ publicReply: size }), {
    outcome: 'NEEDS_INFORMATION', outstanding: [renamedSize, renamedError, browser],
    answered: [{ topic: priorSize.topic, informationType: priorSize.informationType, question: priorSize.question, answer: reference('public-1', size) }],
  }, { previous: { publicOnly: true, questions: [priorSize, priorError] } })
  assert.deepEqual(calls.map(({ name }) => name), ['ticket_investigation'])
  assert.equal(output.outcome, 'NEEDS_INFORMATION')
  assert.deepEqual(output.questions.map(({ topic }) => topic), ['displayed-warning', 'browser-version'])
  assert.equal(output.questions[0].asked, true)
  assert.match(output.publicReply, /Which browser version/)
  assert.doesNotMatch(output.publicReply, /How many MB|Which warning|What error/)
})

test('agent-only data cannot be used in a generated public reply', async () => {
  const request = { topic: 'error-message', informationType: 'error-message', question: 'What error appears?', asked: null }
  const { output, calls } = await run(ticket({ privateNote: true }), {
    outcome: 'NEEDS_INFORMATION', outstanding: [{ ...request, question: observation + '?' }],
  }, { draft: { outstanding: [request], answered: [], publicSteps: [] } })
  assert.deepEqual(calls.map(({ name }) => name), ['ticket_investigation', 'ticket_public_draft'])
  assert.doesNotMatch(JSON.stringify(calls[1].input), /proxy|observations|previousAnalysis/)
  assert.doesNotMatch(output.publicReply, /proxy/)
  assert.match(output.publicReply, /What error appears/)
})

test('INVESTIGATION_REQUIRED gives useful troubleshooting without invoking clarification', async () => {
  const hypothesis = 'The file may exceed a configured upload limit.'
  const { output, calls } = await run(ticket({ publicReply: size }), {
    outcome: 'INVESTIGATION_REQUIRED', causes: [hypothesis], missing: ['Affected browser version is unknown.'],
  })
  assert.deepEqual(calls.map(({ name }) => name), ['ticket_investigation'])
  assert.equal(output.outcome, 'INVESTIGATION_REQUIRED')
  assert.deepEqual(output.questions, [])
  assert.deepEqual(output.possibleCauses, [hypothesis])
  assert.deepEqual(output.confirmed.map(({ quote }) => quote), [report])
  assert.deepEqual(output.troubleshooting, [step])
  assert.match(output.publicReply, /follow up with the next steps/)
  assert.equal(output.resolution, null)
})

test('SOLUTION_AVAILABLE explains the cause, offers steps and drafts a public response from public evidence', async () => {
  const { output, calls } = await run(ticket({ publicReply: fix, verified: true }), {
    outcome: 'SOLUTION_AVAILABLE',
    solution: { cause: reference('verified-1', cause), steps: [step], confirmedFix: null, publicFix: reference('public-1', fix) },
  })
  assert.deepEqual(calls.map(({ name }) => name), ['ticket_investigation'])
  assert.equal(output.outcome, 'SOLUTION_AVAILABLE')
  assert.deepEqual(output.recommendedSolution.reason, { quote: cause, source: 'Agent-verified finding' })
  assert.deepEqual(output.recommendedSolution.steps, [step])
  assert.equal(output.resolution, null)
  assert.equal(output.recommendedSolution.confirmedFix, null)
  assert.match(output.publicReply, /after compressing it/)
  assert.doesNotMatch(output.publicReply, /18 MB|10 MB|proxy/)
  assert.deepEqual(output.questions, [])
})

test('an observation or fabricated citation cannot promote an investigation into a solution', async () => {
  for (const evidence of [reference('observation-1', observation), reference('verified-1', 'Compression already fixed the issue.')]) {
    const { output, calls } = await run(ticket({ verified: true }), {
      outcome: 'SOLUTION_AVAILABLE', solution: { cause: evidence, steps: [step], confirmedFix: null, publicFix: null },
    })
    assert.equal(output.outcome, 'INVESTIGATION_REQUIRED')
    assert.equal(output.resolution, null)
    assert.equal(output.publicReply, null)
    assert.equal(calls.length, 1)
  }
})

test('provider recovers from a timed-out primary and invalid fallback output within the retry budget', async () => {
  let requests = 0
  const result = await requestStructuredDraft({
    key: 'mock', model: 'test/primary', fallbackModels: ['test/fallback'], attemptTimeoutMs: 30,
    async fetchRequest(_url, { body, signal }) {
      requests++
      const { model } = JSON.parse(body)
      if (requests === 1) {
        assert.equal(model, 'test/primary')
        await new Promise((_, reject) => {
          const keepAlive = setTimeout(() => reject(new Error('Timeout signal did not fire')), 500)
          signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason) }, { once: true })
        })
      }
      assert.equal(model, 'test/fallback')
      return Response.json({ choices: [{ message: { content: requests === 2 ? 'Invalid model output' : '{"answer":"Recovered"}' } }] })
    },
  }, z.strictObject({ answer: z.string() }), 'test_answer', 'Return an answer', {})
  assert.deepEqual(result.output, { answer: 'Recovered' })
  assert.equal(requests, 3)
})

test('fallback uses the reported behavior in PDF upload and invoice download cases', () => {
  const make = (title, description, reply) => {
    const sources = new Map([
      ['title', { text: title, type: 'report' }], ['description', { text: description, type: 'report' }],
    ])
    const conversation = reply ? [{ role: 'requester', text: reply }] : []
    if (reply) sources.set('public-1', { text: reply, type: 'requester' })
    return { publicContext: { title, description, conversation, latestRequesterReply: conversation[0] }, sources,
      ticket: { status: 'Open' }, workloads: [{ _id: 'existing-agent', name: 'Test Agent', active: 1, critical: 0 }] }
  }
  const a = fallbackInvestigation(make('Unable to upload PDF', 'I am unable to upload a PDF file.')).output
  assert.equal(a.outcome, 'NEEDS_INFORMATION')
  assert.match(a.publicReply, /error/)
  const b = fallbackInvestigation(make('Unable to upload PDF', 'I am unable to upload a PDF file.',
    'PDF files larger than 5 MB fail to upload with HTTP 413. Smaller files upload successfully. Three employees have reported this issue.'), a).output
  assert.equal(b.outcome, 'INVESTIGATION_REQUIRED')
  assert.deepEqual(b.questions, [])
  assert.match(b.possibleCauses.join(' '), /request-body limit/)
  assert.match(b.impact, /Three employees/i)
  assert.deepEqual([b.priority, b.category, b.tags, b.assignee._id], ['P3', 'Uploads', ['data'], 'existing-agent'])
  const c = fallbackInvestigation(make('Invoice download returns a blank PDF',
    'Multiple invoices generate blank PDF files when downloaded. The problem continues across browsers.')).output
  assert.equal(c.outcome, 'INVESTIGATION_REQUIRED')
  assert.match(c.troubleshooting.join(' '), /rendering errors/)
  assert.doesNotMatch(c.publicReply, /upload/i)
  assert.deepEqual(c.knowledgeBase, [])
})

test('provider failure modes return bounded, distinct issues without generated output', async () => {
  const schema = z.strictObject({ answer: z.string() })
  const cases = [
    ['unavailable model', () => new Response(null, { status: 404 }), /route the configured model/, 2],
    ['rate limit', () => new Response(null, { status: 429, headers: { 'Retry-After': '90' } }), /rate limiting/, 1],
    ['daily quota', () => Response.json({ error: { message: 'free daily quota' } }, { status: 429 }), /daily free-model quota/, 1],
    ['invalid structured response', () => Response.json({ choices: [{ message: { content: '{"wrong":true}' } }] }), /expected format/, 2],
    ['timeout', (_url, { signal }) => new Promise((_, reject) => {
      const keepAlive = setTimeout(() => reject(new Error('Timeout signal did not fire')), 500)
      signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason) }, { once: true })
    }), /too long/, 2],
    ['missing configuration', () => assert.fail('Should not contact OpenRouter'), /unconfigured/, 0],
  ]
  for (const [name, fetchRequest, issue, expected] of cases) {
    let calls = 0
    const result = await requestStructuredDraft({ key: expected ? 'mock' : '', model: 'test/model:free',
      attemptTimeoutMs: 20, async fetchRequest(...args) { calls++; return fetchRequest(...args) },
    }, schema, 'support_test', 'Return JSON.', {}, { maxAttempts: 2 })
    assert.equal(result.output, undefined, name)
    assert.match(result.issue, issue, name)
    assert.equal(calls, expected, name)
  }
})
