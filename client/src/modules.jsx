import { useEffect, useState } from 'react'
import { BookOpen, ExternalLink, GitMerge } from 'lucide-react'
import { Markdown } from './ticket-tools.jsx'

function useResource(api, path, revision = 0) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    setError('')
    api(path, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) setData(value) })
      .catch((error) => { if (error.name !== 'AbortError') setError(error.message) })
    return () => controller.abort()
  }, [api, path, revision])
  return { data, error }
}

function Alert({ error }) { return error && <p className="error" role="alert">{error}</p> }
const blankArticle = { title: '', summary: '', category: '', tags: '', status: 'draft', content: '' }
function ArticleEditor({ initial, onSave, onCancel, busy }) {
  const [preview, setPreview] = useState(false)
  const [content, setContent] = useState(initial.content)
  return <form className="module-card stack" onSubmit={(event) => {
    event.preventDefault()
    const input = Object.fromEntries(new FormData(event.currentTarget))
    onSave({ ...input, content, tags: input.tags.split(',').map((tag) => tag.trim()).filter(Boolean) })
  }}>
    <label>Title<input name="title" defaultValue={initial.title} minLength={3} maxLength={120} required /></label>
    <label>Summary<textarea name="summary" defaultValue={initial.summary} maxLength={350} required /></label>
    <div className="module-toolbar"><label>Category<input name="category" defaultValue={initial.category} maxLength={60} required /></label>
      <label>Tags (comma separated)<input name="tags" defaultValue={Array.isArray(initial.tags) ? initial.tags.join(', ') : initial.tags} /></label>
      <label>Visibility<select name="status" aria-label="Visibility" defaultValue={initial.status}><option value="draft">Draft</option><option value="published">Published</option><option value="archived">Archived</option></select></label></div>
    <label>Article (Markdown)<textarea rows={10} value={content} onChange={(event) => setContent(event.target.value)} maxLength={12000} required /></label>
    <button type="button" className="secondary" aria-expanded={preview} onClick={() => setPreview(!preview)}>Preview Markdown</button>
    {preview && <Markdown>{content}</Markdown>}
    <div className="form-actions"><button type="button" className="secondary" onClick={onCancel}>Cancel</button><button className="primary" disabled={busy}>Save article</button></div>
  </form>
}

export function Knowledge({ api, agent, articleId, openArticle }) {
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('')
  const [editing, setEditing] = useState(false)
  const [newArticle, setNewArticle] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const list = useResource(api, '/articles?' + new URLSearchParams({ q: search, category }), revision)
  const article = useResource(api, articleId ? '/articles/' + articleId : null, revision)
  const selected = article.data?._id === articleId ? article.data : null
  async function save(input) {
    setBusy(true); setError('')
    try {
      const result = await api(newArticle ? '/articles' : '/articles/' + articleId, { method: newArticle ? 'POST' : 'PATCH', body: input })
      openArticle(result._id); setEditing(false); setNewArticle(false); setRevision((value) => value + 1)
    } catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }
  async function vote(helpful) {
    try {
      await api('/articles/' + articleId + '/vote', { method: 'PUT', body: { helpful } })
      setRevision((value) => value + 1)
    } catch (error) { setError(error.message) }
  }
  function cancel() { setEditing(false); setNewArticle(false) }
  return <section className="module-page">
    <div className="module-toolbar">
      <label>Search articles<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} maxLength={120} /></label>
      <label>Category<select aria-label="Filter articles by category" value={category} onChange={(event) => setCategory(event.target.value)}><option value="">All categories</option>
        {list.data?.categories.map((item) => <option key={item}>{item}</option>)}</select></label>
      {agent && <button className="primary" onClick={() => { openArticle(''); setNewArticle(true); setEditing(true) }}>New article</button>}
    </div>
    <Alert error={error || list.error || (articleId && article.error)} />
    {editing && (selected || newArticle) ? <ArticleEditor key={newArticle ? 'new' : articleId} initial={newArticle ? blankArticle : selected} onSave={save} onCancel={cancel} busy={busy} />
      : selected ? <article className="module-card stack">
        <div className="section-heading"><button className="secondary" onClick={() => openArticle('')}>All articles</button>{agent && <button className="secondary" onClick={() => setEditing(true)}>Edit article</button>}</div>
        <div><span className="tag">{selected.category}</span> {agent && <span className="tag">{selected.status}</span>}</div>
        <h2>{selected.title}</h2><p>{selected.summary}</p>
        <small>{selected.author?.name} · Updated {new Date(selected.updatedAt).toLocaleDateString()}</small>
        <Markdown>{selected.content}</Markdown>
        <div className="tag-row">{selected.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>
        {selected.status === 'published' && <div className="module-toolbar"><button className="secondary" aria-pressed={selected.myVote === true} onClick={() => vote(true)}>Helpful ({selected.helpful})</button>
          <button className="secondary" aria-pressed={selected.myVote === false} onClick={() => vote(false)}>Not helpful ({selected.unhelpful})</button></div>}
      </article> : <div className="article-grid">{list.data?.items.map((item) => <button className="module-card article-card" key={item._id} onClick={() => { cancel(); openArticle(item._id) }}>
        <BookOpen size={18} /><strong>{item.title}</strong><span>{item.summary}</span><small>{item.category}{agent ? ' · ' + item.status : ''}</small>
      </button>)}</div>}
    {!articleId && !editing && list.data?.items.length === 0 && <div className="empty-view">No articles match your search.</div>}
  </section>
}

export function RelatedTickets({ api, ticket, revision, suggestions, openTicket, openIncident }) {
  const [local, setLocal] = useState(0)
  const [error, setError] = useState('')
  const [candidate, setCandidate] = useState('')
  const [query, setQuery] = useState('')
  const [incident, selectIncident] = useState('')
  const [dismissed, setDismissed] = useState([])
  const [busy, setBusy] = useState(false)
  const path = '/tickets/' + ticket._id
  const links = useResource(api, path + '/related', revision + local)
  const incidents = useResource(api, '/incidents', revision + local)
  const matches = useResource(api, query.trim().length > 2 ? '/tickets?' + new URLSearchParams({ q: query }) : null)
  async function update(url, method, body) {
    if (busy) return { ok: false }
    setError(''); setBusy(true)
    try {
      const data = await api(url, { method, body })
      setLocal((value) => value + 1)
      return { ok: true, data }
    } catch (error) { setError(error.message); return { ok: false } }
    finally { setBusy(false) }
  }
  const candidates = (suggestions ?? links.data?.suggestions ?? []).filter((item) =>
    !dismissed.includes(item._id) && !links.data?.links.some((link) => link._id === item._id))
  const parentIncident = incidents.data?.find((item) => item.parent?._id === ticket._id)?._id
  return <details className="module-card stack" open={suggestions?.length ? true : undefined}><summary><GitMerge size={15} /> Related tickets and major incident</summary>
    <Alert error={error || links.error || incidents.error} />
    {links.data?.links.map((item) => <div className="module-toolbar" key={item._id}>
      <button className="plain-button" onClick={() => openTicket(item._id)}>IQ-{item.number} · {item.title}</button>
      <small>{item.status} · {item.duplicateOf ? 'Duplicate relationship' : 'Related'}</small>
      <button className="secondary danger" onClick={() => { if (window.confirm('Unlink these tickets?')) update(path + '/related/' + item.linkId, 'DELETE') }}>Unlink</button>
    </div>)}
    {candidates.map((item) => <div className="module-toolbar" key={item._id}>
      <button className="plain-button" onClick={() => openTicket(item._id)}>IQ-{item.number} · {item.title}</button>
      <small>{item.status} · {item.reason}</small><button className="secondary" disabled={busy} onClick={() => update(path + '/related', 'PUT', { ticketId: item._id, type: 'related' })}>Approve link</button>
      <button className="secondary" onClick={() => setDismissed([...dismissed, item._id])}>Dismiss</button>
    </div>)}
    {links.data && !candidates.length && !links.data.links.length && <p className="muted">No related tickets found.</p>}
    <div className="module-toolbar"><label>Find a ticket<input value={query} onChange={(event) => { setQuery(event.target.value); setCandidate('') }} maxLength={100} /></label>
      {query.trim().length > 2 && matches.data && <label>Matching ticket<select value={candidate} onChange={(event) => setCandidate(event.target.value)}>
        <option value="">Select ticket</option>{matches.data.items.filter((item) => item._id !== ticket._id).map((item) => <option value={item._id} key={item._id}>IQ-{item.number} · {item.title}</option>)}</select></label>}
      <button className="secondary" disabled={!candidate} onClick={() => update(path + '/related', 'PUT', { ticketId: candidate, type: 'related' })}>Link selected ticket</button>
    </div>
    <div className="module-toolbar">
      <label>Major incident<select value={incident || ticket.incident || ''} onChange={(event) => selectIncident(event.target.value)}><option value="">Select incident</option>
        {incidents.data?.map((item) => <option value={item._id} key={item._id}>{item.title}</option>)}</select></label>
      <button className="secondary" disabled={!incident} onClick={() => update(path + '/incident', 'PUT', { incidentId: incident })}>Associate</button>
      {ticket.incident && <button className="secondary" onClick={() => update(path + '/incident', 'PUT', { incidentId: null })}>Remove association</button>}
      {(parentIncident || incident || ticket.incident) && <button className="secondary" onClick={() => openIncident(parentIncident || incident || ticket.incident)}>Open incident</button>}
      {!parentIncident && <button className="secondary" disabled={busy} onClick={async () => {
        if (!window.confirm('Declare a major incident for this ticket?')) return
        const result = await update('/incidents', 'POST', { parent: ticket._id, title: ticket.title })
        if (result.ok) openIncident(result.data._id)
      }}>Declare as parent incident</button>}
    </div>
  </details>
}

const coreFields = { summary: 'What happened?', rootCause: 'Root cause', resolution: 'How was it resolved?', prevention: 'Preventive action' }
const advancedFields = { impact: 'Business impact', services: 'Affected services', factors: 'Contributing factors', lessons: 'Lessons learned' }
const analysisFields = { ...coreFields, ...advancedFields }
function Postmortem({ incident, agents, api, onSaved, openTicket }) {
  const [actions, setActions] = useState(incident.analysis?.actions ?? [])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState({})
  const [draftSource, setDraftSource] = useState('')
  const [drafting, setDrafting] = useState(false)
  const [saved, setSaved] = useState(false)
  async function draftPostmortem() {
    setDrafting(true); setError(''); setSaved(false)
    try {
      const result = await api('/incidents/' + incident._id + '/draft', { method: 'POST', body: { useAi: true } })
      if (result.issue) setError(result.issue)
      if (result.output) {
        setDraft((current) => ({ ...current, ...Object.fromEntries(Object.entries(result.output)
          .filter(([, value]) => value?.trim()).map(([key, value]) => [key, value.slice(0, 2000)])) }))
        setDraftSource(result.source ?? 'openrouter')
      }
    } catch (error) { setError(error.message) }
    finally { setDrafting(false) }
  }
  function exportIncident() {
    const sections = Object.entries(analysisFields).map(([key, label]) => '## ' + label + '\n' + (incident.analysis?.[key] || 'Unavailable'))
    const timeline = incident.timeline.map((item) => '- ' + new Date(item.createdAt).toISOString() + ' ' + (item.number ? 'IQ-' + item.number + ' ' : '') + item.action)
    const followUp = incident.analysis?.actions?.map((action) => '- ' + action.text + ' · ' + (agents.find((agent) => agent._id === action.owner)?.name ?? 'Unavailable owner') + ' · ' + action.deadline) ?? []
    const url = URL.createObjectURL(new Blob([['# ' + incident.title, ...sections, '## Follow-up\n' + followUp.join('\n'), '## Timeline\n' + timeline.join('\n')].join('\n\n')], { type: 'text/markdown' }))
    const link = document.createElement('a')
    link.href = url; link.download = 'incidentiq-postmortem.md'; link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  async function save(event) {
    event.preventDefault(); setBusy(true); setError(''); setSaved(false)
    const { title, ...fields } = Object.fromEntries(new FormData(event.currentTarget))
    const analysis = Object.fromEntries(Object.entries(fields).filter(([key, value]) => value.trim() !== (incident.analysis?.[key] ?? '')))
    if (JSON.stringify(actions) !== JSON.stringify(incident.analysis?.actions ?? [])) analysis.actions = actions
    try {
      await api('/incidents/' + incident._id, { method: 'PATCH', body: { title, analysis } })
      setSaved(true)
      onSaved()
    }
    catch (error) { setError(error.message) }
    finally { setBusy(false) }
  }
  function editAction(index, patch) { setActions(actions.map((action, i) => i === index ? { ...action, ...patch } : action)) }
  function renderFields(fields) {
    return Object.entries(fields).map(([key, label]) => <label key={key}>{label}<textarea name={key} rows={2} value={draft[key] ?? incident.analysis?.[key] ?? ''}
      onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} maxLength={key === 'services' ? 1000 : 2000} /></label>)
  }
  return <div className="stack">
    <div className="module-card stack"><h2>Associated tickets</h2>{incident.tickets.map((ticket) => <button className="plain-button" key={ticket._id} onClick={() => openTicket(ticket._id)}>IQ-{ticket.number} · {ticket.title} <ExternalLink size={13} /></button>)}</div>
    <form className="module-card stack" onSubmit={save}>
      <div className="module-toolbar"><h2>Postmortem <small className="muted">Optional</small></h2>
        <button type="button" className="secondary" disabled={drafting || busy} onClick={draftPostmortem}>{drafting ? 'Generating draft…' : 'Generate AI Draft'}</button></div>
      <Alert error={error} />
      {draftSource && <p className="muted" role="status">{draftSource === 'fallback' ? 'Evidence-based fallback' : 'AI draft ready'}. Review before saving.</p>}
      {saved && <p className="muted" role="status">Postmortem saved.</p>}
      {renderFields(coreFields)}
      <details className="review-details"><summary>Advanced fields and follow-up</summary>
      <label>Incident title<input name="title" defaultValue={incident.title} maxLength={120} required /></label>
      {renderFields(advancedFields)}
      <h3>Follow-up actions</h3>
      {actions.map((action, index) => <div className="module-toolbar" key={index}>
        <label>Action<input value={action.text} onChange={(event) => editAction(index, { text: event.target.value })} required maxLength={700} /></label>
        <label>Owner<select value={action.owner} onChange={(event) => editAction(index, { owner: event.target.value })} required><option value="">Select agent</option>
          {agents.map((agent) => <option key={agent._id} value={agent._id}>{agent.name}</option>)}</select></label>
        <label>Target date<input type="date" value={action.deadline} onChange={(event) => editAction(index, { deadline: event.target.value })} required /></label>
        <button type="button" className="secondary danger" onClick={() => setActions(actions.filter((_, i) => i !== index))}>Remove action</button>
      </div>)}
      <div className="module-toolbar"><button type="button" className="secondary" disabled={actions.length >= 15} onClick={() => setActions([...actions, { text: '', owner: '', deadline: '' }])}>Add action</button>
      <button type="button" className="secondary" onClick={exportIncident}>Export postmortem</button></div></details>
      <div className="form-actions"><button className="primary" disabled={busy || drafting}>Save postmortem</button></div>
    </form>
    <div className="module-card"><h2>Activity timeline</h2><ol className="activity">{incident.timeline.map((item, index) => <li key={index}>
      {item.number && 'IQ-' + item.number + ' · '}{item.action}<span>{new Date(item.createdAt).toLocaleString()}</span></li>)}</ol></div>
  </div>
}

export function Incidents({ api, agents, incidentId, openIncident, openTicket, revision }) {
  const [local, setLocal] = useState(0)
  const list = useResource(api, '/incidents', local + revision)
  const selected = useResource(api, incidentId ? '/incidents/' + incidentId : null, local + revision)
  const incident = selected.data?._id === incidentId ? selected.data : null
  return <section className="module-page">
    <Alert error={list.error || (incidentId && selected.error)} />
    {incident ? <><button className="secondary" onClick={() => openIncident('')}>All incidents</button>
      <h2>{incident.title}</h2>
      <Postmortem key={incident._id} incident={incident} agents={agents} api={api} onSaved={() => setLocal((value) => value + 1)} openTicket={openTicket} /></>
      : <div className="stack">{list.data?.map((item) => <button className="module-card article-card" key={item._id} onClick={() => openIncident(item._id)}>
        <strong>{item.title}</strong><small>Parent IQ-{item.parent?.number} · Updated {new Date(item.updatedAt).toLocaleDateString()}</small></button>)}
      {list.data?.length === 0 && <div className="empty-view">Declare a major incident from a ticket to start a timeline and postmortem.</div>}</div>}
  </section>
}
