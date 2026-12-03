import { promisify } from 'node:util'
import { brotliCompress, gzip, zstdCompress, constants } from 'node:zlib'

const gzipAsync = promisify(gzip)
const brotliAsync = promisify(brotliCompress)
const zstdAsync = promisify(zstdCompress)
const preference = ['zstd', 'br', 'gzip', 'identity'] as const
type Coding = (typeof preference)[number]

/** Absent Accept-Encoding takes the conservative identity path. */
export function chooseCoding(header: string | undefined, eligible: boolean, preferIdentity: boolean): Coding | null {
  if (!header?.trim()) return 'identity'
  const weights = new Map<string, number>()
  for (const item of header.toLowerCase().split(',')) {
    const match = /^\s*([\w*-]+)\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(item)
    if (match?.[1]) weights.set(match[1], Number(match[2] ?? 1))
  }
  const star = weights.get('*')
  const weight = (name: Coding) => weights.get(name) ?? (name === 'identity' ? (star === 0 ? 0 : 1) : (star ?? 0))
  if (preferIdentity && weight('identity') > 0) return 'identity'
  const choices: readonly Coding[] = eligible ? preference : ['identity']
  let winner: Coding | null = null
  let best = 0
  for (const coding of choices) {
    const quality = weight(coding)
    if (quality > best) {
      best = quality
      winner = coding
    }
  }
  return winner
}

export async function encode(bytes: Buffer, coding: Coding) {
  switch (coding) {
    case 'gzip': return gzipAsync(bytes)
    case 'br': return brotliAsync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
    case 'zstd': return zstdAsync(bytes)
    case 'identity': return bytes
  }
}
