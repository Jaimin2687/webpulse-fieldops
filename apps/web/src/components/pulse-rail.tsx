import type {Forecast, NetworkState} from '@webpulse/pulse-core'

const names: Record<NetworkState, string> = {
  OPTIMAL: 'Optimal',
  PRE_DEGRADATION: 'Degradation likely',
  CONSTRAINED: 'Constrained',
  OFFLINE_AUTONOMOUS: 'Offline',
  RECOVERY_SYNC: 'Recovery sync',
}

function Sparkline({samples}: {samples: readonly number[]}) {
  if (samples.length < 2) return null
  const max = Math.max(1, ...samples)
  const points = samples.map((value, index) => [100 * index / (samples.length - 1), 15 - (13 * value / max)].join(',')).join(' ')
  return <svg className="spark" viewBox="0 0 100 16" preserveAspectRatio="none" aria-hidden="true"><polyline points={points} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" /></svg>
}

export function PulseRail({forecast, state, controlled, samples, goodput}: {
  forecast: Forecast | null
  state: NetworkState
  controlled: boolean
  samples: readonly number[]
  goodput: readonly number[]
}) {
  const rtt = forecast?.observation.rttMs
  const rate = forecast?.observation.bps
  return <div className="pulse" aria-label="Pulse status rail">
    <div><span className="pulse-label">Connection</span><span data-testid="pulse-state" className={'pulse-value heartbeat state-' + state} role="status"><i className="heartbeat-dot" aria-hidden="true" />{forecast ? names[state] : 'Measuring'}</span></div>
    <div><span className="pulse-label">Probe RTT</span><span className="pulse-value mono">{rtt === undefined ? '—' : Math.round(rtt) + ' ms'}</span>
      <Sparkline samples={samples} />
    </div>
    <div><span className="pulse-label">Goodput</span><span className="pulse-value mono">{rate === undefined ? '—' : (rate / 1e6).toFixed(2) + ' Mbps'}</span><Sparkline samples={goodput} /></div>
    <div><span className="pulse-label">Threshold estimate</span><span className="pulse-value mono">{forecast?.predictedDegradationSeconds != null ? forecast.predictedDegradationSeconds.toFixed(1) + ' s' : '—'}</span></div>
    <div><span className="pulse-label">Offline cache</span><span data-testid="sw-status" className="pulse-value">{controlled ? 'Active' : 'Preparing'}</span></div>
  </div>
}
