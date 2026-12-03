'use client'

import {useEffect, useMemo, useRef, useState} from 'react'
import type {FormEvent} from 'react'
import type {AssetQuery} from '@webpulse/pulse-core'
import type {Profile} from '@webpulse/chaos-engine'
import {usePulse} from '../engine/pulse-client'
import {runBenchmark} from '../benchmark/runner'
import type {BenchmarkReport} from '../benchmark/runner'
import {BenchmarkArena} from './benchmark-arena'
import {PulseRail} from './pulse-rail'

const display = (value: string) => value.charAt(0).toUpperCase() + value.slice(1)
const errorText = (error: unknown) => error instanceof Error ? error.message : 'The request failed. Try again.'

export default function FieldOpsConsole() {
  const pulse = usePulse()
  const [selectedId, setSelectedId] = useState('')
  const [search, setSearch] = useState('')
  const [region, setRegion] = useState('')
  const [minimumScore, setMinimumScore] = useState(0)
  const [severity, setSeverity] = useState<NonNullable<AssetQuery['severity']> | ''>('')
  const [queryInfo, setQueryInfo] = useState<Awaited<ReturnType<typeof pulse.query>> | null>(null)
  const [queryBusy, setQueryBusy] = useState(false)
  const [queryError, setQueryError] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [formError, setFormError] = useState('')
  const [imageFailed, setImageFailed] = useState('')
  const [profile, setProfile] = useState<Profile>('COMMUTER_TUNNEL')
  const [applying, setApplying] = useState(false)
  const [elapsed, setElapsed] = useState<number | null>(null)
  const [report, setReport] = useState<BenchmarkReport | null>(null)
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null)
  const [serial, setSerial] = useState(false)
  const [history, setHistory] = useState<number[]>([])
  const [goodput, setGoodput] = useState<number[]>([])
  const reviewHeading = useRef<HTMLHeadingElement>(null)
  const selected = pulse.assets.find(asset => asset.id === selectedId) ?? pulse.assets[0]
  const image = selected ? pulse.mediaUrl(selected.id) : ''
  const regions = useMemo(() => [...new Set(pulse.assets.map(asset => asset.region))].sort(), [pulse.assets])

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase()
    return pulse.assets.filter(asset => (
      (!region || asset.region === region) &&
      (!severity || asset.severity === severity) &&
      asset.anomalyScore >= minimumScore &&
      (!term || [asset.id, asset.name, asset.region, asset.type].some(value => value.toLowerCase().includes(term)))
    ))
  }, [pulse.assets, search, region, severity, minimumScore])

  useEffect(() => {
    setSerial(new URLSearchParams(window.location.search).get('serial') === '1')
  }, [])
  useEffect(() => {
    if (pulse.forecast?.observation.rttMs !== undefined) {
      const value = pulse.forecast.observation.rttMs
      setHistory(previous => [...previous.slice(-47), value])
    }
    const rate = pulse.forecast?.observation.bps
    if (rate !== undefined) setGoodput(previous => [...previous.slice(-47), rate])
  }, [pulse.forecast])
  useEffect(() => {
    if (reviewing) reviewHeading.current?.focus()
  }, [reviewing])
  const activeId = selected?.id
  const inspectAsset = pulse.inspect
  useEffect(() => {
    if (activeId) void inspectAsset(activeId).catch(() => {})
  }, [activeId, inspectAsset, pulse.profile])


  async function query() {
    setQueryBusy(true)
    setQueryError('')
    try {
      setQueryInfo(await pulse.query({...(region ? {region} : {}), ...(severity ? {severity} : {}), minAnomalyScore: minimumScore}))
    } catch (error) {
      setQueryError(errorText(error))
    } finally {
      setQueryBusy(false)
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected || !title.trim() || saving) return
    if (!reviewing) {
      setNotice('')
      setFormError('')
      setReviewing(true)
      return
    }
    setSaving(true)
    setFormError('')
    try {
      await pulse.save(selected.id, title.trim(), description.trim())
      setNotice('Incident saved.')
      setTitle('')
      setDescription('')
      setReviewing(false)
    } catch (error) {
      setFormError(errorText(error))
    } finally {
      setSaving(false)
    }
  }

  async function resolve(key: string, version: number | null) {
    setFormError('')
    try {
      await pulse.resolve(key, version)
      setNotice(version === null ? 'Pending incident discarded.' : 'Updated incident queued for sync.')
    } catch (error) {
      setFormError(errorText(error))
    }
  }

  async function demo() {
    if (elapsed !== null) return
    setElapsed(0)
    setReport(null)
    setBenchmarkError(null)
    try {
      setReport(await runBenchmark(profile, setElapsed, {serial, reverse: new URLSearchParams(location.search).get('reverse') === '1'}))
    } catch (error) {
      setBenchmarkError(errorText(error))
    } finally {
      setElapsed(null)
    }
  }

  async function apply() {
    setApplying(true)
    setBenchmarkError(null)
    try {
      await pulse.start(profile)
      setHistory([])
      setGoodput([])
    } catch (error) {
      setBenchmarkError(errorText(error))
    } finally {
      setApplying(false)
    }
  }

  return <>
    <header className="top">
      <div className="shell top-inner">
        <a href="#workspace" className="wordmark" aria-label="WebPulse FieldOps">
          <svg viewBox="0 0 26 26" aria-hidden="true"><path d="M2 14h5l3-7 5 13 3-7h6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>WebPulse
        </a>
        <nav className="nav" aria-label="Workspace navigation"><a href="#workspace">Inspections</a><a href="#benchmark">Benchmark</a><a href="#adaptations">Adaptations</a></nav>
      </div>
    </header>
    <main className="shell" id="workspace">
      <div className="intro entrance" data-enter>
        <div><h1>FieldOps console</h1><p>Inspect grid assets and record incidents as connectivity changes.</p></div>
        <a href="#benchmark">Open benchmark arena</a>
      </div>
      <PulseRail forecast={pulse.forecast} state={pulse.state} controlled={pulse.controlled} samples={history} goodput={goodput} />
      {pulse.error && <p className="error banner" role="alert">{pulse.error}</p>}
      <div className="workspace">
        <section className="panel" aria-labelledby="assets-heading">
          <div className="panel-heading"><h2 id="assets-heading">Grid assets</h2><span className="mono">{visible.length} of {pulse.assets.length}</span></div>
          <div className="filters">
            <label>Search assets<input type="search" value={search} placeholder="Name, ID or region" onChange={event => setSearch(event.target.value)} /></label>
            <label>Region
              <select value={region} onChange={event => {setRegion(event.target.value); setQueryInfo(null)}}>
                <option value="">All regions</option>
                {regions.map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
            <label>Severity
              <select value={severity} onChange={event => {setSeverity(event.target.value as typeof severity); setQueryInfo(null)}}>
                <option value="">Any severity</option>
                {['low', 'medium', 'high', 'critical'].map(value => <option key={value} value={value}>{display(value)}</option>)}
              </select>
            </label>
            <label className="score-filter">Minimum anomaly score
              <select value={minimumScore} onChange={event => {setMinimumScore(Number(event.target.value)); setQueryInfo(null)}}>
                <option value={0}>Any score</option>
                {[200, 400, 600, 800].map(value => <option value={value} key={value}>{value} or higher</option>)}
              </select>
            </label>
          </div>
          <ul className="asset-list">
            {visible.map(asset => <li key={asset.id}>
              <button type="button" aria-pressed={selected?.id === asset.id} onClick={() => {
                setSelectedId(asset.id)
                setReviewing(false)
              }}>
                <span><strong>{asset.name}</strong><small>{asset.id} · {display(asset.severity)}</small></span>
                <span className="score mono" aria-label={'Anomaly score ' + asset.anomalyScore}>{asset.anomalyScore}</span>
              </button>
            </li>)}
          </ul>
          {visible.length === 0 && <p className="empty">{pulse.assets.length ? 'No assets match the current filters.' : 'Loading the inspection catalog…'}</p>}
        </section>
        <section className="panel inspection" aria-labelledby="inspect-heading">
          <div className="panel-heading"><h2 id="inspect-heading">Asset inspection</h2><span className="mono">{selected?.id ?? '—'}</span></div>
          {selected && <>
            <div className="inspection-name">
              <div><h3>{selected.name}</h3><p className="muted">{selected.region} · {display(selected.type)}</p></div>
              <span className="mono muted">v{pulse.snapshotVersion}</span>
            </div>
            <div className="media">
              {image && imageFailed !== image ? (
                // Native loading keeps adaptive image requests visible to the service worker.
                <img src={image} alt="Switchgear and power lines in a substation inspection image" onError={() => setImageFailed(image)} />
              ) : <span className="muted">Inspection image unavailable</span>}
              <span className="media-overlay mono">{display(pulse.tier)} tier</span>
            </div>
            <dl className="fact-list">
              <div><dt>Anomaly score</dt><dd className="mono">{selected.anomalyScore} / 1000</dd></div>
              <div><dt>Recorded failures</dt><dd className="mono">{selected.failureCount}</dd></div>
            </dl>
          </>}
          <div className="activity">
            <div className="button-row"><button type="button" disabled={queryBusy || !pulse.assets.length} onClick={() => void query()}>{queryBusy ? 'Calculating…' : 'Calculate reliability'}</button></div>
            {queryError && <p className="error query-result" role="alert">{queryError}</p>}
            {queryInfo && <div className="query-result" aria-live="polite"><p><strong>{queryInfo.location === 'REMOTE' ? 'Remote API' : 'Local worker'}</strong> · {queryInfo.result.assetIds.length} assets · {queryInfo.result.mtbfMinutes === null ? 'MTBF unavailable' : Math.round(queryInfo.result.mtbfMinutes).toLocaleString('en-US') + ' min MTBF'}</p>
              <p className="muted mono" title={queryInfo.digest}>Result digest {queryInfo.digest.slice(0, 12)} · v{queryInfo.result.snapshotVersion}</p>
              <ul className="histogram" aria-label="Anomaly score histogram">
                {queryInfo.result.histogram.map((count, index) => <li key={index} title={index * 200 + '–' + (index === 4 ? 1000 : (index + 1) * 200 - 1)}>
                  <span className="mono">{count}</span><meter min={0} max={Math.max(1, ...queryInfo.result.histogram)} value={count} aria-label={'Count in score band starting at ' + index * 200} />
                </li>)}
              </ul>
            </div>}
          </div>
        </section>
        <section className="panel" aria-labelledby="incident-heading">
          <div className="panel-heading"><h2 id="incident-heading">Incident report</h2><span className="mono">{pulse.pending.length} pending</span></div>
          <form className="form" onSubmit={event => void submit(event)}>
            {reviewing ? <div className="review"><h3 ref={reviewHeading} tabIndex={-1}>{title}</h3><p className="muted">{selected?.name}</p>{description.trim() && <p>{description}</p>}</div> : <>
              <label>Incident title<input required maxLength={160} value={title} onChange={event => setTitle(event.target.value)} /></label>
              <label>Observations<textarea rows={4} maxLength={4096} value={description} onChange={event => setDescription(event.target.value)} /></label>
            </>}
            <div className="button-row">
              {reviewing && <button type="button" onClick={() => setReviewing(false)}>Edit report</button>}
              <button className="primary" disabled={saving || !selected} type="submit">{saving ? 'Saving…' : reviewing ? 'Save incident' : 'Review incident'}</button>
            </div>
            <div className="form-status">
              {notice && <p role="status">{notice}</p>}
              {formError && <p role="alert" className="error">{formError}</p>}
            </div>
          </form>
          {pulse.incidents.length > 0 && <div className="activity"><h3>Synced reports</h3><ul>
            {pulse.incidents.slice(-4).reverse().map(report => <li key={report.entityId}>{report.title}</li>)}
          </ul></div>}
          {pulse.pending.length > 0 && <div className="activity">
            <h3>Outbox</h3>
            <ul>
              {pulse.pending.slice(0, 8).map(item => <li key={item.operationKey}>
                {item.status === 'conflict' ? <div className="conflict">
                  <strong>{item.payload.title ?? item.entityId}</strong><p>Server version {item.currentVersion ?? 'unknown'}. Keep your edit or discard it.</p>
                  <div className="button-row">
                    {item.currentVersion !== undefined && <button type="button" onClick={() => void resolve(item.operationKey, item.currentVersion ?? null)}>Keep my edit</button>}
                    <button type="button" onClick={() => void resolve(item.operationKey, null)}>Discard</button>
                  </div>
                </div> : <>{item.payload.title ?? item.entityId} <span className="muted">· {item.status}</span></>}
              </li>)}
            </ul>
          </div>}
        </section>
      </div>

      <BenchmarkArena profile={profile} setProfile={setProfile} run={() => void demo()} apply={() => void apply()} applying={applying}
        elapsed={elapsed} report={report} error={benchmarkError} serial={serial} />
      <details className="log" id="adaptations" open>
        <summary>Adaptation log</summary>
        {pulse.events.length ? <ul>{pulse.events.slice().reverse().map(event => (
          <li key={event.atMs}><span className={'mono state-' + event.to}>{event.to.replaceAll('_', ' ')}</span> <span className="muted">· {event.reason.toLowerCase().replaceAll('_', ' ')}
            {event.evidence.observation.rttMs !== undefined ? ' · ' + Math.round(event.evidence.observation.rttMs) + ' ms RTT' : ''}
            {event.evidence.rtt ? ' · slope ' + event.evidence.rtt.slope.toFixed(1) + ' ms/s' : ''}</span></li>
        ))}</ul> : <p className="empty">No network adaptations recorded yet.</p>}
      </details>
      <footer className="footer"><span>Synthetic inspection records</span><span>Inspection photo by Novoklimov (CC0)</span></footer>
    </main>
  </>
}
