import {expect, it} from 'vitest'
import {MemoryLedger} from '../src/ledger/memory.js'
import type {Intent} from '../src/ledger/protocol.js'

const item: Intent = {
  operationKey: '019406d3-35be-7000-8000-000000000000',
  entityId: 'inspection', clientSeq: 1, baseVersion: 0, op: 'create',
  payload: {assetId: 'asset-001', title: 'Inspect insulation'},
}

it('rejects an entire conflicting atomic batch and expires only old cursors', async () => {
  const ledger = new MemoryLedger(id => id === 'asset-001')
  const scope = 'audit'
  await expect(ledger.commit(scope, [item, {...item, operationKey: item.operationKey.slice(0, -1) + '1'}]))
    .rejects.toMatchObject({statusCode: 400})
  await expect(ledger.list(scope)).resolves.toEqual([])
  await ledger.commit(scope, [item])
  for (let version = 1; version <= 256; version++) {
    const operationKey = '019406d3-35be-7000-8000-' + version.toString(16).padStart(12, '0')
    await ledger.commit(scope, [{...item, operationKey, op: 'update', clientSeq: version + 1, baseVersion: version}])
  }
  await expect(ledger.read(scope, 0)).rejects.toMatchObject({statusCode: 410})
  await expect(ledger.read(scope, 1)).resolves.toMatchObject({snapshotVersion: 257, changedAssetIds: ['asset-001']})
})
