const buckets = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]

export class Metrics {
  completed = 0
  interrupted = 0
  errors = 0
  encodedInbound = 0
  encodedOutbound = 0
  originalOutbound = 0
  replays = 0
  conflicts = 0
  private totalMs = 0
  private readonly counts = buckets.map(() => 0)
  private readonly recent = new Float64Array(1024)

  finish(ms: number, status: number) {
    this.recent[this.completed % this.recent.length] = ms
    this.completed++
    this.totalMs += ms
    if (status >= 400) this.errors++
    if (status === 409) this.conflicts++
    for (const [i, bound] of buckets.entries()) {
      if (ms <= bound) this.counts[i] = (this.counts[i] ?? 0) + 1
    }
  }

  snapshot() {
    const values = this.recent.slice(0, Math.min(this.recent.length, this.completed)).sort()
    const quantile = (p: number) => values[Math.ceil(p * values.length) - 1] ?? null
    return {
      requests: this.completed, interrupted: this.interrupted, errors: this.errors, conflicts: this.conflicts,
      replays: this.replays, encodedInboundBytes: this.encodedInbound, encodedOutboundBytes: this.encodedOutbound,
      compressionBytesSaved: this.originalOutbound - this.encodedOutbound,
      latencyMs: { samples: values.length, p50: quantile(.5), p95: quantile(.95), p99: quantile(.99) },
      histogramMs: { bounds: buckets, cumulativeCounts: [...this.counts], count: this.completed, sum: this.totalMs },
    }
  }

  prometheus() {
    const histogram = 'webpulse_response_duration_milliseconds'
    return [
      '# TYPE ' + histogram + ' histogram',
      ...buckets.map((bound, i) => histogram + '_bucket{le="' + bound + '"} ' + this.counts[i]),
      histogram + '_bucket{le="+Inf"} ' + this.completed,
      histogram + '_count ' + this.completed, histogram + '_sum ' + this.totalMs,
      'webpulse_encoded_inbound_bytes_total ' + this.encodedInbound,
      'webpulse_encoded_outbound_bytes_total ' + this.encodedOutbound,
      'webpulse_interrupted_total ' + this.interrupted, 'webpulse_replays_total ' + this.replays,
      'webpulse_conflicts_total ' + this.conflicts, '',
    ].join('\n')
  }
}
