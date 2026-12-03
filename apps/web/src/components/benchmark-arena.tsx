'use client'

import type {Profile} from '@webpulse/chaos-engine'
import type {BenchmarkReport} from '../benchmark/runner'

const scenarioNames: Record<Profile, string> = {
  COMMUTER_TUNNEL: 'Commuter tunnel',
  CONGESTED_CELL_3G: 'Congested 3G',
  ELEVATOR_FLAP: 'Elevator micro-outages',
  CLEAN_FIBER: 'Clean fiber',
}

const precise = (value: number | null, unit: string, digits = 1) =>
  value === null ? '—' : value.toFixed(digits) + ' ' + unit

function download(body: string, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([body], {type}))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function exportReport(report: BenchmarkReport, format: 'json' | 'csv') {
  const filename = 'webpulse-' + report.profile.toLowerCase()
  if (format === 'json') {
    download(JSON.stringify(report, null, 2), filename + '.json', 'application/json')
    return
  }
  const fields = ['mode', 'p50Ms', 'p95Ms', 'committed', 'prefetchHits', 'eligibleReads', 'bytes',
    'warningSeconds', 'leadToBreachSeconds', 'leadToBlackoutSeconds', 'forecastErrorSeconds', 'completed', 'failures'] as const
  const rows = [fields.join(','), ...[report.baseline, report.predictive].map(run => fields.map(field => run[field] ?? '').join(','))]
  download(rows.join('\r\n'), filename + '.csv', 'text/csv;charset=utf-8')
}

function phaseMessage(profile: Profile, elapsed: number) {
  if (profile !== 'COMMUTER_TUNNEL') return 'Workload in progress'
  if (elapsed < 10) return 'Stable link'
  if (elapsed < 28) return 'Degradation ramp'
  if (elapsed < 40) return 'Tunnel blackout'
  return 'Link recovery'
}

interface BenchmarkProps {
  profile: Profile
  setProfile: (profile: Profile) => void
  run: () => void
  apply: () => void
  applying: boolean
  elapsed: number | null
  report: BenchmarkReport | null
  error: string | null
  serial: boolean
}

export function BenchmarkArena({profile, setProfile, run, apply, applying, elapsed, report, error, serial}: BenchmarkProps) {
  const rows: Array<[string, (row: BenchmarkReport['baseline']) => string]> = [
    ['Incidents committed', row => row.committed + ' / 10'],
    ['Completed actions', row => row.completed + ' / ' + (row.completed + row.failures)],
    ['P50 action latency', row => precise(row.p50Ms, 'ms')],
    ['P95 action latency', row => precise(row.p95Ms, 'ms')],
    ['Encoded body bytes', row => row.bytes.toLocaleString('en-US')],
    ['Degraded prefetch hits', row => row.prefetchHits + ' / ' + row.eligibleReads],
    ['Warning before breach', row => precise(row.leadToBreachSeconds, 's')],
    ['Warning before blackout', row => precise(row.leadToBlackoutSeconds, 's')],
    ['Forecast error', row => precise(row.forecastErrorSeconds, 's')],
  ]
  const running = elapsed !== null
  return (
    <section id="benchmark" className="section" aria-labelledby="benchmark-heading">
      <div className="panel-heading"><h2 id="benchmark-heading">Benchmark arena</h2><span className="mono">Seed 42026</span></div>
      <div className="benchmark-body">
        <p className="muted">Compare the same inspection workload under one seeded network profile.</p>
        <div className="benchmark-controls">
          <label>Network profile
            <select data-testid="profile" value={profile} disabled={running || applying} onChange={event => setProfile(event.target.value as Profile)}>
              {Object.entries(scenarioNames).map(([value, title]) => <option value={value} key={value}>{title}</option>)}
            </select>
          </label>
          <button type="button" disabled={running || applying} onClick={apply}>{applying ? 'Applying…' : 'Apply to workspace'}</button>
          <button type="button" data-testid="demo" className="primary" disabled={running || applying} onClick={run}>
            {running ? 'Benchmark running…' : 'Run judge demo'}
          </button>
        </div>
        {running && <div className="progress">
          <span className="mono">{Math.floor(elapsed)} / {serial ? 120 : 60} s · {phaseMessage(profile, elapsed % 60)}</span>
          <progress aria-label="Benchmark progress" value={elapsed} max={serial ? 120 : 60} />
        </div>}
        {error && <p role="alert" className="error">{error}</p>}
        {report && <>
          <table className="compare">
            <thead><tr><th scope="col">Measured outcome</th><th scope="col">Reactive</th><th scope="col">Predictive</th></tr></thead>
            <tbody>{rows.map(([label, format]) => (
              <tr key={label}><th scope="row">{label}</th><td className="mono">{format(report.baseline)}</td><td className="mono">{format(report.predictive)}</td></tr>
            ))}</tbody>
          </table>
          <p role="status">{report.savingsPercent === null ? 'Bandwidth comparison unavailable.' : 'Encoded body savings ' + report.savingsPercent.toFixed(1) + '%'}</p>
          <div className="button-row">
            <button data-testid="benchmark-json" type="button" onClick={() => exportReport(report, 'json')}>Export JSON</button>
            <button data-testid="benchmark-csv" type="button" onClick={() => exportReport(report, 'csv')}>Export CSV</button>
          </div>
        </>}
      </div>
    </section>
  )
}
