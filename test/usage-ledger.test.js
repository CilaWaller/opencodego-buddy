import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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

/** The module's own day key, so a test can name the buckets it writes to disk. */
function keyOfDay(at) {
  const d = new Date(at)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

function ledgerIn(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  const ledger = createUsageLedger({ file })
  try {
    fn(ledger)
  } finally {
    // Dispose first: a pending coalescing write would otherwise recreate the
    // directory after it was removed, leaving litter in the temp folder.
    ledger.dispose()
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
    // Junk that is handled is not a failure: the counter is for what the
    // ledger could not fold, not for what it refused.
    assert.equal(ledger.snapshot().recordFailures, 0)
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

// ── what comes back from disk ────────────────────────────────────────────

test('ledger: a file from another version starts empty instead of being half-trusted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    writeFileSync(file, `${JSON.stringify({
      v: 2,
      days: { [keyOfDay(Date.now())]: { total: 999, providers: { nvidia: { calls: 3, input: 10, output: 20 } }, models: {} } },
      hours: {},
      models: { 'nvidia::m-a': { calls: 3, input: 10, output: 20 } },
      samples: [{ at: Date.now(), provider: 'nvidia', model: 'm-a', ok: true, input: 10, output: 20, ttftMs: 1, tps: 2 }],
    })}\n`, 'utf8')

    const snap = createUsageLedger({ file }).snapshot()
    assert.equal(snap.hasData, false, 'a version this module did not write is discarded whole')
    assert.deepEqual(snap.providers, [])
    assert.deepEqual(snap.days, [])
    assert.equal(snap.last, null)

    // The same content at this module's version reads normally — the gate is
    // about the version number, not about the data being real.
    const fixed = JSON.parse(readFileSync(file, 'utf8'))
    fixed.v = 1
    writeFileSync(file, JSON.stringify(fixed), 'utf8')
    assert.equal(createUsageLedger({ file }).snapshot().grand.calls, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: an oversized file is ignored before it is parsed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    // The padding is what makes it oversized; the day bucket is what makes the
    // gate observable — a file of pure padding would parse into an empty
    // ledger either way and prove nothing.
    writeFileSync(file, JSON.stringify({
      v: 1, hours: {}, models: {}, samples: [],
      days: { [keyOfDay(Date.now())]: { total: 4, providers: { nvidia: { calls: 1, input: 1, output: 3 } }, models: {} } },
      pad: 'x'.repeat(2_100_000),
    }), 'utf8')
    const snap = createUsageLedger({ file }).snapshot()
    assert.equal(snap.hasData, false, 'a 2 MB file is not a ledger that grew')
    assert.deepEqual(snap.days, [])
    assert.deepEqual(snap.providers, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: a day bucket missing its sub-objects still accumulates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    // What a hand edit or an older writer leaves behind: a day with a total
    // and no providers/models. record() used to throw a TypeError on it, the
    // catch swallowed it, and the whole day's usage vanished without a signal.
    writeFileSync(file, JSON.stringify({
      v: 1, hours: {}, models: {}, samples: [],
      days: { [keyOfDay(Date.now())]: { total: 5 } },
    }), 'utf8')

    const ledger = createUsageLedger({ file })
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 100, output: 50 })
    const snap = ledger.snapshot()
    assert.equal(snap.recordFailures, 0, 'the record folded instead of throwing')
    assert.equal(snap.grand.calls, 1, 'the new call lands')
    const day = snap.days.find((d) => d.day === keyOfDay(Date.now()))
    assert.equal(day.total, 155, 'the pre-existing total is kept and added to')
    assert.equal(day.providers.nvidia.input, 100)
    assert.equal(day.providers.nvidia.calls, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: a hand-edited file cannot inject negative or shape-junk rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    writeFileSync(file, JSON.stringify({
      v: 1,
      days: {
        'not-a-day': { total: 9, providers: {}, models: {} },
        [keyOfDay(Date.now())]: { total: 7, providers: { nvidia: { input: true, output: -20, calls: '3' } }, models: {} },
      },
      hours: { nonsense: { total: 4, providers: {} } },
      models: { 'nvidia::m-a': { input: true, output: -20, calls: '3' } },
      samples: [
        null, 42, 'text',
        { at: 'yesterday', provider: 'nvidia', model: 'm-a', ok: true, input: 1, output: 1, ttftMs: null, tps: null },
        { at: Date.now(), input: 1, output: 1 },
        { at: Date.now(), provider: 'nvidia', model: 'm-a', ok: true, input: 3, output: 4, ttftMs: null, tps: null },
      ],
    }), 'utf8')

    const snap = createUsageLedger({ file }).snapshot()
    assert.deepEqual(snap.days.map((d) => d.day), [keyOfDay(Date.now())],
      'a key that is not dayKey() output never survives the load')
    assert.equal(snap.days[0].total, 7)
    const nv = snap.days[0].providers.nvidia
    assert.equal(nv.input, 0, 'a boolean is not a count')
    assert.equal(nv.output, 0, 'a negative count is clamped')
    assert.equal(nv.calls, 0, 'a numeric string is not a count')
    const model = snap.models.find((m) => m.id === 'nvidia::m-a')
    assert.equal(model.input, 0)
    assert.equal(model.output, 0)
    assert.equal(model.calls, 0)
    assert.equal(snap.last.provider, 'nvidia', 'junk samples are dropped; the real one stays')
    assert.equal(snap.last.output, 4)
    assert.ok(snap.hours.every((h) => h.total === 0), 'hour buckets that are not hourKey() output do not survive either')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: days retire at load, not only on the next record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    const today = new Date()
    const staleDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 200)
    const staleHour = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 5, 9)
    writeFileSync(file, JSON.stringify({
      v: 1, models: {}, samples: [],
      days: {
        [keyOfDay(staleDay)]: { total: 4, providers: { nvidia: { calls: 1, input: 1, output: 3 } }, models: {} },
        [keyOfDay(Date.now())]: { total: 9, providers: {}, models: {} },
      },
      hours: {
        [`${keyOfDay(staleHour)}T09`]: { total: 4, providers: { nvidia: { calls: 1, input: 1, output: 3 } } },
      },
    }), 'utf8')

    const snap = createUsageLedger({ file }).snapshot()
    assert.deepEqual(snap.days.map((d) => d.day), [keyOfDay(Date.now())],
      'a 200-day-old day is gone before anything is recorded')
    // The only hour bucket left in the file is five days old. Had it survived,
    // the chart would fall back to drawing it, because it is the latest day
    // that has buckets.
    assert.ok(snap.hours.every((h) => h.total === 0), 'so are hour buckets from a day the chart cannot draw')
    assert.ok(snap.hours.every((h) => h.day === keyOfDay(Date.now())), 'the chart draws today, not the stale day')
    assert.equal(snap.days[0].total, 9, 'the current day is untouched')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: a fixed-name temp file left by an older run is swept at load', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    // Every instance used to write to `${file}.tmp`; two windows then raced
    // to rename it and the loser's partial write won. The name is retired.
    writeFileSync(`${file}.tmp`, '{"v":1,"days":{}}', 'utf8')
    createUsageLedger({ file })
    assert.equal(existsSync(`${file}.tmp`), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── the two failure modes that must stay observable ───────────────────────

test('ledger: one write failure recovers; only a run of them trips the breaker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  let ledger
  try {
    // A directory where the ledger file belongs: every attempt's rename hits
    // it, which is exactly the EACCES/ENOSPC shape without needing permissions.
    mkdirSync(file)
    ledger = createUsageLedger({ file })
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 1, output: 2 })

    ledger.flush()
    assert.equal(ledger.snapshot().writeFailures, 1)
    assert.equal(ledger.snapshot().writable, true, 'a single failure is not a circuit breaker')
    ledger.flush()
    assert.equal(ledger.snapshot().writeFailures, 2)
    assert.equal(ledger.snapshot().writable, true)
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [],
      'a failed rename leaves no orphaned temp file')

    // The disk comes back: the run resets and the pending data is written.
    rmSync(file, { recursive: true, force: true })
    ledger.flush()
    assert.equal(ledger.snapshot().writeFailures, 0, 'success resets the run')
    assert.equal(ledger.snapshot().writable, true)
    assert.ok(readFileSync(file, 'utf8').includes('"calls":1'))

    // Three in a row is a disk that will not take the write; stop trying.
    rmSync(file, { recursive: true, force: true })
    mkdirSync(file)
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 1, output: 2 })
    for (let attempt = 1; attempt <= 3; attempt += 1) ledger.flush()
    assert.equal(ledger.snapshot().writeFailures, 3)
    assert.equal(ledger.snapshot().writable, false)
  } finally {
    ledger?.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ledger: a record that cannot fold is counted, not swallowed', () => {
  ledgerIn((ledger) => {
    const evil = { provider: 'nvidia', model: 'm-a', input: 1, get output() { throw new Error('boom') } }
    ledger.record(evil)
    const snap = ledger.snapshot()
    assert.equal(snap.recordFailures, 1, 'the failure is observable through the snapshot')
    assert.equal(snap.grand.calls, 0, 'and nothing half-landed')
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 2, output: 3 })
    assert.equal(ledger.snapshot().grand.calls, 1, 'the ledger keeps working afterwards')
  })
})

test('ledger: a record after dispose is refused, and no timer re-arms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    const ledger = createUsageLedger({ file })
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 10, output: 20 })
    ledger.dispose()
    const onDisk = readFileSync(file, 'utf8')
    assert.ok(onDisk.length > 0, 'dispose flushes what is pending')

    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 100, output: 200 })
    assert.equal(ledger.snapshot().grand.calls, 1, 'a late record does not resurrect the ledger')
    assert.equal(ledger.snapshot().grand.input, 10)

    // Outwait the coalescing window: with the guard gone, the late record
    // would have re-armed a timer and written this back to disk.
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(readFileSync(file, 'utf8'), onDisk, 'nothing was written after dispose')

    ledger.dispose() // idempotent
    ledger.flush()
    assert.equal(readFileSync(file, 'utf8'), onDisk)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── the injected clock ───────────────────────────────────────────────────

test('ledger: midnight splits the buckets by the day each call started', () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-ledger-'))
  const file = join(dir, 'usage.json')
  try {
    const noon = new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate(), 12)
    const midnight = new Date(noon.getFullYear(), noon.getMonth(), noon.getDate() + 1)
    const ledger = createUsageLedger({ file, now: () => noon.getTime() })

    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 1, output: 2, at: midnight.getTime() - 1500, ttftMs: 300, decodeMs: 2000, decodeTokens: 10 })
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 3, output: 4, at: midnight.getTime() + 1500 })
    ledger.record({ provider: 'nvidia', model: 'm-a', ok: true, input: 5, output: 6 })

    const snap = ledger.snapshot()
    const before = keyOfDay(midnight.getTime() - 1500)
    const after = keyOfDay(midnight.getTime() + 1500)
    assert.equal(snap.day, keyOfDay(noon.getTime()), 'the day follows the injected clock')
    assert.deepEqual(snap.days.map((d) => d.day).sort(), [before, after].sort())
    assert.equal(snap.days.find((d) => d.day === before).total, 14, 'the call that started before midnight stays in that day')
    assert.equal(snap.days.find((d) => d.day === before).models[0].calls, 2, 'so do the two calls that started there')
    assert.equal(snap.days.find((d) => d.day === after).total, 7)
    assert.equal(snap.today.providers.nvidia.calls, 2, 'the injected clock puts those two in "today"')
    assert.equal(snap.hours[0].total, 7, 'the hour view draws the latest day that has buckets')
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
    cc: process.env.COMMANDCODE_BUDDY_STATE,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  process.env.COMMANDCODE_BUDDY_STATE = join(dir, 'cc-state.json')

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
    cc: process.env.COMMANDCODE_BUDDY_STATE,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  process.env.COMMANDCODE_BUDDY_STATE = join(dir, 'cc-state.json')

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
    cc: process.env.COMMANDCODE_BUDDY_STATE,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  process.env.COMMANDCODE_BUDDY_STATE = join(dir, 'cc-state.json')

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