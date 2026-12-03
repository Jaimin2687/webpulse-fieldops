import { AssetQuerySchema, AssetSchema, canonicalJson, computeAssets } from '@webpulse/pulse-core'
import { z } from 'zod'

const requestSchema = z.strictObject({
  id: z.number().int().nonnegative(),
  assets: z.array(AssetSchema).max(10_000),
  query: AssetQuerySchema,
  snapshotVersion: z.number().int().nonnegative(),
})
export type ComputeRequest = z.infer<typeof requestSchema>
export type ComputeResponse = { id: number; result: ReturnType<typeof computeAssets>; digest: string }
  | { id: number; error: string }

async function evaluate(input: unknown): Promise<ComputeResponse> {
  const request = requestSchema.safeParse(input)
  const candidate = z.object({ id: z.number().int().nonnegative() }).safeParse(input)
  if (!request.success) return { id: candidate.success ? candidate.data.id : 0, error: 'Invalid query or snapshot' }
  const { id, assets, query, snapshotVersion } = request.data
  try {
    const result = computeAssets(assets, query, snapshotVersion)
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(result)))
    const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
    return { id, result, digest }
  } catch {
    return { id, error: 'Local query failed' }
  }
}

self.addEventListener('message', (event: MessageEvent<unknown>) => {
  void evaluate(event.data).then(result => self.postMessage(result))
})
