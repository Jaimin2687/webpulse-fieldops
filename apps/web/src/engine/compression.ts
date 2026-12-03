export async function encodeBatch(items: readonly unknown[], enabled: boolean) {
  const json = JSON.stringify({ items })
  const plain = new Blob([json], { type: 'application/json' })
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (enabled && typeof CompressionStream === 'function') {
    try {
      const stream = plain.stream().pipeThrough(new CompressionStream('gzip'))
      const compressed = await new Response(stream).blob()
      return { body: compressed, headers: { ...headers, 'Content-Encoding': 'gzip' } }
    } catch {
      // The validated identity payload remains equivalent after a browser encoder failure.
    }
  }
  return { body: plain, headers }
}
