import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft, ArrowRight, BookOpen, ChartNoAxesCombined, CircleHelp, Columns3, GitMerge, Headphones, Inbox, LayoutDashboard, LogOut, PanelLeft, Plus, Search, SlidersHorizontal, Ticket, X } from 'lucide-react'
import { workspaceApi } from './api.js'
import { Brand, SignIn, SignUp } from './auth.jsx'
import { Avatar, columns, ErrorMessage, NewTicket, TicketCard, TicketDrawer } from './tickets.jsx'
import './styles.css'
import { applyTheme, NotificationCenter, ThemeButton } from './workspace-tools.jsx'
import { Knowledge, Incidents } from './modules.jsx'
import { ActionCenter, Assistant } from './assistant.jsx'
import './workspace.css'

applyTheme()
const Reports = lazy(() => import('./reports.jsx'))

const getTicketId = () => window.location.hash.match(/^#ticket\/([0-9a-f]{24})$/i)?.[1] ?? ''

function Workspace({ user, onExpired }) {
  const isAgent = user.role === 'agent'
  const request = useCallback(async (path, options) => {
    try {
      return await workspaceApi(user.role, path, options)
    } catch (error) {
      if (error.status === 401 && !options?.signal?.aborted) onExpired()
      throw error
    }
  }, [user.role, onExpired])
  const [view, setView] = useState(isAgent ? 'overview' : 'mine')
  const [ticketId, setTicketId] = useState(getTicketId)
  const [articleId, setArticleId] = useState('')
  const [incidentId, setIncidentId] = useState('')
  const [assistant, setAssistant] = useState(null)
  const [showCreate, setShowCreate] = useState(false)
  const [focus, setFocus] = useState('')
  const [showFilters, setShowFilters] = useState(false)
  const [search, setSearch] = useState('')
  const [priority, setPriority] = useState('')
  const [assignee, setAssignee] = useState('')
  const [page, setPage] = useState(1)
  const [agents, setAgents] = useState([])
  const [agentError, setAgentError] = useState('')
  const [accountError, setAccountError] = useState('')
  const [queue, setQueue] = useState(null)
  const [queueError, setQueueError] = useState('')
  const [revision, setRevision] = useState(0)
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('incidentiq.sidebar') === 'collapsed')
  const [toast, setToast] = useState('')
  const refresh = useCallback(() => setRevision((value) => value + 1), [])
  useEffect(() => {
    const stream = new EventSource(`/api/${user.role}/events`)
    stream.addEventListener('refresh', refresh)
    stream.addEventListener('expired', onExpired)
    stream.onerror = () => { request('/auth/me').then((account) => { if (!account) onExpired() }).catch(() => {}) }
    return () => stream.close()
  }, [user.role, refresh, onExpired, request])

  useEffect(() => {
    if (!toast) return
    const timeout = setTimeout(() => setToast(''), 3500)
    return () => clearTimeout(timeout)
  }, [toast])

  useEffect(() => {
    const onHash = () => setTicketId(getTicketId())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => {
    if (!isAgent) return
    const controller = new AbortController()
    request('/agents', { signal: controller.signal }).then(setAgents).catch((error) => {
      if (error.name !== 'AbortError') setAgentError(error.message)
    })
    return () => controller.abort()
  }, [isAgent, request])

  useEffect(() => {
    if (!['board', 'mine'].includes(view)) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ page: String(page) })
      if (search.trim()) params.set('q', search.trim())
      if (priority) params.set('priority', priority)
      const owner = view === 'mine' && isAgent ? user._id : assignee
      if (owner) params.set('assignee', owner)
      if (focus) {
        params.set('focus', focus)
        params.set('offset', String(new Date().getTimezoneOffset()))
      }
      request(`/tickets?${params}`, { signal: controller.signal }).then((result) => {
        if (controller.signal.aborted) return
        setQueue(result)
        setQueueError('')
      }).catch((error) => { if (error.name !== 'AbortError') setQueueError(error.message) })
    }, 180)
    return () => { clearTimeout(timer); controller.abort() }
  }, [request, view, user._id, isAgent, search, priority, assignee, focus, page, revision])

  function changeView(nextView) {
    if (view === nextView && !search && !priority && !assignee && !focus && page === 1) return
    setView(nextView)
    setSearch('')
    setPage(1)
    setPriority('')
    setAssignee('')
    setFocus('')
    setQueue(null)
  }

  function openBoard(filter, owner = '') {
    changeView('board')
    setFocus(filter)
    setAssignee(owner)
  }

  function openTicket(id) {
    if (id) setAssistant(null)
    setTicketId(id)
    if (id) window.location.hash = `ticket/${id}`
    else window.history.replaceState(null, '', window.location.pathname + window.location.search)
  }

  function openArticle(id) {
    setShowCreate(false); setAssistant(null); openTicket(''); setArticleId(id); setView('knowledge')
  }

  function openIncident(id) {
    openTicket(''); setIncidentId(id); setView('incidents')
  }

  function openAssistant(id, prompt) {
    openTicket(''); setAssistant({ ticket: id, prompt })
  }

  async function signOut() {
    try {
      await request('/auth/logout', { method: 'POST' })
      window.location.replace('/signin')
    } catch (error) {
      setAccountError(error.message)
    }
  }

  const moduleTitles = { reports: 'Reports', knowledge: 'Knowledge base', incidents: 'Incidents', overview: 'Overview' }
  const title = moduleTitles[view] ?? (view === 'board' ? 'Support board' : isAgent ? 'Assigned to me' : 'My tickets')
  const tickets = queue?.items ?? []
  const filterCount = Number(Boolean(priority)) + Number(Boolean(assignee)) + Number(Boolean(focus))
  const focusLabels = { today: 'New today', critical: 'Active P1', unassigned: 'Unassigned', 'sla-risk': 'SLA risk', attention: 'Immediate attention', active: 'Active tickets' }

  return <div className={`app-shell ${collapsed ? 'sidebar-collapsed' : ''}`}>
    <aside className="sidebar">
      <Brand />
      <nav className="workspace-nav" aria-label="Workspace">
        {isAgent && <button title="Overview" aria-current={view === 'overview' ? 'page' : undefined} className={view === 'overview' ? 'active' : ''} onClick={() => changeView('overview')}><LayoutDashboard size={18} /> <span>Overview</span></button>}
        {isAgent && <button title="Support board" aria-current={view === 'board' ? 'page' : undefined} className={view === 'board' ? 'active' : ''} onClick={() => changeView('board')}><Columns3 size={18} /> <span>Support board</span></button>}
        {!isAgent && <button title="My tickets" aria-current={view === 'mine' ? 'page' : undefined} className={view === 'mine' ? 'active' : ''} onClick={() => changeView('mine')}><Inbox size={18} /> <span>My tickets</span></button>}
        {isAgent && <button title="Incidents" aria-current={view === 'incidents' ? 'page' : undefined} className={view === 'incidents' ? 'active' : ''} onClick={() => openIncident('')}><GitMerge size={18} /> <span>Incidents</span></button>}
        {isAgent && <button title="Reports" aria-current={view === 'reports' ? 'page' : undefined} className={view === 'reports' ? 'active' : ''} onClick={() => changeView('reports')}><ChartNoAxesCombined size={18} /> <span>Reports</span></button>}
        <button title="Knowledge base" aria-current={view === 'knowledge' ? 'page' : undefined} className={view === 'knowledge' ? 'active' : ''} onClick={() => openArticle('')}><BookOpen size={18} /> <span>Knowledge base</span></button>
      </nav>
      <div className="account">
        <ErrorMessage>{accountError}</ErrorMessage>
        <div className="account-row"><Avatar name={user.name} /><div><strong>{user.name}</strong><small>{isAgent ? 'Support agent' : 'Requester'}</small></div>
          <button className="icon-button" onClick={signOut} aria-label="Sign out" title="Sign out"><LogOut size={18} /></button></div>
      </div>
    </aside>
    <main className="workspace">
      <div className="workspace-top">
        <button className="icon-button" title="Toggle sidebar" aria-label="Toggle sidebar" aria-expanded={!collapsed} onClick={() => {
          localStorage.setItem('incidentiq.sidebar', collapsed ? 'expanded' : 'collapsed')
          setCollapsed(!collapsed)
        }}><PanelLeft size={19} /></button>
        <span className="workspace-label"><Headphones size={17} /> IncidentIQ / {title}</span>
        <div className="header-actions"><ThemeButton /><NotificationCenter api={request} revision={revision} openTicket={openTicket} />
          <details className="header-menu"><summary className="icon-button" aria-label="Account menu" title="Account menu"><Avatar name={user.name} /></summary><div className="menu-panel account-menu"><strong>{user.name}</strong><span>{user.email}</span><button className="secondary" onClick={signOut}><LogOut size={16} /> Sign out</button></div></details>
        </div>
      </div>
      <header className="page-header">
        <h1>{title}</h1>
        {!moduleTitles[view] && <button className="primary new-ticket-button" onClick={() => setShowCreate({})}><Plus size={19} /> New ticket</button>}
      </header>
      {view === 'reports' ? <Suspense fallback={<p className="loading">Loading reports…</p>}><Reports api={request} revision={revision} /></Suspense>
        : view === 'knowledge' ? <Knowledge api={request} agent={isAgent} articleId={articleId} openArticle={openArticle} />
        : view === 'incidents' ? <Incidents api={request} agents={agents} incidentId={incidentId} openIncident={openIncident} openTicket={openTicket} revision={revision} />
        : view === 'overview' ? <ActionCenter api={request} revision={revision} openBoard={openBoard} /> : <>
      <div className="toolbar">
        <label className="search"><Search size={18} /><input aria-label="Search tickets" placeholder="Search by title or ticket ID…" value={search} onChange={(event) => { setSearch(event.target.value); setPage(1) }} />{search && <button className="icon-button" aria-label="Clear search" onClick={() => { setSearch(''); setPage(1) }}><X size={16} /></button>}</label>
        <button className={`secondary ${showFilters ? 'filter-active' : ''}`} aria-expanded={showFilters} onClick={() => setShowFilters(!showFilters)}><SlidersHorizontal size={17} /> Filters{filterCount ? ` (${filterCount})` : ''}</button>
        {focus && <button className="secondary filter-active" onClick={() => { setFocus(''); setAssignee(''); setPage(1) }}>{focusLabels[focus]} <X size={14} aria-label="Clear queue filter" /></button>}
        <span className="result-count" aria-live="polite">{queue ? `${queue.total} ${queue.total === 1 ? 'ticket' : 'tickets'}` : ''}</span>
      </div>
      {showFilters && <div className="filter-panel">
        <label>Priority<select value={priority} onChange={(event) => { setPriority(event.target.value); setPage(1) }}><option value="">All priorities</option><option value="untriaged">Untriaged</option><option value="P1">P1 Critical</option><option value="P2">P2 High</option><option value="P3">P3 Medium</option><option value="P4">P4 Low</option></select></label>
        {view === 'board' && <label>Assignee<select value={assignee} onChange={(event) => { setAssignee(event.target.value); setPage(1) }}><option value="">All assignees</option><option value="unassigned">Unassigned</option><option value={user._id}>Assigned to me</option>{agents.filter((agent) => agent._id !== user._id).map((agent) => <option value={agent._id} key={agent._id}>{agent.name}</option>)}</select></label>}
        {filterCount > 0 && <button className="secondary" onClick={() => { setPriority(''); setAssignee(''); setFocus(''); setPage(1) }}>Clear filters</button>}
      </div>}
      <ErrorMessage>{queueError || agentError}</ErrorMessage>
      {queueError && <button className="secondary retry" onClick={refresh}>Retry</button>}
      {!queue && !queueError && <div className="skeleton-grid" role="status" aria-label="Loading tickets"><i /><i /><i /><i /></div>}
      {queue && (view === 'board' ? <section className="board" aria-label="Tickets by status">
        {columns.map(({ label, color }) => {
          const items = tickets.filter((ticket) => ticket.status === label)
          return <section className="column" key={label} aria-label={label}>
            <header className="column-header"><span className={`status-dot ${color}`} /><h2>{label}</h2><span className="column-count">{items.length}</span></header>
            {items.length ? items.map((ticket) => <TicketCard ticket={ticket} onOpen={openTicket} key={ticket._id} />) : <p className="empty-column">No tickets</p>}
          </section>
        })}
      </section> : <section className="my-tickets" aria-label={title}>
        {tickets.length ? tickets.map((ticket) => <div className="list-ticket" key={ticket._id}><span className="list-status">{ticket.status}</span><TicketCard ticket={ticket} onOpen={openTicket} /></div>) : <div className="empty-view"><Ticket size={28} /><h2>No tickets found</h2><p>New tickets that match this view will appear here.</p></div>}
      </section>)}
      {queue && (page > 1 || queue.total > queue.pageSize) && <nav className="pagination" aria-label="Ticket pages">
        <button className="secondary" onClick={() => setPage(page - 1)} disabled={page === 1}><ArrowLeft size={16} /> Previous</button>
        <span>Page {page}</span>
        <button className="secondary" onClick={() => setPage(page + 1)} disabled={page * queue.pageSize >= queue.total}>Next <ArrowRight size={16} /></button>
      </nav>}
      </>}
      {showCreate && <NewTicket api={request} initial={showCreate} onClose={() => setShowCreate(false)} onCreated={(ticket) => { setShowCreate(false); refresh(); openTicket(ticket._id); setToast('Ticket created') }} />}
      {ticketId && <TicketDrawer key={ticketId} api={request} id={ticketId} user={user} agents={agents} onClose={() => openTicket('')} onUpdated={refresh}
        revision={revision} openTicket={openTicket} openAssistant={openAssistant} openIncident={openIncident} openArticle={openArticle} />}
      <Assistant key={assistant ? assistant.ticket ?? 'open' : 'closed'} api={request} role={user.role} context={assistant} close={() => setAssistant(null)} open={openAssistant} openTicket={openTicket} openArticle={openArticle}
        useTicketDraft={(draft) => { setAssistant(null); setShowCreate(draft) }} />
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  </div>
}

function App() {
  const role = window.location.pathname.match(/^\/(requester|agent)$/)?.[1]
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(Boolean(role))
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [registrationComplete, setRegistrationComplete] = useState(false)
  const expireWorkspace = useCallback(() => {
    setUser((current) => current === user ? null : current)
  }, [user])

  function openWorkspace(account) {
    if (account.role !== role) {
      window.location.replace(`/${account.role}${role ? '' : window.location.hash}`)
      return
    }
    setRegistrationComplete(false)
    setUser(account)
  }

  function finishRegistration() {
    window.history.replaceState(null, '', '/signin')
    setRegistrationComplete(true)
  }

  useEffect(() => {
    if (!role) return
    const controller = new AbortController()
    workspaceApi(role, '/auth/me', { signal: controller.signal }).then((account) => {
      if (!controller.signal.aborted) setUser(account)
    }).catch((error) => {
      if (error.status !== 401 && error.name !== 'AbortError') setError(error.message)
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [role, attempt])
  if (loading) return <main className="loading muted">Loading support desk…</main>
  if (error) return <main className="signin-shell"><section className="signin"><CircleHelp size={26} /><h1>Support desk unavailable</h1><ErrorMessage>{error}</ErrorMessage><button className="primary" onClick={() => { setError(''); setLoading(true); setAttempt(attempt + 1) }}>Retry</button></section></main>
  if (!user && window.location.pathname === '/signup') return <SignUp onRegistered={finishRegistration} />
  if (!user) return <SignIn onSignIn={openWorkspace} registrationComplete={registrationComplete} />
  return <Workspace user={user} onExpired={expireWorkspace} />
}

createRoot(document.getElementById('root')).render(<App />)
