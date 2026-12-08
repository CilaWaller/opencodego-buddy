import test from 'node:test'
import assert from 'node:assert/strict'

import { sanitizeAdvertised, sanitizeOgLastRun, sanitizeOgModelStates } from '../index.js'

test('sanitizeOgModelStates keeps valid model states', () => {
  const out = sanitizeOgModelStates({
    a: { kind: 'ok', status: 200, note: 'hi', ms: 12, at: 100 },
    b: { kind: 'dead', status: 403, note: 'blocked', ms: 0, at: 200 },
    bad: null,
    c: { kind: 'weird', status: 'x', note: 1, ms: -1, at: 0 },
  })
  assert.deepEqual(out.a, { kind: 'ok', status: 200, note: 'hi', ms: 12, at: 100 })
  assert.deepEqual(out.b, { kind: 'dead', status: 403, note: 'blocked', ms: 0, at: 200 })
  assert.equal(out.bad, undefined)
  assert.equal(out.c.kind, 'slow')
  assert.equal(out.c.status, 0)
  assert.equal(out.c.note, '')
  assert.equal(out.c.ms, 0)
})

test('sanitizeOgLastRun normalizes last run', () => {
  assert.equal(sanitizeOgLastRun(null), null)
  assert.equal(sanitizeOgLastRun({}), null)
  const out = sanitizeOgLastRun({ at: '2026-01-01T00:00:00.000Z', elapsedMs: 1234, ok: false, error: 'boom', total: 10, usable: 3, probed: 10 })
  assert.deepEqual(out, { at: '2026-01-01T00:00:00.000Z', elapsedMs: 1234, ok: false, error: 'boom', total: 10, usable: 3, probed: 10 })
})

test('sanitizeAdvertised dedupes and keeps names', () => {
  const out = sanitizeAdvertised([
    { id: 'm1', name: 'Model 1' },
    { id: 'm1', name: 'dup' },
    'm2',
    { id: '' },
  ])
  assert.deepEqual(out, [
    { id: 'm1', name: 'Model 1' },
    { id: 'm2', name: 'm2' },
  ])
})
