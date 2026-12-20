import { useEffect, useRef, useState } from 'react'
import { CalendarDays, CircleUserRound, History, Lock, MessageSquare, Plus, Sparkles, X } from 'lucide-react'
import { Investigation, AttachmentList, Files, Satisfaction, Sla, withFiles } from './ticket-tools.jsx'
import { RelatedTickets } from './modules.jsx'

export const columns = [
  { label: 'Open', color: 'blue' },
  { label: 'In Progress', color: 'violet' },
  { label: 'Waiting for Requester', color: 'orange' },
  { label: 'Resolved', color: 'green' },
]
const priorities = { P1: 'Critical', P2: 'High', P3: 'Medium', P4: 'Low' }
const tags = ['authentication', 'billing', 'performance', 'ui', 'integration', 'data', 'access', 'feature-request']

export function ErrorMessage({ children }) {
  return children && <p className="error" role="alert">{children}</p>
}

export function Avatar({ name, size = 'normal' }) {
  const initials = name?.split(/\s+/).slice(0, 2).map((word) => word[0]).join('')
  return <span className={`avatar ${size}`} aria-hidden="true">{initials || <CircleUserRound size={16} />}</span>
}

export function Priority({ value }) {
  return <span className={`priority ${value || 'unset'}`}>{value ? `${value} ${priorities[value]}` : 'Untriaged'}</span>
}

function ticketDate(value) {
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(value))
}

export function TicketCard({ ticket, onOpen }) {
  return (
    <button className="ticket-card" onClick={() => onOpen(ticket._id)}>
      <span className="card-top"><span className="reference">IQ-{ticket.number}</span><Priority value={ticket.priority} /></span>
      <strong>{ticket.title}</strong>
      <span className="tag-row">{[...new Set([ticket.category, ...ticket.tags].filter(Boolean))].map((tag) => <span className="tag" key={tag}>{tag}</span>)}</span>
      <span className="card-bottom">
        <span className="owner"><Avatar name={ticket.assignee?.name} size="small" />{ticket.assignee?.name || 'Unassigned'}</span>
        <span className="card-date"><CalendarDays size={13} />{ticketDate(ticket.updatedAt)}</span>
      </span>
    </button>
  )
}

function Modal({ className = '', titleId, onClose, children }) {
  const dialog = useRef(null)
  useEffect(() => {
    const element = dialog.current
    element.showModal()
    return () => element.close()
  }, [])
  return (
    <dialog ref={dialog} className={className} aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="dialog-content">{children}</div>
    </dialog>
  )
}

export function NewTicket({ api, onClose, onCreated, initial }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [files, setFiles] = useState([])
  const [progress, setProgress] = useState(null)
  async function submit(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const body = Object.fromEntries(new FormData(event.currentTarget))
      onCreated(await api('/tickets', { method: 'POST', body: withFiles(body, files), onProgress: setProgress }))
    } catch (error) {
      setError(error.message)
    } finally {
      setBusy(false)
      setProgress(null)
    }
  }
  return (
    <Modal titleId="new-ticket-heading" onClose={onClose} className="create-dialog">
      <header className="dialog-header">
        <h2 id="new-ticket-heading">New ticket</h2>
      </header>
      <form className="dialog-form" onSubmit={submit}>
        <ErrorMessage>{error}</ErrorMessage>
        <label>Title<input name="title" defaultValue={initial?.title} placeholder="e.g. Invoice download returns a blank PDF" required minLength={5} maxLength={120} /></label>
        <label>Description<textarea name="description" defaultValue={initial?.description} rows="5" placeholder="What happened? Who is affected?" required minLength={10} maxLength={3000} /></label>
        <Files api={api} files={files} setFiles={setFiles} progress={progress} />
        <div className="form-actions"><button type="button" className="secondary" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}><Plus size={17} />{busy ? 'Creating…' : 'Create ticket'}</button></div>
      </form>
    </Modal>
  )
}

function TagPicker({ value, onChange }) {
  return (
    <fieldset className="tag-picker">
      <legend>Tags <span className="optional">Up to 3</span></legend>
      {tags.map((tag) => <label className={`tag ${value.includes(tag) ? 'selected' : ''}`} key={tag}>
        <input type="checkbox" checked={value.includes(tag)} disabled={!value.includes(tag) && value.length >= 3}
          onChange={(event) => onChange(event.target.checked ? [...value, tag] : value.filter((item) => item !== tag))} />
        {tag}
      </label>)}
    </fieldset>
  )
}

function TicketEditor({ ticket, agents, busy, mutate, editorDraft, staleDraft, onDiscard, children }) {
  const [manual, setManual] = useState({})
  const saved = { status: ticket.status, priority: ticket.priority ?? '', assignee: ticket.assignee?._id ?? '',
    category: ticket.category ?? '', tags: ticket.tags, resolution: ticket.resolution }
  const recommendations = {
    priority: editorDraft?.priority, assignee: agents.some(({ _id }) => _id === editorDraft?.assignee?._id) ? editorDraft.assignee._id : undefined,
    category: editorDraft?.category, tags: editorDraft?.tags, resolution: editorDraft?.resolution,
  }
  const set = (field, value) => setManual((current) => ({ ...current, [field]: value }))
  const value = (field) => manual[field] ?? recommendations[field] ?? saved[field]
  const aiFields = Object.keys(recommendations).filter((field) => recommendations[field] != null && manual[field] === undefined)
  function restore(field, label) {
    return aiFields.includes(field) && <button className="plain-button reject-review" type="button"
      aria-label={`Reject ${label} recommendation`} onClick={() => set(field, saved[field])}>Restore saved value</button>
  }
  async function submit(event) {
    event.preventDefault()
    const body = Object.fromEntries(Object.keys(saved).filter((field) =>
      JSON.stringify(value(field)) !== JSON.stringify(saved[field])).map((field) => [field, value(field)]))
    if (body.priority === '') body.priority = null
    if (body.assignee === '') body.assignee = null
    if (body.status === 'Resolved' && !window.confirm('Resolve this ticket and share the resolution with the requester?')) return
    if (!Object.keys(body).length) return
    if (Object.keys(body).some((field) => aiFields.includes(field))) body.analysisRevision = editorDraft.revision
    if (await mutate('', 'PATCH', body)) setManual({})
  }
  const control = (field) => ({ name: field, value: value(field), onChange: (event) => set(field, event.target.value) })
  const formId = 'ticket-management-' + ticket._id
  const blocked = busy || staleDraft && aiFields.some((field) =>
    JSON.stringify(value(field)) !== JSON.stringify(saved[field]))
  return <>
  <form id={formId} className="ticket-editor" onSubmit={submit}>
    {editorDraft && <div className="module-toolbar"><span role="status">{staleDraft ? 'Outdated AI draft. Review the latest analysis.' : 'Review the AI draft before saving.'}</span>
      <button type="button" className="secondary" onClick={onDiscard}>Discard AI changes</button></div>}
    <div className="field-grid">
      <label>Status<select {...control('status')}>{columns.map(({ label }) => <option key={label}>{label}</option>)}</select></label>
      <div><label>Priority<select {...control('priority')}><option value="">Untriaged</option>{Object.entries(priorities).map(([code, label]) => <option value={code} key={code}>{code} {label}</option>)}</select></label>{restore('priority', 'priority')}</div>
      <div><label>Assignee<select {...control('assignee')}><option value="">Unassigned</option>{agents.map((agent) => <option key={agent._id} value={agent._id}>{agent.name}</option>)}</select></label>{restore('assignee', 'assignee')}</div>
    </div>
    {aiFields.includes('assignee') && <p className="muted">{editorDraft.assignee.reason}</p>}
    <label>Category<input {...control('category')} maxLength={60} /></label>
    {restore('category', 'category')}
    <TagPicker value={value('tags')} onChange={(tags) => set('tags', tags)} />
    {restore('tags', 'tags')}
    <div className="form-actions"><button className="primary" disabled={blocked}>Save changes</button></div>
  </form>
  {children}
  <details className="module-card" open={value('status') === 'Resolved' || Boolean(value('resolution')) ? true : undefined}>
    <summary>Resolution controls</summary>
    <label>Resolution summary<textarea {...control('resolution')} rows="2" maxLength={1500} placeholder="Required when resolving the ticket" /></label>
    {restore('resolution', 'resolution')}
    {value('status') === 'Resolved' && <button type="submit" form={formId} className="primary" disabled={blocked}>Save resolution</button>}
  </details>
  </>

}

export function TicketDrawer({ api, id, user, agents, onClose, onUpdated, revision, openTicket, openAssistant, openIncident, openArticle }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [tab, setTab] = useState('conversation')
  const [draft, setDraft] = useState('')
  const [replyRevision, setReplyRevision] = useState(null)
  const [visibility, setVisibility] = useState('public')
  const [evidence, setEvidence] = useState('')
  const [files, setFiles] = useState([])
  const [progress, setProgress] = useState(null)
  const [editorDraft, setEditorDraft] = useState(null)
  const [analysisVersion, setAnalysisVersion] = useState(null)
  const [relatedSuggestions, setRelatedSuggestions] = useState(undefined)
  const replyRef = useRef(null)
  const latestLoad = useRef(0)
  const path = `/tickets/${id}`
  const agent = user.role === 'agent'

  async function load(signal) {
    const loadId = ++latestLoad.current
    const [ticket, messages, attachments, ratings] = await Promise.all([api(path, { signal }), api(`${path}/messages`, { signal }),
      api(`${path}/attachments`, { signal }), api(`${path}/ratings`, { signal })])
    if (signal?.aborted || loadId !== latestLoad.current) return
    if (ticket._id !== id) throw new Error('The support desk returned a different ticket.')
    setData({ ticket, messages, attachments, ratings })
  }

  useEffect(() => {
    const controller = new AbortController()
    load(controller.signal).catch((error) => { if (error.name !== 'AbortError') setError(error.message) })
    return () => controller.abort()
  }, [api, path, revision])

  async function mutate(suffix, method, body) {
    setError('')
    setBusy('saving')
    try {
      await api(path + suffix, {
        method,
        body,
        onProgress: setProgress,
      })
      if (suffix === '/messages') { setDraft(''); setFiles([]); setEvidence(''); setReplyRevision(null) }
      if (!suffix) {
        setEditorDraft(null)
        if (body?.analysisRevision !== undefined && body?.status !== 'Resolved') {
          const next = body.analysisRevision + 1
          setAnalysisVersion(next)
          setReplyRevision((current) => current === body.analysisRevision ? next : current)
        }
      }
      onUpdated()
      await load()
      return true
    } catch (error) {
      setError(error.message)
      if (error.status === 409) onUpdated()
      return false
    } finally {
      setBusy('')
      setProgress(null)
    }
  }

  const ticket = data?.ticket
  const staleReply = visibility === 'public' && replyRevision !== null && replyRevision !== analysisVersion
  function prepareReview(output, version) {
    setEditorDraft({
      revision: version, priority: output.priority, category: output.category,
      tags: output.tags?.length ? output.tags : undefined, assignee: output.assignee,
      resolution: output.resolution ?? undefined,
    })
  }
  function usePublicReply(text, version) {
    if (draft.trim() && !window.confirm('Replace the current conversation draft?')) return
    setDraft(text); setReplyRevision(version); setVisibility('public'); setTab('conversation')
    requestAnimationFrame(() => replyRef.current?.focus())
  }
  const conversation = ticket && <>
          <nav className="detail-tabs" aria-label="Ticket sections">
            <button className={tab === 'conversation' ? 'active' : ''} aria-pressed={tab === 'conversation'} onClick={() => setTab('conversation')}><MessageSquare size={16} /> Conversation</button>
            {agent && <button className={tab === 'activity' ? 'active' : ''} aria-pressed={tab === 'activity'} onClick={() => setTab('activity')}><History size={16} /> Activity</button>}
          </nav>
          {tab === 'conversation' ? <>
            <div className="messages">
              {data.messages.length === 0 && <p className="muted">No replies yet.</p>}
              {data.messages.map((message) => <article className={`message ${message.visibility}`} key={message._id}>
                <header><Avatar name={message.author?.name} size="small" /><strong>{message.author?.name}</strong><time dateTime={message.createdAt}>{ticketDate(message.createdAt)}</time></header>
                {message.visibility === 'internal' && <span className="internal-label"><Lock size={13} /> Internal note</span>}
                {message.investigationEvidence && <span className="internal-label">{message.investigationEvidence === 'verified' ? 'Verified finding shared with AI' : 'Observation shared with AI'}</span>}
                <p>{message.body}</p>
                <AttachmentList items={data.attachments.filter((file) => file.message === message._id)} user={user} path={path} remove={mutate} />
              </article>)}
            </div>
            <form className="message-form" onSubmit={(event) => {
              event.preventDefault()
              const body = { body: draft, visibility }
              if (visibility === 'internal' && evidence) body.investigationEvidence = evidence
              if (visibility === 'public' && replyRevision !== null) body.analysisRevision = replyRevision
              mutate('/messages', 'POST', withFiles(body, files))
            }}>
              {agent && <label>Message type<select value={visibility} onChange={(event) => setVisibility(event.target.value)}><option value="public">Public reply</option><option value="internal">Internal note</option></select></label>}
              {agent && visibility === 'internal' && <label>AI investigation access<select value={evidence} onChange={(event) => setEvidence(event.target.value)}>
                <option value="">Keep within the support team</option><option value="observation">Share with AI as an observation</option>
                <option value="verified">Share with AI as a verified finding</option>
              </select></label>}
              {evidence === 'verified' && visibility === 'internal' && <p className="muted">Record what you verified. Include the tested fix if you want AI to draft a resolution.</p>}
              {visibility === 'public' && replyRevision !== null && <div className="module-toolbar"><span role="status">{staleReply ? 'Outdated AI reply. Review the latest analysis.' : 'Review the AI draft before sending.'}</span>
                <button className="secondary" type="button" onClick={() => { setDraft(''); setReplyRevision(null) }}>Discard AI reply</button></div>}
              <div className="message-field"><label htmlFor="ticket-message-body">{visibility === 'internal' ? 'Internal note' : 'Reply'}</label>
                <textarea id="ticket-message-body" ref={replyRef} value={draft} onChange={(event) => setDraft(event.target.value)} rows="3" maxLength={2000} required={!files.length || visibility === 'internal' && Boolean(evidence)} /></div>
              <Files api={api} files={files} setFiles={setFiles} progress={progress} />
              <div className="form-actions"><button className="primary" disabled={busy || staleReply || !draft.trim() && !files.length}>{visibility === 'internal' ? 'Add note' : 'Send reply'}</button></div>
            </form>
          </> : <ul className="activity">{ticket.history.slice().reverse().map((event, index) => <li key={index}>
            <strong>{event.actor?.name || 'Support'}</strong> {event.action}<span>{new Date(event.createdAt).toLocaleString()}</span>
          </li>)}</ul>}
  </>
  return (
    <Modal titleId="ticket-heading" onClose={onClose} className="drawer">
      <header className="dialog-header">
        <div><div className="reference">{ticket ? `IQ-${ticket.number}` : 'Support desk'}</div><h2 id="ticket-heading">{ticket?.title ?? 'Ticket details'}</h2></div>
        <div className="header-actions">{ticket && <button className="icon-button" title="Ask IncidentIQ AI" aria-label="Ask IncidentIQ AI about this ticket" onClick={() => openAssistant(id)}><Sparkles size={18} /></button>}<button className="icon-button" aria-label="Close ticket" onClick={onClose}><X size={21} /></button></div>
      </header>
      <div className="drawer-body" aria-busy={Boolean(busy || !data && !error)}>
        <ErrorMessage>{error}</ErrorMessage>
        {!ticket && !error && <p className="muted">Loading ticket…</p>}
        {ticket && <>
          <div className="ticket-meta"><Priority value={ticket.priority} /><span>{ticket.status}</span><span>Reported by {ticket.requester?.name}</span></div>
          <section className="description"><h3>Description</h3><p>{ticket.description}</p>
            {ticket.version && <p><strong>Software version</strong> {ticket.version}</p>}
            {ticket.reproduction && <><h3>Steps to reproduce</h3><p>{ticket.reproduction}</p></>}
          </section>
          <Sla ticket={ticket} />
          <AttachmentList items={data.attachments.filter((file) => !file.message)} user={user} path={path} remove={mutate} />
          <Satisfaction key={ticket.resolutionCycle} ticket={ticket} ratings={data.ratings} agent={agent} busy={busy} mutate={mutate} />
          {agent ? <>
            <Investigation api={api} path={path} refresh={revision} onVersion={setAnalysisVersion} onRelated={setRelatedSuggestions} onPrepare={prepareReview}
              onReply={usePublicReply} openArticle={openArticle} savedFindings={ticket.investigationReview} />
            <TicketEditor ticket={ticket} agents={agents} busy={busy} mutate={mutate}
              editorDraft={editorDraft} staleDraft={editorDraft !== null && editorDraft.revision !== analysisVersion} onDiscard={() => setEditorDraft(null)}>
              <RelatedTickets api={api} ticket={ticket} revision={revision} suggestions={relatedSuggestions} openTicket={openTicket} openIncident={openIncident} />
              {conversation}
            </TicketEditor>
          </> : <>
            {ticket.tags.length > 0 && <div className="tag-row">{ticket.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>}
            {ticket.status === 'Resolved' && <section className="description"><h3>Resolution</h3><p>{ticket.resolution}</p><button className="secondary" disabled={busy} onClick={() => { if (window.confirm('Reopen this ticket?')) mutate('/reopen', 'POST') }}>Reopen ticket</button></section>}
            {conversation}
          </>}
        </>}
      </div>
    </Modal>
  )
}
