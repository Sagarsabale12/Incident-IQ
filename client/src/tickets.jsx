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

const reviewFields = {
  summary: ['Problem summary', 3000], impact: ['Business impact', 1500], possibleCause: ['Possible root cause', 2000],
  nextAction: ['Recommended next action', 2200], troubleshooting: ['Troubleshooting steps', 3000],
  questions: ['Questions for requester', 1000], solutions: ['Knowledge base solutions', 2400],
  majorIncident: ['Major incident recommendation', 1200],
}

function TicketEditor({ ticket, agents, busy, mutate, editorDraft, staleDraft, onDiscard, openArticle }) {
  const [priority, setPriority] = useState(editorDraft?.priority ?? ticket.priority ?? '')
  const [selectedTags, setTags] = useState(editorDraft?.tags ?? ticket.tags)
  const [resolution, setResolution] = useState(editorDraft?.resolution ?? ticket.resolution)
  const [rejected, setRejected] = useState([])
  const editor = useRef(null)
  function reject(field) {
    const fields = editor.current.elements
    if (field === 'priority') setPriority(ticket.priority ?? '')
    else if (field === 'tags') setTags(ticket.tags)
    else if (field === 'resolution') setResolution(ticket.resolution)
    else fields[field].value = field === 'assignee' ? ticket.assignee?._id ?? ''
      : field === 'category' ? ticket.category ?? '' : ticket.investigationReview?.[field] ?? ''
    setRejected([...rejected, field])
  }
  function rejectAction(field, label, value) {
    return value != null && !rejected.includes(field) && <button className="plain-button reject-review" type="button"
      aria-label={`Reject ${label.toLowerCase()} recommendation`} onClick={() => reject(field)}>Restore saved value</button>
  }
  function submit(event) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const body = {}
    if (data.get('status') !== ticket.status) body.status = data.get('status')
    if (data.get('category') !== (ticket.category ?? '')) body.category = data.get('category')
    if ((data.get('assignee') || null) !== (ticket.assignee?._id ?? null)) body.assignee = data.get('assignee') || null
    if (resolution !== ticket.resolution) body.resolution = resolution
    if ((priority || null) !== ticket.priority) body.priority = priority || null
    if (selectedTags.join(',') !== ticket.tags.join(',')) body.tags = selectedTags
    const review = Object.fromEntries(Object.keys(reviewFields).map((field) => [field, data.get(field).trim()]))
    if (Object.keys(review).some((field) => review[field] !== (ticket.investigationReview?.[field] ?? ''))) body.investigationReview = review
    if (body.status === 'Resolved' && !window.confirm('Resolve this ticket and share the resolution with the requester?')) return
    if (Object.keys(body).length) {
      if (editorDraft) body.analysisRevision = editorDraft.revision
      mutate('', 'PATCH', body)
    }
  }
  return (
    <form className="ticket-editor" onSubmit={submit} ref={editor}>
      {editorDraft && <div className="module-toolbar"><span role="status">{staleDraft ? 'Outdated AI draft. Review the latest analysis.' : 'Review the AI draft before saving.'}</span>
        <button type="button" className="secondary" onClick={onDiscard}>Discard AI changes</button></div>}
      <div className="field-grid">
        <label>Status<select name="status" defaultValue={ticket.status}>{columns.map(({ label }) => <option key={label}>{label}</option>)}</select></label>
        <div><label>Priority<select value={priority} onChange={(event) => setPriority(event.target.value)}><option value="">Untriaged</option>{Object.entries(priorities).map(([code, label]) => <option value={code} key={code}>{code} {label}</option>)}</select></label>{rejectAction('priority', 'Priority', editorDraft?.priority)}</div>
        <div><label>Assignee<select name="assignee" defaultValue={editorDraft?.assignee?._id ?? ticket.assignee?._id ?? ''}><option value="">Unassigned</option>{agents.map((agent) => <option key={agent._id} value={agent._id}>{agent.name}</option>)}</select></label>{rejectAction('assignee', 'Assignee', editorDraft?.assignee)}</div>
      </div>
      {editorDraft?.assignee && !rejected.includes('assignee') && <p className="muted">{editorDraft.assignee.reason}</p>}
      <label>Category<input name="category" defaultValue={editorDraft?.category ?? ticket.category ?? ''} maxLength={60} /></label>
      {rejectAction('category', 'Category', editorDraft?.category)}
      <TagPicker value={selectedTags} onChange={setTags} />
      {rejectAction('tags', 'Tags', editorDraft?.tags)}
      <label>Resolution summary<textarea name="resolution" rows="2" maxLength={1500} value={resolution} onChange={(event) => setResolution(event.target.value)} placeholder="Required when resolving the ticket" /></label>
      {rejectAction('resolution', 'Resolution', editorDraft?.resolution)}
      <details open={editorDraft ? true : undefined} className="review-details"><summary>Investigation fields</summary>
        {Object.entries(reviewFields).map(([field, [label, maxLength]]) => <div className="review-field" key={field}><label>{label}
          <textarea name={field} rows={2} maxLength={maxLength} defaultValue={editorDraft?.review?.[field] ?? ticket.investigationReview?.[field] ?? ''} />
        </label>{rejectAction(field, label, editorDraft?.review?.[field] || undefined)}</div>)}
        {editorDraft?.knowledgeBase?.length > 0 && <ul>{editorDraft.knowledgeBase.map(({ id, title }) =>
          <li key={id}><button className="plain-button" type="button" onClick={() => openArticle(id)}>{title}</button></li>)}</ul>}
      </details>
      <div className="form-actions"><button className="primary" disabled={busy || staleDraft}>Save changes</button></div>
    </form>
  )
}

export function TicketDrawer({ api, id, user, agents, onClose, onUpdated, revision, openTicket, openAssistant, openIncident, openArticle }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [tab, setTab] = useState('conversation')
  const [draft, setDraft] = useState('')
  const [replyRevision, setReplyRevision] = useState(null)
  const [pendingReply, setPendingReply] = useState(null)
  const [visibility, setVisibility] = useState('public')
  const [evidence, setEvidence] = useState('')
  const [files, setFiles] = useState([])
  const [progress, setProgress] = useState(null)
  const [editorDraft, setEditorDraft] = useState(null)
  const [analysisVersion, setAnalysisVersion] = useState(null)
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
      if (suffix === '/messages') { setDraft(''); setFiles([]); setEvidence(''); setReplyRevision(null); setPendingReply(null) }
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
    const list = (entries, max) => (entries ?? []).join('\n').slice(0, max)
    setEditorDraft({
      revision: version, priority: output.priority, category: output.category,
      tags: output.tags?.length ? output.tags : undefined, assignee: output.assignee,
      resolution: output.resolution ?? undefined, knowledgeBase: output.knowledgeBase, relatedTickets: output.relatedTickets,
      review: {
        summary: output.summary?.slice(0, 3000), impact: output.impact,
        possibleCause: list(output.possibleCauses?.length ? output.possibleCauses : [output.recommendedSolution?.reason?.quote].filter(Boolean), 2000),
        nextAction: list(output.nextActions, 2200), troubleshooting: list(output.troubleshooting, 3000),
        questions: list(output.questions?.filter(({ asked }) => !asked).map(({ question }) => question), 1000),
        solutions: list([...(output.recommendedSolution?.steps ?? []), ...(output.knowledgeBase ?? []).map(({ title, summary }) => title + '\n' + summary)], 2400),
        majorIncident: output.majorIncident,
      },
    })
    setPendingReply(null)
    if (output.publicReply) {
      if (!draft.trim() || replyRevision !== null && replyRevision !== version) {
        setDraft(output.publicReply); setReplyRevision(version); setVisibility('public'); setTab('conversation')
      } else setPendingReply({ text: output.publicReply, version })
    }
  }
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
            <Investigation api={api} path={path} refresh={revision} onVersion={setAnalysisVersion} onPrepare={prepareReview} />
            <TicketEditor key={JSON.stringify(editorDraft ?? [ticket.status, ticket.priority, ticket.category, ticket.tags, ticket.assignee?._id, ticket.resolution, ticket.investigationReview])}
              ticket={ticket} agents={agents} busy={busy} mutate={mutate}
              editorDraft={editorDraft} staleDraft={editorDraft !== null && editorDraft.revision !== analysisVersion} onDiscard={() => setEditorDraft(null)} openArticle={openArticle} />
            <RelatedTickets api={api} ticket={ticket} revision={revision} suggestions={editorDraft?.revision === analysisVersion ? editorDraft?.relatedTickets : undefined} openTicket={openTicket} openIncident={openIncident} />
          </> : <>
            {ticket.tags.length > 0 && <div className="tag-row">{ticket.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>}
            {ticket.status === 'Resolved' && <section className="description"><h3>Resolution</h3><p>{ticket.resolution}</p><button className="secondary" disabled={busy} onClick={() => { if (window.confirm('Reopen this ticket?')) mutate('/reopen', 'POST') }}>Reopen ticket</button></section>}
          </>}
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
              {pendingReply?.version === analysisVersion && <div className="module-toolbar">
                <button className="secondary" type="button" onClick={() => {
                  if (!window.confirm('Replace the current reply with the AI suggestion?')) return
                  setDraft(pendingReply.text); setReplyRevision(pendingReply.version); setVisibility('public'); setPendingReply(null); replyRef.current?.focus()
                }}>Use suggested reply</button>
                <button className="secondary" type="button" onClick={() => setPendingReply(null)}>Dismiss</button>
              </div>}
              <div className="message-field"><label htmlFor="ticket-message-body">{visibility === 'internal' ? 'Internal note' : 'Reply'}</label>
                <textarea id="ticket-message-body" ref={replyRef} value={draft} onChange={(event) => setDraft(event.target.value)} rows="3" maxLength={2000} required={!files.length || visibility === 'internal' && Boolean(evidence)} /></div>
              <Files api={api} files={files} setFiles={setFiles} progress={progress} />
              <div className="form-actions"><button className="primary" disabled={busy || staleReply || !draft.trim() && !files.length}>{visibility === 'internal' ? 'Add note' : 'Send reply'}</button></div>
            </form>
          </> : <ul className="activity">{ticket.history.slice().reverse().map((event, index) => <li key={index}>
            <strong>{event.actor?.name || 'Support'}</strong> {event.action}<span>{new Date(event.createdAt).toLocaleString()}</span>
          </li>)}</ul>}
        </>}
      </div>
    </Modal>
  )
}
