export function observeGoodput(runId: string, report: (bps: number) => void): () => void {
  if (typeof PerformanceObserver === 'undefined' ||
    !PerformanceObserver.supportedEntryTypes?.includes('resource')) return () => {}
  const observer = new PerformanceObserver(entries => {
    for (const entry of entries.getEntries()) {
      const timing = entry as PerformanceResourceTiming
      const url = new URL(timing.name, location.origin)
      if (url.origin !== location.origin || !url.pathname.startsWith('/api/') ||
        url.pathname.endsWith('/probe') || timing.transferSize <= 300 ||
        !timing.serverTiming?.some(metric => metric.name === 'run' && metric.description === runId)) continue
      const duration = timing.responseEnd - timing.responseStart
      if (timing.encodedBodySize < 16_384 || duration < 20 || timing.responseStatus === 304) continue
      report(timing.encodedBodySize * 8000 / duration)
    }
  })
  observer.observe({ type: 'resource', buffered: false })
  return () => observer.disconnect()
}
