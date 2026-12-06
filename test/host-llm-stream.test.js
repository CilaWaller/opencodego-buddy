/**
 * The `llm/stream` accounting hook (fix 4): every streaming call through a
 * watched route is counted, whatever shape the usage frame arrives in, and a
 * failure inside the hook can never take the caller's stream down.
 *
 * The usage-ledger.test.js file owns the ledger's own arithmetic; this file
 * owns the wrapper around it in index.js.
 *
 * Deltas, not absolutes: `USAGE_FILE` is read once at module import, so every
 * `apply()` in this file shares one ledger path. Each test therefore compares
 * the snapshot before its call against the snapshot after it — which is also
 * exactly what the hook promises ("this call was recorded once").
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HYBRID_INNER } from '../hybrid.js'

function fakeCtx(services) {
  const listeners = {}
  const cleanup = []
  return {
    listeners,
    cleanup,
    ctx: {
      configEditor: { configuration: () => [], edit: async () => {} },
      credentials: { resolve: async () => undefined },
      effect: (fn) => { cleanup.push(fn()) },
      get: () => undefined,
      on: (name, handler) => { (listeners[name] = listeners[name] || []).push(handler) },
      provide: (key, value) => { services[key] = value },
      timer: { interval: () => () => {} },
    },
  }
}

/** Boot the host half in a scratch dir and hand back its stream listener. */
async function bootStream(services) {
  const dir = mkdtempSync(join(tmpdir(), 'og-hook-'))
  const prev = {
    state: process.env.OPENCODEGO_BUDDY_STATE,
    usage: process.env.OPENCODEGO_BUDDY_USAGE_FILE,
    nv: process.env.NVIDIA_BUDDY_STATE,
    dsh: process.env.DSH_INSTALL_DIR,
  }
  // Only the first import in this process re-reads these; every later boot
  // shares the same files, which the delta assertions tolerate.
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  delete process.env.DSH_INSTALL_DIR
  const { apply } = await import('../index.js')
  const { ctx, listeners, cleanup } = fakeCtx(services)
  apply(ctx)
  const restore = () => {
    for (const off of cleanup) off()
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return {
    stream: listeners['llm/stream'][listeners['llm/stream'].length - 1],
    service: services.ogRefreshPanel,
    restore,
  }
}

const CHUNKS = [
  { type: 'text-delta', index: 0, text: 'hi' },
  { type: 'text-delta', index: 1, text: ' there' },
  { type: 'finish', reason: 'stop' },
]

async function drain(iterable) {
  const seen = []
  for await (const chunk of iterable) seen.push(chunk)
  return seen
}

const delta = (before, after, key) => after.grand[key] - before.grand[key]

// ── the hybrid route is counted once, not twice ───────────────────────────

test('hook: a hybrid combo counts once, and its delegated call is not counted again', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()

    // The combo call itself: provider is `hybrid`, model is the profile name.
    const combo = stream({ provider: 'hybrid', model: 'mine' }, () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 9 } }
    })())
    await drain(combo)
    const afterCombo = service.ledger()
    assert.equal(afterCombo.grand.calls - before.grand.calls, 1, 'the combo call is counted')
    assert.equal(afterCombo.grand.input - before.grand.input, 5)
    assert.ok(afterCombo.providers.some((p) => p.id === 'hybrid'), 'the row is keyed by the hybrid route')
    assert.ok(afterCombo.models.some((m) => m.provider === 'hybrid' && m.model === 'mine'),
      'and by the profile name, so the usage page can name the combo')

    // The call the adapter delegates to its planner route carries the marker:
    // the same tokens must not land under two rows, or the totals read double.
    const delegated = stream({
      provider: 'nvidia', model: 'plan-v1', [HYBRID_INNER]: true,
    }, () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 9 } }
    })())
    await drain(delegated)
    const afterDelegated = service.ledger()
    assert.equal(afterDelegated.grand.calls - afterCombo.grand.calls, 0, 'the delegated call is not counted again')
    assert.equal(afterDelegated.grand.input - afterCombo.grand.input, 0, 'nor are its tokens')
    assert.ok(!afterDelegated.models.some((m) => m.provider === 'nvidia' && m.model === 'plan-v1'),
      'the planner route keeps only its own direct traffic')

    // An unmarked call on a real route still counts: the marker is precise,
    // not a blanket "planner routes are free".
    const direct = stream({ provider: 'nvidia', model: 'plan-v1' }, () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } }
    })())
    await drain(direct)
    const afterDirect = service.ledger()
    assert.equal(afterDirect.grand.calls - afterDelegated.grand.calls, 1, 'a direct call on that route still counts')
  } finally {
    restore()
  }
})

// ── the usage frame is recognized in every shape it arrives in (fix 4c) ────

test('hook: the classic usage-only frame is counted', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()
    const out = stream({ provider: 'opencode-go', model: 'gpt-5' }, () => (async function* () {
      yield* CHUNKS
      yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 22 } }
    })())
    assert.equal((await drain(out)).length, 4)
    const after = service.ledger()
    assert.equal(delta(before, after, 'calls'), 1)
    assert.equal(after.grand.input - before.grand.input, 11)
    assert.equal(after.grand.output - before.grand.output, 22)
  } finally {
    restore()
  }
})

test('hook: a usage object on any chunk type is counted', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()
    // No `type: 'usage'` frame at all: the numbers ride along on a delta
    // chunk. The old `type === 'usage'`-only check recorded zero tokens.
    const out = stream({ provider: 'nvidia', model: 'm-a' }, () => (async function* () {
      yield { type: 'text-delta', index: 0, text: 'x' }
      yield { type: 'response.usage', usage: { inputTokens: 5, outputTokens: 7 }, index: 1 }
      yield { type: 'finish', reason: 'stop' }
    })())
    await drain(out)
    const after = service.ledger()
    assert.equal(after.grand.input - before.grand.input, 5)
    assert.equal(after.grand.output - before.grand.output, 7)
    assert.equal(after.grand.calls - before.grand.calls, 1)
  } finally {
    restore()
  }
})

test('hook: a renamed usage type still counts via its usage object', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()
    const out = stream({ provider: 'nvidia', model: 'm-b' }, () => (async function* () {
      yield { type: 'x', text: 'y' }
      yield { type: 'usage_delta', usage: { inputTokens: 1, outputTokens: 2, reasoningTokens: 3 } }
    })())
    await drain(out)
    const after = service.ledger()
    assert.equal(after.grand.reasoning - before.grand.reasoning, 3)
    assert.equal(after.grand.output - before.grand.output, 2)
  } finally {
    restore()
  }
})

test('hook: an empty usage frame does not erase an earlier one', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()
    const out = stream({ provider: 'opencode-go', model: 'gpt-6' }, () => (async function* () {
      yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 9 } }
      yield { type: 'usage' } // the spellings a later release could emit
      yield { type: 'usage', usage: null }
    })())
    await drain(out)
    const after = service.ledger()
    assert.equal(after.grand.input - before.grand.input, 4)
    assert.equal(after.grand.output - before.grand.output, 9)
  } finally {
    restore()
  }
})

// ── a sync iterable is still traffic through a watched route (fix 4b) ─────

test('hook: a sync-iterable response is recorded, not passed through uncounted', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()
    const out = stream({ provider: 'nvidia', model: 'm-c' }, () => [
      { type: 'text-delta', index: 0, text: 'a' },
      { type: 'usage', usage: { inputTokens: 8, outputTokens: 12 } },
    ])
    const seen = [...out]
    assert.equal(seen.length, 2, 'the chunks pass through in order')
    assert.equal(seen[0].text, 'a')
    const after = service.ledger()
    assert.equal(after.grand.calls - before.grand.calls, 1)
    assert.equal(after.grand.input - before.grand.input, 8)
    assert.equal(after.grand.output - before.grand.output, 12)
  } finally {
    restore()
  }
})

test('hook: a consumer that stops a sync stream early is still recorded', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()
    const out = stream({ provider: 'nvidia', model: 'm-d' }, () => (function* source() {
      yield { type: 'text-delta', index: 0, text: 'a' }
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } }
    })())
    const iterator = out[Symbol.iterator]()
    iterator.next() // one chunk, then the consumer walks away
    iterator.return()
    const after = service.ledger()
    assert.equal(after.grand.calls - before.grand.calls, 1, 'tokens were spent even though the turn ended')
    assert.equal(after.grand.output - before.grand.output, 0, 'no usage frame was reached')
  } finally {
    restore()
  }
})

// ── an unrecordable shape is visible, not silent (fix 4b) ────────────────

test('hook: an unrecordable response passes through and says so once', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()
    const sentinel = { not: 'an iterable' }
    assert.equal(stream({ provider: 'nvidia', model: 'm-e' }, () => sentinel), sentinel)
    // A string body has an iterator but its characters are not chunks.
    assert.equal(stream({ provider: 'nvidia', model: 'm-f' }, () => 'plain text'), 'plain text')
    const after = service.ledger()
    assert.equal(after.grand.calls, before.grand.calls, 'nothing was recorded')
    const notices = service.status().logs.filter((entry) => entry.level === 'warn' && entry.message.includes('无法记账'))
    // Once per plugin instance: a provider that always answers in this shape
    // must not bury the panel under repeated warnings.
    assert.equal(notices.length, 1, 'the shape is named once, not once per call')
    assert.match(notices[0].message, /nvidia/)
  } finally {
    restore()
  }
})

// ── the hook is never the reason a stream fails (fix 4a) ─────────────────

test('hook: the record call sits inside its own try/catch', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  // The ledger is best-effort by contract; this call site runs while a live
  // stream is torn down, so it must be doubly defensive.
  assert.match(source, /function recordUsage\(\) \{\s*try \{/)
  const body = source.slice(source.indexOf('function recordUsage'))
  const tryBlock = body.slice(0, body.indexOf('} catch'))
  assert.match(tryBlock, /usageLedger\.record\(\{/, 'record is inside the try')
  const catchBlock = body.slice(body.indexOf('} catch'), body.indexOf('} catch') + 200)
  assert.doesNotMatch(catchBlock, /throw/, 'the catch must swallow, not rethrow')
})

test('hook: a watched-route stream survives garbage usage frames', async () => {
  const services = {}
  const { stream, service, restore } = await bootStream(services)
  try {
    const before = service.ledger()
    const out = stream({ provider: 'opencode-go', model: 'gpt-7' }, () => (async function* () {
      yield { type: 'usage', usage: 'not-an-object' }
      yield { type: 'usage', usage: { inputTokens: 'x', outputTokens: null } }
      yield { usage: 42 }
      yield { type: 'usage_delta', usage: {} }
    })())
    const seen = await drain(out)
    assert.equal(seen.length, 4, 'nothing is dropped on the floor')
    assert.equal(service.ledger().grand.calls - before.grand.calls, 1)
  } finally {
    restore()
  }
})