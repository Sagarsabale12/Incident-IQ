import { useEffect, useRef, useState } from 'react'
import { Paperclip, Sparkles, Star } from 'lucide-react'
import ReactMarkdown from 'react-markdown'

export function Markdown({ children }) {
  return <div className="markdown"><ReactMarkdown skipHtml disallowedElements={['img']} components={{
    a: ({ children }) => <span>{children}</span>,
  }}>{children ?? ''}</ReactMarkdown></div>
}

export function withFiles(body, files) {
  if (!files.length) return body
  const form = new FormData()
  for (const [key, value] of Object.entries(body)) form.set(key, value)
  for (const file of files) form.append('files', file)
  return form
}

export function Files({ api, files, setFiles, progress }) {
  const [error, setError] = useState('')
  const [max, setMax] = useState(5)
  useEffect(() => { api('/upload-limits').then(({ maxFiles }) => setMax(maxFiles)).catch(() => {}) }, [api])
  function add(selected) {
    const next = [...files, ...selected]
    if (next.length > max || next.some((file) => file.size > 10 * 1024 * 1024 || !/\.(png|jpe?g|pdf|txt|log)$/i.test(file.name))) {
      setError(`Choose up to ${max} PNG, JPEG, PDF, TXT or LOG files, 10 MB each.`)
      return
    }
    setError('')
    setFiles(next)
  }
  return <div className="file-picker" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); add([...event.dataTransfer.files]) }}>
    <label><Paperclip size={15} /> Attach files or drop them here<input type="file" multiple accept=".png,.jpg,.jpeg,.pdf,.txt,.log" onChange={(event) => { add([...event.target.files]); event.target.value = '' }} /></label>
    {files.map((file, index) => <div className="attachment-row" key={index}><span>{file.name} · {Math.ceil(file.size / 1024)} KB</span><button type="button" className="secondary" onClick={() => setFiles(files.filter((_, i) => i !== index))}>Remove</button></div>)}
    {error && <p className="error" role="alert">{error}</p>}
    {progress != null && <progress aria-label="Uploading attachments" max={100} value={progress} />}
  </div>
}

export function AttachmentList({ items, user, path, remove }) {
  return items.length > 0 && <div className="attachment-list">{items.map((file) => {
    const href = `/api/${user.role}${path}/attachments/${file._id}`
    return <div className="attachment-row" key={file._id}>
      {file.mime.startsWith('image/') && <a href={href} aria-label={`Download ${file.name}`}><img src={href + '?preview=1'} alt="" loading="lazy" /></a>}
      <a href={href}>{file.name}</a><span className="muted">{Math.ceil(file.size / 1024)} KB</span>
      {(user.role === 'agent' || user._id === file.author) && <button type="button" className="secondary danger" onClick={() => {
        if (window.confirm('Remove this attachment?')) remove('/attachments/' + file._id, 'DELETE')
      }}>Remove</button>}
    </div>
  })}</div>
}

function remaining(ms) {
  const minutes = Math.max(0, Math.ceil(ms / 60_000))
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`
}
export function Sla({ ticket }) {
  const [offset, setOffset] = useState(0)
  const status = ticket.slaStatus
  useEffect(() => {
    const loaded = Date.now()
    setOffset(0)
    const timer = setInterval(() => setOffset(Date.now() - loaded), 15_000)
    return () => clearInterval(timer)
  }, [status?.serverTime])
  return <section className="module-card sla-panel"><h3>Service levels</h3>
    {status ? [['response', 'First human reply'], ['resolution', 'Resolution']].map(([key, label]) => {
      const item = status[key]
      return <div className="sla-objective" key={key}><div><strong>{label}</strong><span className="tag">{item.status}</span></div>
        <progress max={100} value={item.progress} aria-label={label + ' SLA progress'} />
        <small>Due {new Date(item.due).toLocaleString()}{item.remainingMs !== null && item.remainingMs > offset ? ' · ' + remaining(item.remainingMs - offset) + ' left' : ''}</small>
      </div>
    }) : <p className="muted">SLA timing is unavailable for this ticket.</p>}
    {Boolean(ticket.slaHistory?.length || ticket.slaEvents?.length) && <details><summary>SLA history</summary>
      {ticket.slaHistory.map((cycle) => <p key={cycle.startedAt}>{new Date(cycle.startedAt).toLocaleString()} · Reply {cycle.response.status} · Resolution {cycle.resolution.status}</p>)}
      {ticket.slaEvents.map((event) => <p key={event._id}>{new Date(event.createdAt).toLocaleString()} · {event.objective} · {event.status}</p>)}
    </details>}
  </section>
}

export function Satisfaction({ ticket, ratings, agent, busy, mutate }) {
  const [rating, setRating] = useState(0)
  const [feedback, setFeedback] = useState('')
  const current = ratings.find((item) => item.cycle === (ticket.resolutionCycle ?? 0))
  if (!ratings.length && (agent || ticket.status !== 'Resolved')) return null
  return <section className="module-card"><h3>Requester satisfaction</h3>
    {ratings.map((item) => <p className="rating-record" key={item._id}>{item.rating} / 5 · {new Date(item.createdAt).toLocaleDateString()}{item.feedback && <span>{item.feedback}</span>}</p>)}
    {!agent && !current && ticket.status === 'Resolved' && <form className="stack" onSubmit={(event) => {
      event.preventDefault()
      mutate('/ratings', 'POST', { rating, feedback })
    }}>
      <fieldset className="rating-stars"><legend>Rate this resolution</legend>{[1, 2, 3, 4, 5].map((value) => <label key={value}>
        <input type="radio" name="rating" value={value} checked={value === rating} onChange={() => setRating(value)} aria-label={value + ' stars'} />
        <Star size={21} fill={value <= rating ? 'currentColor' : 'none'} />
      </label>)}</fieldset>
      <label>Feedback (optional)<textarea maxLength={1500} rows={2} value={feedback} onChange={(event) => setFeedback(event.target.value)} /></label>
      <button className="secondary" disabled={!rating || busy}>Submit rating</button>
    </form>}
  </section>
}

function AnalysisList({ title, items }) {
  return <div><h4>{title}</h4>{items.length ? <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul> : <p className="muted">None identified.</p>}</div>
}

const outcomeLabels = {
  NEEDS_INFORMATION: 'Needs information', INVESTIGATION_REQUIRED: 'Investigation required', SOLUTION_AVAILABLE: 'Solution available',
  'needs-requester': 'Needs information', investigate: 'Investigation required', 'review-resolution': 'Solution available',
}

function AnalysisContent({ output }) {
  return <div className="investigation-content">
    <div className="investigation-outcome"><h4>Analysis outcome</h4><strong role="status">{outcomeLabels[output.outcome ?? output.decision]}</strong></div>
    <div><h4>Issue summary</h4><p>{output.summary}</p></div>
    <div className="investigation-next"><h4>Recommended next action</h4>
      <ol>{output.nextActions.map((item, index) => <li key={index}>{item}</li>)}</ol></div>
    <AnalysisList title="Confirmed information" items={output.confirmed.map(({ quote, source }) => <>{quote} <small className="muted">· {source}</small></>)} />
    {(output.outcome === 'NEEDS_INFORMATION' || output.questions.length > 0) && <>
      <AnalysisList title="Outstanding questions" items={output.questions.map(({ question, asked }) => <>{question} {asked && <small className="muted">· Sent, awaiting answer</small>}</>)} />
    </>}
    {output.recommendedSolution && <div className="investigation-next"><h4>Recommended solution</h4>
      <p>{output.recommendedSolution.reason.quote} <small className="muted">· {output.recommendedSolution.reason.source}</small></p>
      <ol>{output.recommendedSolution.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
      {output.recommendedSolution.confirmedFix && <p><strong>Confirmed fix</strong> {output.recommendedSolution.confirmedFix}</p>}
    </div>}
    <details><summary>Investigation details</summary><div className="investigation-content">
      <AnalysisList title="Answered questions" items={output.answeredQuestions?.map(({ question, answer }) => <>{question} {answer.quote}</>)} />
      <AnalysisList title="Hypotheses" items={output.possibleCauses} />
      <AnalysisList title="Suggested troubleshooting" items={output.troubleshooting} />
      <p><strong>Suggested priority</strong> {output.priority ?? 'Needs more evidence'} · <strong>Suggested category</strong> {output.category ?? 'Unspecified'}</p>
      {output.tags?.length > 0 && <p><strong>Suggested tags</strong> {output.tags.join(', ')}</p>}
    </div></details>
    {output.publicReply && <div><h4>Suggested public reply</h4><p>{output.publicReply}</p></div>}
    {output.resolution && !output.recommendedSolution && <div><h4>Suggested resolution</h4><p>{output.resolution}</p></div>}
  </div>
}

export function Investigation({ api, path, refresh, onVersion, onPrepare }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [issue, setIssue] = useState('')
  const [reload, setReload] = useState(0)
  const cursor = useRef(null)
  const request = useRef(null)
  const prepared = useRef(null)
  const prepare = useRef(onPrepare)
  prepare.current = onPrepare
  const endpoint = path + '/analysis'

  useEffect(() => {
    let poll
    const controller = new AbortController()
    async function load() {
      try {
        const result = await api(endpoint, { signal: controller.signal })
        if (controller.signal.aborted) return
        setData(result)
        cursor.current = result.before
        onVersion(result.revision)
        if (result.current && prepared.current !== result.latest.analyzedAt) {
          prepared.current = result.latest.analyzedAt
          prepare.current(result.latest.output, result.latest.revision)
        }
        if (result.pending) {
          const wait = result.scheduledAt ? new Date(result.scheduledAt).getTime() - Date.now() : 0
          poll = setTimeout(load, Math.min(15_000, Math.max(2000, wait)))
        }
      } catch (error) {
        if (!controller.signal.aborted) setIssue(error.message)
      }
    }
    load()
    return () => { controller.abort(); clearTimeout(poll) }
  }, [api, endpoint, onVersion, refresh, reload])

  useEffect(() => () => request.current?.abort(), [])

  async function generate() {
    if (request.current) return
    if (data?.current && (data.latest.output.source !== 'fallback' || !data.enabled)) {
      prepare.current(data.latest.output, data.latest.revision)
      return
    }
    const controller = new AbortController()
    request.current = controller
    setIssue(''); setLoading(true)
    try {
      await api(endpoint, { method: 'POST', signal: controller.signal })
      setReload((value) => value + 1)
    } catch (error) {
      if (!controller.signal.aborted) setIssue(error.message)
    } finally {
      request.current = null
      if (!controller.signal.aborted) setLoading(false)
    }
  }

  async function older() {
    const before = cursor.current
    cursor.current = null
    try {
      const page = await api(`${endpoint}?before=${before}`)
      setData((current) => current?.before === before ? { ...current, history: [...current.history, ...page.history], before: page.before } : current)
      if (cursor.current === null) cursor.current = page.before
    } catch (error) { cursor.current = before; setIssue(error.message) }
  }

  const latest = data?.latest
  const current = data?.current
  const output = latest?.output
  const scheduledAt = data?.scheduledAt && new Date(data.scheduledAt)
  const waiting = scheduledAt && scheduledAt.getTime() > Date.now() + 5000
  const history = current ? data.history : [...(latest ? [latest] : []), ...(data?.history ?? [])]
  return <section className="module-card investigation" aria-labelledby="investigation-heading">
    <div className="section-heading"><h3 id="investigation-heading"><Sparkles size={17} /> AI Investigation</h3>
      <button className="primary" disabled={!data || loading || data.pending} onClick={generate}>
        <Sparkles size={16} />{loading || data?.pending ? 'Analyzing ticket…' : 'Analyze ticket with AI'}
      </button>
    </div>
    <div className="investigation-status" role="status">
      {latest && <span>Last analyzed <time dateTime={latest.analyzedAt}>{new Date(latest.analyzedAt).toLocaleString()}</time></span>}
      {latest && !current && <strong>{latest.revision !== data.revision ? 'Outdated · Ticket information changed' : 'Outdated · Update to evaluate the analysis outcome'}</strong>}
      {data?.pending && <span>{waiting ? `Next analysis can start at ${scheduledAt.toLocaleTimeString()}.` : 'Preparing analysis for the latest ticket information.'}</span>}
      {current && output.source === 'fallback' && <strong>Evidence-based fallback</strong>}
      {(issue || data?.issue) && <span>{issue || data.issue}</span>}
    </div>
    {current && <>
      <strong role="status">{outcomeLabels[output.outcome]}</strong>
      <details><summary>Evidence and question history</summary><AnalysisContent output={output} /></details>
    </>}
    {history.length > 0 && <details className="investigation-history"><summary>Previous analysis history</summary>
      {history.map((entry) => <details key={entry.revision}><summary><time dateTime={entry.analyzedAt}>{new Date(entry.analyzedAt).toLocaleString()}</time> · Outdated</summary>
        <AnalysisContent output={entry.output} />
      </details>)}
      {data.before !== null && <button className="secondary" onClick={() => { if (cursor.current !== null) older() }}>Load older analyses</button>}
    </details>}
  </section>
}
