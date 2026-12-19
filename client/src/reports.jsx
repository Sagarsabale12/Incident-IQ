import { useEffect, useState } from 'react'
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { ErrorMessage } from './tickets.jsx'

const metricLabels = {
  total: 'Total tickets', open: 'Open', inProgress: 'In progress', waiting: 'Waiting for requester',
  resolved: 'Resolved', unassigned: 'Unassigned', reopened: 'Reopened', responseMinutes: 'Avg first response (min)',
  resolutionMinutes: 'Avg resolution (min)', slaCompliance: 'SLA compliance', slaBreaches: 'Breached SLA cycles',
  resolutionRate: 'Resolution rate', csat: 'CSAT', averageRating: 'Average rating',
}
const percent = new Set(['slaCompliance', 'resolutionRate', 'csat'])
const palette = ['#7864db', '#269c94']
const format = (value, key) => value == null ? 'Unavailable' : `${Number(value.toFixed(1))}${percent.has(key) ? '%' : ''}`
function chartRows(rows) {
  return rows.map((row) => ({ period: row.name ?? row._id ?? 'Untriaged', Count: row.count, Active: row.active }))
}
function mergeTrends(first, second, firstName, secondName, field) {
  const dates = [...new Set([...first, ...second].map((item) => item._id))].sort()
  return dates.map((period) => ({
    period, [firstName]: first.find((item) => item._id === period)?.[field] ?? (field === 'count' ? 0 : null),
    [secondName]: second.find((item) => item._id === period)?.[field] ?? (field === 'count' ? 0 : null),
  }))
}
function Chart({ title, rows, keys = ['Count'], line }) {
  const Graph = line ? LineChart : BarChart
  const Series = line ? Line : Bar
  return <section className="module-card chart"><h2>{title}</h2>{rows.length ?
    <ResponsiveContainer width="100%" height={235}><Graph accessibilityLayer data={rows} margin={{ left: -16, right: 12, top: 12 }}>
      <CartesianGrid vertical={false} stroke="var(--line)" /><XAxis dataKey="period" tick={{ fontSize: 11, fill: 'var(--muted)' }} /><YAxis tick={{ fontSize: 11, fill: 'var(--muted)' }} /><Tooltip contentStyle={{ background: 'var(--surface)' }} />
      {keys.length > 1 && <Legend />}{keys.map((key, index) => <Series key={key} dataKey={key} stroke={palette[index]} fill={palette[index]} />)}
    </Graph></ResponsiveContainer> : <p className="muted">No data in this range.</p>}</section>
}

export function downloadText(filename, value, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([value], { type }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export default function Reports({ api, revision }) {
  const [period, setPeriod] = useState('7')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (period === 'custom' && (!start || !end)) { setData(null); return }
    const controller = new AbortController()
    const params = new URLSearchParams({ period, ...(period === 'custom' ? { start, end } : {}) })
    setError('')
    api(`/reports?${params}`, { signal: controller.signal }).then(setData).catch((error) => {
      if (error.name !== 'AbortError') { setError(error.message); setData(null) }
    })
    return () => controller.abort()
  }, [api, revision, period, start, end])
  function exportCsv() {
    const rows = [['Metric', 'Value'], ...Object.entries(metricLabels).map(([key, label]) => [label, format(data.metrics[key], key)])]
    for (const group of ['status', 'priority', 'category', 'workload', 'created', 'resolved', 'response', 'resolution', 'compliance', 'ratings']) {
      rows.push([], [group, 'Count', 'Active', 'Minutes'])
      for (const row of data[group]) rows.push([row.name ?? row._id, row.count, row.active, row.minutes])
    }
    const cell = (value) => {
      const text = String(value ?? '')
      return `"${(/^[\s]*[=+\-@\t\r\n]/.test(text) ? "'" : '') + text.replaceAll('"', '""')}"`
    }
    downloadText('incidentiq-report.csv', rows.map((row) => row.map(cell).join(',')).join('\r\n'), 'text/csv;charset=utf-8')
  }
  return <section className="module-page">
    <div className="module-toolbar">
      <label>Period<select value={period} onChange={(event) => setPeriod(event.target.value)}><option value="today">Today</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="custom">Custom range</option></select></label>
      {period === 'custom' && <><label>Start date<input type="date" value={start} onChange={(event) => setStart(event.target.value)} /></label><label>End date<input type="date" value={end} onChange={(event) => setEnd(event.target.value)} /></label></>}
      <button className="secondary" disabled={!data} onClick={exportCsv}>Export CSV</button><button className="secondary" disabled={!data} onClick={() => window.print()}>Print / Save PDF</button>
    </div>
    <ErrorMessage>{error}</ErrorMessage>
    {data && <>
      <div className="metric-grid">{Object.entries(metricLabels).map(([key, label]) => <div className="module-card metric" key={key}><span>{label}</span><strong>{format(data.metrics[key], key)}</strong></div>)}</div>
      <div className="chart-grid">
        <Chart title="Created and resolved" rows={mergeTrends(data.created, data.resolved, 'Created', 'Resolved', 'count')} keys={['Created', 'Resolved']} line />
        <Chart title="Response and resolution (min)" rows={mergeTrends(data.response, data.resolution, 'First response', 'Resolution', 'minutes')} keys={['First response', 'Resolution']} line />
        <Chart title="Tickets by status" rows={chartRows(data.status)} /><Chart title="Tickets by priority" rows={chartRows(data.priority)} />
        <Chart title="Tickets by category" rows={chartRows(data.category)} /><Chart title="Agent workload" rows={chartRows(data.workload)} keys={['Count', 'Active']} />
        <Chart title="SLA outcomes" rows={chartRows(data.compliance)} /><Chart title="Satisfaction ratings" rows={chartRows(data.ratings)} />
      </div>
      <details className="module-card"><summary>Metric definitions</summary><p>Dates use UTC. Ticket totals, current statuses, priority, category, reopened tickets and assignments describe tickets created in the range. The first tag is used when a category is unavailable. Resolution rate is the resolved share of that cohort. Active workload excludes resolved tickets. Timing averages use recorded SLA cycles with a first reply or resolution in the range. SLA compliance is met divided by met plus breached cycles started in the range. CSAT is the share of submitted ratings of four or five.</p></details>
    </>}
  </section>
}
