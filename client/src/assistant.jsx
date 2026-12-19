import { useEffect, useRef, useState } from 'react'
import { Bot, Copy, Plus, Send, Sparkles, Trash2, X } from 'lucide-react'
import { Markdown } from './ticket-tools.jsx'

const prompts = {
  agent: ['Which tickets need immediate attention?', 'Show agent workloads', 'How are we doing against our SLAs?'],
  requester: ['Which of my tickets are still open?', 'How do I reopen a ticket?', 'Help me draft a ticket'],
}

export function ReferenceCards({ items, openTicket, openArticle }) {
  return items?.length > 0 && <div className="references">{items.map((item) => <button type="button" className="reference-card" key={item.type + item.id}
    onClick={() => item.type === 'ticket' ? openTicket(item.id) : openArticle(item.id)}><small>{item.label}</small><strong>{item.title}</strong></button>)}</div>
}

export function Assistant({ api, role, context, close, open, openTicket, openArticle, useTicketDraft }) {
  const [index, setIndex] = useState([])
  const [conversation, setConversation] = useState(null)
  const [available, setAvailable] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [retry, setRetry] = useState('')
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const end = useRef(null)
  const sending = useRef(false)
  const lastRequest = useRef(null)
  async function list() {
    const data = await api('/assistant')
    setIndex(data.items); setAvailable(data.available)
  }
  useEffect(() => {
    if (!context) return
    list().catch((error) => setError(error.message))
    if (context.prompt) { setDraft(context.prompt); setConversation(null) }
  }, [api, context])
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }) }, [conversation, busy])
  async function send(message) {
    if (!message.trim() || sending.current) return
    sending.current = true
    const requestId = lastRequest.current?.message === message ? lastRequest.current.id : crypto.randomUUID()
    lastRequest.current = { message, id: requestId }
    setBusy(true); setError(''); setDraft(''); setRetry('')
    try {
      setConversation(await api('/assistant', { method: 'POST', body: { message, requestId,
        ...(context.ticket ? { ticketId: context.ticket } : {}), ...(conversation ? { conversationId: conversation._id } : {}) } }))
      lastRequest.current = null
      list().catch(() => {})
    } catch (error) { setError(error.message); setRetry(message); setDraft(message) }
    finally { setBusy(false); sending.current = false }
  }
  async function clear() {
    if (!conversation || !window.confirm('Clear this conversation and remove its history?')) return
    try { await api('/assistant/' + conversation._id, { method: 'DELETE' }); setConversation(null); await list() }
    catch (error) { setError(error.message) }
  }
  async function copy(value) {
    try { await navigator.clipboard.writeText(value) }
    catch { setError('Copy is unavailable in this browser context.') }
  }
  if (!context) return <button className="assistant-launcher primary" onClick={() => open()}><Sparkles size={19} /> IncidentIQ AI</button>
  return <aside className={`assistant-panel ${expanded ? 'expanded' : ''}`} aria-label="IncidentIQ AI assistant" onKeyDown={(event) => { if (event.key === 'Escape') close() }}>
    <header className="assistant-header"><span className="assistant-mark"><Bot size={21} /></span><div><h2>IncidentIQ AI</h2><small>{context.ticket ? 'Ticket context attached' : role === 'agent' ? 'Agent copilot' : 'Requester support'}</small></div>
      <button className="icon-button" aria-label="Close AI assistant" onClick={close}><X size={20} /></button></header>
    <div className="assistant-controls">
      <select value={conversation?._id ?? ''} aria-label="Conversation history" disabled={busy} onChange={async (event) => {
        const id = event.target.value
        if (!id) { setConversation(null); return }
        try { setConversation(await api('/assistant/' + id)) } catch (error) { setError(error.message) }
      }}><option value="">New conversation</option>{index.map((item) => <option value={item._id} key={item._id}>{item.title}</option>)}</select>
      <button className="icon-button" title="New conversation" aria-label="New conversation" disabled={busy} onClick={() => { setConversation(null); setDraft(''); setError('') }}><Plus size={18} /></button>
      <button className="icon-button danger" title="Clear conversation" aria-label="Clear conversation" disabled={busy || !conversation} onClick={clear}><Trash2 size={16} /></button>
      <button className="secondary assistant-expand" onClick={() => setExpanded(!expanded)}>{expanded ? 'Compact' : 'Expand'}</button>
    </div>
    <div className="assistant-log" role="log" aria-live="polite">
      {!conversation?.messages.length && <div className="assistant-intro"><strong>What can I help you with?</strong>
        {(context.ticket ? ['Summarize the latest updates on this ticket', ...prompts[role].slice(1)] : prompts[role])
          .map((prompt) => <button className="secondary" disabled={busy} key={prompt} onClick={() => send(prompt)}>{prompt}</button>)}</div>}
      {conversation?.messages.map((message, index) => <article className={`chat-message ${message.role}`} key={index}>
        {message.role === 'user' ? <p>{message.text}</p> : <>
          <Markdown>{message.text}</Markdown>{message.draft && <Markdown>{message.draft}</Markdown>}
          {message.ticketDraft && <div className="assistant-ticket-draft"><strong>{message.ticketDraft.title}</strong>
            <p>{message.ticketDraft.description}</p>
            <button type="button" className="primary" onClick={() => useTicketDraft(message.ticketDraft)}>Use this draft</button>
          </div>}
          {message.issue && <p className="muted">{message.issue}</p>}
          <ReferenceCards items={message.references} openTicket={openTicket} openArticle={openArticle} />
          <button className="icon-button" title="Copy response" aria-label="Copy response" onClick={() => copy([message.text, message.draft].filter(Boolean).join('\n\n'))}><Copy size={15} /></button>
        </>}
      </article>)}
      {busy && <p className="muted" role="status">Checking your workspace…</p>}
      {error && <p className="error" role="alert">{error} {retry && <button className="secondary" onClick={() => send(retry)}>Retry</button>}</p>}
      <div ref={end} />
    </div>
    <form className="assistant-form" onSubmit={(event) => { event.preventDefault(); send(draft) }}>
      {!available && <small>AI is unavailable. Workspace lookup is available.</small>}
      <div><input aria-label="Message IncidentIQ AI" placeholder="Ask about a ticket or support workflow" value={draft} maxLength={1200} onChange={(event) => setDraft(event.target.value)} />
        <button className="primary" aria-label="Send message" disabled={busy || !draft.trim()}><Send size={17} /></button></div>
    </form>
  </aside>
}

const metricLabels = {
  today: 'New tickets today', critical: 'Critical active tickets', unassigned: 'Unassigned tickets',
  'sla-risk': 'At risk of missing SLA', attention: 'Immediate attention',
}

export function ActionCenter({ api, revision, openBoard }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const load = () => api('/action-center?offset=' + new Date().getTimezoneOffset(), { signal: controller.signal })
      .then((result) => { setData(result); setError('') })
      .catch((error) => { if (error.name !== 'AbortError') setError(error.message) })
    load()
    const timer = setInterval(load, 60_000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [api, revision, reload])
  return <section className="action-center stack" aria-labelledby="action-heading">
    <h2 id="action-heading">Action Center</h2>
    {error && <><p className="error" role="alert">{error}</p><button className="secondary" onClick={() => setReload(reload + 1)}>Retry</button></>}
    {!data && !error && <p role="status">Loading queue metrics…</p>}
    {data && <>
      <div className="action-metrics">{Object.entries(metricLabels).map(([filter, label]) =>
        <button className="module-card metric-button" key={filter} onClick={() => openBoard(filter)}>
          <span>{label}</span><strong>{data.metrics[filter]}</strong>
        </button>)}</div>
      <section className="module-card stack"><h2>Current agent workload</h2>
        {data.workloads.length ? data.workloads.map(({ _id, name, active, critical }) =>
          <button className="workload-row" key={_id} onClick={() => openBoard('active', _id)}>
            <strong>{name}</strong><span>{active} active</span><span>{critical} P1</span>
          </button>) : <span className="muted">No support agents found.</span>}
      </section>
    </>}
  </section>
}
