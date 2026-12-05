import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createUsageLedger, decodeWindow } from '../usage-ledger.js'

// ── decode window ────────────────────────────────────────────────────────

test('decodeWindow: a 1 ms window is no measurement at all', () => {
  // The recorded sample that motivated the guard: 63 tokens in 1 ms would
  // publish 63 000 tok/s and carry a whole card with it.
  assert.deepEqual(decodeWindow(1, 63, true), { measurable: false, decodeMs: 0, tps: null })
})

test('decodeWindow: rates above the credible ceiling are dropped', () => {
  // 200 tokens in 250 ms is 800 tok/s — faster than any sustained decode.
  assert.equal(decodeWindow(250, 200, true).measurable, false)
})

test('decodeWindow: a real window yields its rate, a failed call never does', () => {
  assert.deepEqual(decodeWindow(3000, 200, true), { measurable: true, decodeMs: 3000, tps: 67 })
  assert.equal(decodeWindow(3000, 200, false).measurable, false)
  assert.equal(decodeWindow(0, 0, true).measurable, false)
})

// ── accumulation ─────────────────────────────────────────────────────────

function ledgerIn(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  const ledger = createUsageLedger({ file })
  try {
    fn(ledger)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('ledger: tokens, calls and failures land per route, per day, per model', () => {
  ledgerIn((ledger) => {
    ledger.record({
      provider: 'nvidia', model: 'm-a', ok: true,
      input: 100, output: 200, reasoning: 40, cacheRead: 30,
      ttftMs: 900, decodeMs: 4000, decodeTokens: 200,
    })
    ledger.record({
      provider: 'opencode-go', model: 'gpt-5', ok: false,
      input: 10, output: 0, ttftMs: 0, decodeMs: 0, decodeTokens: 0,
    })
    const snap = ledger.snapshot()
    assert.equal(snap.grand.input, 110)
    assert.equal(snap.grand.output, 200)
    assert.equal(snap.grand.reasoning, 40)
    assert.equal(snap.grand.calls, 2)
    assert.equal(snap.grand.failed, 1)

    const nvidia = snap.providers.find((p) => p.id === 'nvidia')
    assert.equal(nvidia.calls, 1)
    assert.equal(nvidia.failed, 0)
    assert.equal(snap.providers.find((p) => p.id === 'opencode-go').failed, 1)

    const day = snap.days[0]
    assert.equal(day.total, 310)
    assert.equal(day.providers.nvidia.input, 100)
    assert.equal(day.providers['opencode-go'].calls, 1)

    const model = snap.models.find((m) => m.id === 'nvidia::m-a')
    assert.equal(model.provider, 'nvidia')
    assert.equal(model.model, 'm-a')
    assert.equal(model.input, 100)
  })
})

test('ledger: speed is a weighted rate over measured windows, not a mean of rates', () => {
  ledgerIn((ledger) => {
    // 200 tokens in 4 s (50/s) and 300 tokens in 6 s (50/s) → 500/10 s = 50.
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 1, output: 200, ttftMs: 100, decodeMs: 4000, decodeTokens: 200 })
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 1, output: 300, ttftMs: 100, decodeMs: 6000, decodeTokens: 300 })
    // A mean of rates would be (50 + 50) / 2 = 50 here too, so the mix below
    // is what separates the two readings: 100/1 s = 100 and 100/19 s ≈ 5.3.
    ledger.record({ provider: 'nvidia', model: 'm-b', ok: true, input: 1, output: 100, ttftMs: 10, decodeMs: 1000, decodeTokens: 100 })
    ledger.record({ provider: 'nvidia', model: 'm-b', ok: true, input: 1, output: 100, ttftMs: 10, decodeMs: 19000, decodeTokens: 100 })

    const model = ledger.snapshot().models.find((m) => m.id === 'nvidia::m-b')
    assert.equal(model.tps, 10) // 200 tokens / 20 s
    assert.notEqual(model.tps, 53) // the mean-of-rates answer
  })
})

test('ledger: an unmeasurable window keeps its tokens but contributes no speed', () => {
  ledgerIn((ledger) => {
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 5, output: 88, ttftMs: 400, decodeMs: 120, decodeTokens: 88 })
    const model = ledger.snapshot().models.find((m) => m.id === 'nvidia::m-a')
    assert.equal(model.output, 88, 'tokens are still counted')
    assert.equal(model.tps, null, 'a 120 ms window is not a measurement')
    assert.equal(model.avgTtft, 400, 'first-token time is independent of the window')
  })
})

test('ledger: the combined rate is weighted across both routes', () => {
  ledgerIn((ledger) => {
    // opcode-go does 100 tokens in 1 s, nvidia does 100 in 19 s: the machine's
    // rate is 200 tokens / 20 s = 10, not the 52.5 a mean of the two would give.
    ledger.record({ provider: 'opencode-go', model: 'a', ok: true, input: 1, output: 100, ttftMs: 10, decodeMs: 1000, decodeTokens: 100 })
    ledger.record({ provider: 'nvidia', model: 'b', ok: true, input: 1, output: 100, ttftMs: 10, decodeMs: 19000, decodeTokens: 100 })
    const grand = ledger.snapshot().grand
    assert.equal(grand.tps, 10)
    assert.equal(grand.calls, 2)
  })
})

test('ledger: a probe-less model has no speed, and none is invented', () => {
  ledgerIn((ledger) => {
    ledger.record({ provider: 'nvidia', model: 'm-dead', ok: false, input: 0, output: 0 })
    const snap = ledger.snapshot()
    assert.equal(snap.models.find((m) => m.id === 'nvidia::m-dead').tps, null)
    assert.equal(ledger.speedOf('nvidia', 'm-dead'), null)
    assert.equal(ledger.speedOf('nvidia', 'never-seen'), null)
  })
})

test('ledger: recording never throws, whatever it is handed', () => {
  ledgerIn((ledger) => {
    // This runs inside a stream's cleanup, where an exception would take the
    // caller's stream with it.
    for (const bad of [null, undefined, 42, 'text', {}, { provider: 'nvidia' }, { model: 'x' }, { provider: 'nvidia', model: 'm', input: 'abc', output: null, ttftMs: 'x' }]) {
      ledger.record(bad)
    }
    assert.doesNotThrow(() => ledger.snapshot())
  })
})

test('ledger: state survives a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    const first = createUsageLedger({ file })
    first.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 7, output: 9, ttftMs: 300, decodeMs: 2000, decodeTokens: 60 })
    first.record({ provider: 'opencode-go', model: 'gpt-5', ok: true, input: 3, output: 4, ttftMs: 500, decodeMs: 3000, decodeTokens: 90 })
    first.flush()
    assert.ok(readFileSync(file, 'utf8').length > 0)

    const second = createUsageLedger({ file })
    const snap = second.snapshot()
    assert.equal(snap.grand.calls, 2)
    assert.equal(snap.grand.input, 10)
    assert.equal(snap.models.find((m) => m.id === 'nvidia::m-a').output, 9)
    assert.equal(second.speedOf('nvidia', 'm-a').tps, 30) // 60 tokens / 2 s
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: the hour view returns 24 bars for the latest day that has buckets', () => {
  ledgerIn((ledger) => {
    const now = new Date()
    const thisHour = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours())
    ledger.record({
      provider: 'nvidia', model: 'm-a', ok: true, input: 40, output: 60,
      at: thisHour.getTime(), ttftMs: 300, decodeMs: 2000, decodeTokens: 60,
    })
    const lastHour = new Date(thisHour.getTime() - 3600_000)
    if (lastHour.getDate() === thisHour.getDate()) {
      ledger.record({
        provider: 'opencode-go', model: 'gpt-5', ok: true, input: 10, output: 20,
        at: lastHour.getTime(), ttftMs: 200, decodeMs: 1500, decodeTokens: 20,
      })
    }

    const snap = ledger.snapshot()
    assert.equal(snap.hours.length, 24, 'always 24 bars, zeroes included')
    const hour = snap.hours.find((h) => h.hour === now.getHours())
    assert.equal(hour.total, 100)
    assert.equal(hour.providers.nvidia.output, 60)
    assert.equal(hour.providers.nvidia.calls, 1)
    // A quiet hour must still be a bar to draw, not a gap in the axis.
    assert.equal(snap.hours[(now.getHours() + 1) % 24].total, 0)
  })
})

test('ledger: hourly buckets do not outlive the day the chart draws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    const ledger = createUsageLedger({ file })
    const base = new Date()
    for (let back = 0; back < 5; back += 1) {
      const at = new Date(base.getFullYear(), base.getMonth(), base.getDate() - back, 9)
      ledger.record({ provider: 'nvidia', model: 'm', ok: true, input: 5, output: 5, at: at.getTime() })
    }
    ledger.flush()
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const days = [...new Set(Object.keys(raw.hours).map((key) => key.slice(0, 10)))]
    assert.ok(days.length <= 2, `at most two days of hours, kept ${days.length}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: a missing file starts empty instead of failing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  try {
    const ledger = createUsageLedger({ file: join(dir, 'nope', 'deep', 'usage.json') })
    const snap = ledger.snapshot()
    assert.equal(snap.hasData, false)
    assert.deepEqual(snap.providers, [])
    assert.deepEqual(snap.days, [])
    assert.equal(snap.last, null)
    assert.equal(snap.writable, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── the llm/stream wrapper, through the real host half ───────────────────

/**
 * A Cordis context with just enough surface for `apply()` to run: no editor
 * writes, no credentials, no timers that fire.
 */
function fakeCtx(services) {
  const listeners = {}
  return {
    listeners,
    ctx: {
      configEditor: {
        entries: () => [],
        configuration: () => [],
        edit: async () => {},
      },
      credentials: { resolve: async () => undefined },
      effect: () => () => {},
      get: (key) => services[key],
      on: (name, handler) => {
        ;(listeners[name] = listeners[name] || []).push(handler)
        return () => {}
      },
      provide: (key, value) => { services[key] = value },
      timer: { interval: () => () => {} },
    },
  }
}

/** One streaming call's chunks, in the order a provider would emit them. */
function callStream({ usage = null, fail = false, texts = ['hi'] } = {}) {
  return (async function* source() {
    for (const text of texts) yield { type: 'text-delta', index: 0, text }
    if (usage) yield { type: 'usage', usage }
    if (fail) throw new Error('upstream exploded')
    else yield { type: 'finish', reason: 'stop' }
  })()
}

test('stream wrapper: a watched route is recorded; another provider is not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-stream-'))
  const prev = {
    state: process.env.OPENCODEGO_BUDDY_STATE,
    usage: process.env.OPENCODEGO_BUDDY_USAGE_FILE,
    nv: process.env.NVIDIA_BUDDY_STATE,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')

  try {
    const { apply } = await import('../index.js')
    const services = {}
    const { ctx, listeners } = fakeCtx(services)
    apply(ctx)

    assert.ok(listeners['llm/stream'], 'the ledger listener must be registered')
    const stream = listeners['llm/stream'][listeners['llm/stream'].length - 1]

    // Watched: both routes this plugin owns.
    for (const [provider, model] of [['nvidia', 'm-a'], ['opencode-go', 'gpt-5']]) {
      const out = stream({ provider, model }, () => callStream({
        usage: { inputTokens: 11, outputTokens: 22, reasoningTokens: 3, cacheReadTokens: 1 },
      }))
      for await (const chunk of out) { /* drain: the consumer drives the clock */ }
    }

    // Unwatched: a provider this plugin does not own must pass straight through.
    const passthrough = stream({ provider: 'someone-else', model: 'x' }, () => callStream())
    for await (const chunk of passthrough) { /* drain */ }

    const ledger = services.ogRefreshPanel.ledger()
    assert.equal(ledger.grand.calls, 2, 'exactly the two watched calls')
    assert.equal(ledger.grand.input, 22)
    assert.equal(ledger.grand.output, 44)
    assert.equal(ledger.grand.reasoning, 6)
    assert.equal(ledger.grand.failed, 0)
    assert.deepEqual(ledger.providers.map((p) => p.id).sort(), ['nvidia', 'opencode-go'])
    assert.equal(ledger.last.model, 'gpt-5')
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stream wrapper: a failed call is recorded as failed and still throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-stream-'))
  const prev = {
    state: process.env.OPENCODEGO_BUDDY_STATE,
    usage: process.env.OPENCODEGO_BUDDY_USAGE_FILE,
    nv: process.env.NVIDIA_BUDDY_STATE,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')

  try {
    const { apply } = await import('../index.js')
    const services = {}
    const { ctx, listeners } = fakeCtx(services)
    apply(ctx)
    const stream = listeners['llm/stream'][listeners['llm/stream'].length - 1]

    const out = stream({ provider: 'nvidia', model: 'm-bad' }, () => callStream({ fail: true }))
    await assert.rejects(async () => {
      for await (const chunk of out) { /* drain */ }
    }, /upstream exploded/)

    const ledger = services.ogRefreshPanel.ledger()
    assert.equal(ledger.grand.calls, 1)
    assert.equal(ledger.grand.failed, 1)
    assert.equal(ledger.last.ok, false)
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stream wrapper: a non-iterable result passes through untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-stream-'))
  const prev = {
    state: process.env.OPENCODEGO_BUDDY_STATE,
    usage: process.env.OPENCODEGO_BUDDY_USAGE_FILE,
    nv: process.env.NVIDIA_BUDDY_STATE,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')

  try {
    const { apply } = await import('../index.js')
    const services = {}
    const { ctx, listeners } = fakeCtx(services)
    apply(ctx)
    const stream = listeners['llm/stream'][listeners['llm/stream'].length - 1]

    const sentinel = { not: 'an iterable' }
    assert.equal(stream({ provider: 'nvidia', model: 'm-a' }, () => sentinel), sentinel)
    assert.equal(services.ogRefreshPanel.ledger().hasData, false)
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})