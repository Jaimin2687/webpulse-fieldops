import { checkCursor, LedgerError, limits, plan } from './protocol.js'
import type { Completed, Incident, Intent, Ledger } from './protocol.js'

function freshScope() {
  return {
    version: 0, incidents: new Map<string, Incident>(),
    completed: new Map<string, Completed & { expiresAt: number }>(),
    counts: new Map<string, number>(), history: [] as string[],
  }
}

export class MemoryLedger implements Ledger {
  private readonly scopes = new Map<string, ReturnType<typeof freshScope>>()
  constructor(private readonly assetExists: (id: string) => boolean, private readonly now = () => performance.now()) {}

  async commit(scope: string, items: Intent[]) {
    const state = this.scopes.get(scope) ?? freshScope()
    if (!this.scopes.has(scope) && this.scopes.size >= limits.scopes) throw new LedgerError(503, 'LEDGER_CAPACITY')
    const now = this.now()
    // Entries are inserted in expiry order and stay in position through replay.
    for (const [key, entry] of state.completed) {
      if (entry.expiresAt > now) break
      state.completed.delete(key)
    }
    const { changes, result } = plan({
      ...state, incidentCount: state.incidents.size, receiptCount: state.completed.size,
    }, items, this.assetExists)
    for (const { record, completed, newIncident } of changes) {
      state.incidents.set(record.entityId, record)
      state.completed.set(completed.receipt.operationKey, { ...completed, expiresAt: now + limits.receiptTtlMs })
      state.history.push(record.assetId)
      if (newIncident) state.counts.set(record.assetId, (state.counts.get(record.assetId) ?? 0) + 1)
    }
    state.history.splice(0, Math.max(0, state.history.length - limits.history))
    state.version = result.snapshotVersion
    this.scopes.set(scope, state)
    return result
  }

  async read(scope: string, sinceVersion?: number) {
    const state = this.scopes.get(scope) ?? freshScope()
    checkCursor(state.version, sinceVersion)
    const changes = sinceVersion === undefined ? [] : state.history.slice(state.history.length - (state.version - sinceVersion))
    return { snapshotVersion: state.version, changedAssetIds: [...new Set(changes)], incidentCounts: Object.fromEntries(state.counts) }
  }

  async list(scope: string) { return [...(this.scopes.get(scope)?.incidents.values() ?? [])] }
  async close() { this.scopes.clear() }
}
