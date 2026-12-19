import { useEffect, useState } from 'react'
import { Bell, Check, Moon, Sun } from 'lucide-react'

const themeKey = 'incidentiq.theme'
export function applyTheme(value = localStorage.getItem(themeKey)) {
  document.documentElement.dataset.theme = value || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
}

export function ThemeButton() {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === 'dark')
  return <button className="icon-button" title={dark ? 'Light theme' : 'Dark theme'} aria-label={dark ? 'Light theme' : 'Dark theme'} onClick={() => {
    const value = dark ? 'light' : 'dark'
    localStorage.setItem(themeKey, value)
    applyTheme(value)
    setDark(!dark)
  }}>{dark ? <Sun size={18} /> : <Moon size={18} />}</button>
}

export function NotificationCenter({ api, revision, openTicket }) {
  const [data, setData] = useState({ items: [], unread: 0 })
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    api('/notifications', { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted && result) setData(result)
    }).catch((error) => {
      if (error.name !== 'AbortError') setError(error.message)
    })
    return () => controller.abort()
  }, [api, revision])
  async function read(id) {
    try {
      setError('')
      await api(id ? `/notifications/${id}/read` : '/notifications/read', { method: 'POST' })
      setData(await api('/notifications'))
    } catch (error) { setError(error.message) }
  }
  return <details className="header-menu notifications">
    <summary className="icon-button" aria-label={`Notifications, ${data.unread} unread`} title="Notifications"><Bell size={18} />{data.unread > 0 && <span className="unread-count">{data.unread}</span>}</summary>
    <div className="menu-panel">
      <div className="section-heading"><h2>Notifications</h2><button className="secondary" disabled={!data.unread} onClick={() => read()}>Mark all read</button></div>
      {error && <p className="error" role="alert">{error}</p>}
      {!data.items.length && <p className="muted">You’re all caught up.</p>}
      {data.items.map((item) => <article className={`notification ${item.readAt ? '' : 'unread'}`} key={item._id}>
        <button className="plain-button" onClick={(event) => {
          event.currentTarget.closest('details').open = false
          openTicket(item.ticket)
          if (!item.readAt) void read(item._id)
        }}><strong>IQ-{item.number} · {item.event}</strong><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time></button>
        {!item.readAt && <button className="icon-button" aria-label="Mark notification as read" onClick={() => read(item._id)}><Check size={16} /></button>}
      </article>)}
    </div>
  </details>
}
