/**
 * Host-half schedule semantics: the interval grid (fix 7), the next-fire
 * boundary (fix 8), a legal empty weekday list (fix 9), and the session-stat
 * provider fallback (fix 10).
 *
 * These run through the real `apply()` on a fake Cordis context: the scheduler
 * tick is stubbed out (its own arithmetic lives in `intervalDue`, tested
 * purely below) and everything else is the production code path.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  intervalDue,
  nextFireInfo,
  sanitizeSchedule,
} from '../index.js'

// ── a legal empty weekday list (fix 9) ────────────────────────────────────

test('schedule: an emptied weekday list stays empty, it is not rewritten to [1]', () => {
  // Clearing the picker used to be a no-op: sanitizeSchedule put [1] back, so
  // "clear the week" silently re-enabled Monday.
  assert.deepEqual(sanitizeSchedule({ mode: 'weekly', weekdays: [] }).weekdays, [])
  assert.deepEqual(sanitizeSchedule({ mode: 'weekly', weekdays: [2, 2, 9, 'x', null] }).weekdays, [2])
  // A missing list still defaults to Monday; daily mode never reads it.
  assert.deepEqual(sanitizeSchedule({ mode: 'weekly' }).weekdays, [1])
  assert.deepEqual(sanitizeSchedule({ mode: 'daily', weekdays: [] }).weekdays, [])
  assert.deepEqual(sanitizeSchedule({ mode: 'interval', intervalMin: 5 }).intervalMin, 5)
  // Junk does not resurrect the silent rewrite: a non-array is treated like a
  // missing list (Monday), while an explicit empty list is preserved.
  assert.deepEqual(sanitizeSchedule({ mode: 'weekly', weekdays: 'nope' }).weekdays, [1])
  assert.deepEqual(sanitizeSchedule({ mode: 'weekly', weekdays: null }).weekdays, [1])
})

// ── the interval grid (fix 7) ─────────────────────────────────────────────

test('interval: within one interval nothing is due and the anchor is kept', () => {
  const armedAt = 1_000_000_000_000
  assert.deepEqual(intervalDue(armedAt, 60, armedAt + 59 * 60_000), { due: false, nextArmedAt: armedAt })
})

test('interval: the grid advances by whole intervals, not by the run duration', () => {
  const armedAt = 1_000_000_000_000
  const interval = 60 * 60_000
  // A run that took 90 seconds must not push the cadence back: the next anchor
  // is still one whole interval past the previous one.
  assert.deepEqual(intervalDue(armedAt, 60, armedAt + interval + 90_000), {
    due: true, nextArmedAt: armedAt + interval,
  })
})

test('interval: a long gap re-anchors instead of firing a catch-up burst', () => {
  const armedAt = 1_000_000_000_000
  const interval = 60 * 60_000
  const posture = intervalDue(armedAt, 60, armedAt + 40 * interval)
  assert.equal(posture.due, true)
  assert.equal(posture.nextArmedAt, armedAt + 40 * interval, 're-anchored to now')
})

test('interval: a clock that moved backward only delays, it never re-arms', () => {
  const armedAt = 1_000_000_000_000
  // now is before the anchor: the run is late, not lost — the anchor stays put
  // and the cadence resumes once the clock passes it again.
  const posture = intervalDue(armedAt, 60, armedAt - 30 * 60_000)
  assert.deepEqual(posture, { due: false, nextArmedAt: armedAt })
  assert.equal(intervalDue(armedAt, 60, armedAt + 60 * 60_000).due, true)
})

test('interval: a zero anchor means never armed (first tick arms it)', () => {
  const now = 1_000_000_000_000
  assert.deepEqual(intervalDue(0, 60, now), { due: false, nextArmedAt: now })
})

// ── next-fire reporting (fix 8) ───────────────────────────────────────────

test('nextFire: an anchor exactly one interval out is not reported as past/soon', () => {
  const anchor = 1_000_000_000_000
  const interval = 60 * 60_000
  // now === anchor + interval: the old code reported this past instant with
  // kind 'soon'. It must promise a future one instead.
  const info = nextFireInfo({ enabled: true, mode: 'interval', intervalMin: 60 }, anchor, anchor + interval)
  assert.equal(info.kind, 'at')
  assert.equal(info.at, new Date(anchor + 2 * interval).toISOString())
})

test('nextFire: the grid survives a late completion', () => {
  const anchor = 1_000_000_000_000
  const interval = 5 * 60_000
  const now = anchor + interval + 90_000 // a 90-second run just finished
  const info = nextFireInfo({ enabled: true, mode: 'interval', intervalMin: 5 }, anchor, now)
  assert.equal(info.at, new Date(anchor + 2 * interval).toISOString(), 'not now + interval')
  assert.ok(info.at > new Date(now).toISOString(), 'never a past instant')
})

test('nextFire: a backward clock still yields a future instant', () => {
  const anchor = 1_000_000_000_000
  const now = anchor - 45 * 60_000
  const info = nextFireInfo({ enabled: true, mode: 'interval', intervalMin: 60 }, anchor, now)
  assert.ok(Date.parse(info.at) > now)
})

test('nextFire: a weekly schedule with no weekday selected has no target', () => {
  const info = nextFireInfo({ enabled: true, mode: 'weekly', weekdays: [], time: '09:00' }, 0)
  assert.deepEqual(info, { kind: 'at', at: null })
  assert.deepEqual(nextFireInfo({ enabled: false, mode: 'interval', intervalMin: 60 }, 0), { kind: 'off', at: null })
})

// ── through the service: a completed run must not re-time the grid (fix 7) ─

function fakeCtx(services) {
  const listeners = {}
  const cleanup = []
  const routes = { 'opencode-go': { models: [] } }
  return {
    listeners,
    cleanup,
    ctx: {
      configEditor: {
        configuration: () => [{
          entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
          inherited: {},
          override: { providers: routes },
        }],
        async edit(entry, fn) {
          const next = fn({ providers: routes }, {})
          routes['opencode-go'] = next.providers['opencode-go']
          return next
        },
      },
      credentials: { resolve: async () => ({ value: 'k' }) },
      effect: (fn) => { cleanup.push(fn()) },
      get: () => undefined,
      on: (name, handler) => { (listeners[name] = listeners[name] || []).push(handler) },
      provide: (key, value) => { services[key] = value },
      timer: { interval: () => () => {} },
    },
  }
}

/** Point the plugin's files at a scratch dir; restores the previous values. */
async function inScratchDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'og-sched-'))
  const prev = {
    state: process.env.OPENCODEGO_BUDDY_STATE,
    usage: process.env.OPENCODEGO_BUDDY_USAGE_FILE,
    nv: process.env.NVIDIA_BUDDY_STATE,
    cc: process.env.COMMANDCODE_BUDDY_STATE,
    dsh: process.env.DSH_INSTALL_DIR,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  process.env.COMMANDCODE_BUDDY_STATE = join(dir, 'cc-state.json')
  delete process.env.DSH_INSTALL_DIR
  try {
    return await fn(dir)
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

/** A relay that answers /models and every probe successfully. */
function okFetch() {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), at: Date.now() })
    if (String(url).endsWith('/models')) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'm-a', name: 'A' }] }) }
    }
    return { ok: true, status: 200, text: async () => '{}' }
  }
  return { fetch, calls }
}

async function waitIdle(service, capMs = 5_000) {
  const deadline = Date.now() + capMs
  while (service.status().running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('service: a completed refresh does not move the interval cadence', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = okFetch().fetch
    // The handles are bound outside the try: a finally that references a
    // try-scoped declaration would itself throw a ReferenceError.
    const services = {}
    const { ctx, cleanup } = fakeCtx(services)
    const { apply } = await import('../index.js')
    apply(ctx)
    const service = services.ogRefreshPanel
    try {
      const set = service.setSchedule({ enabled: true, mode: 'interval', intervalMin: 5 })
      assert.equal(set.nextFire.kind, 'at')
      const before = set.nextFire.at
      assert.ok(Date.parse(before) > Date.now(), 'armed a full interval ahead')

      service.refresh()
      await waitIdle(service)
      assert.equal(service.status().lastResult.ok, true, 'the refresh must complete for this check')

      const after = service.status().schedule.nextFire
      // The old dual-purpose timestamp recomputed the grid from the completion
      // moment, so a 90-second run pushed every later firing back by 90s.
      assert.equal(after.at, before, 'the cadence grid is anchored, not re-timed')
      assert.equal(after.kind, 'at')
    } finally {
      globalThis.fetch = realFetch
      for (const off of cleanup) off()
    }
  })
})

test('service: clearing the weekday list survives setSchedule and stops weekly runs', async () => {
  await inScratchDir(async () => {
    const { apply } = await import('../index.js')
    const services = {}
    const { ctx, cleanup } = fakeCtx(services)
    apply(ctx)
    const service = services.ogRefreshPanel

    const set = service.setSchedule({ enabled: true, mode: 'weekly', weekdays: [], time: '07:30' })
    assert.deepEqual(set.weekdays, [], 'the empty picker must come back')
    assert.equal(set.nextFire.at, null, 'no day selected means no next run')
    // And the panel copy reflects the same legal state.
    assert.deepEqual(service.status().schedule.weekdays, [])
  })
})

// ── the session stats fallback (fix 10) ──────────────────────────────────

test('session stats: a null provider neither shows as "null" nor throws', async () => {
  await inScratchDir(async () => {
    const { apply } = await import('../index.js')
    const services = {}
    const { ctx, listeners, cleanup } = fakeCtx(services)
    apply(ctx)
    const service = services.ogRefreshPanel

    const headers = listeners['llm-pi-ai/request-headers'][listeners['llm-pi-ai/request-headers'].length - 1]
    let nextCalls = 0
    const next = () => { nextCalls += 1 }
    // null / undefined providers are not this route's traffic; the listener
    // must still not crash, and must not record a "null" string anywhere.
    assert.equal(headers({ provider: null, model: 'm' }, new Map(), next), undefined)
    assert.equal(headers({ provider: undefined, model: 'm' }, new Map(), next), undefined)
    assert.equal(nextCalls, 2)

    const session = service.status().session
    assert.notEqual(session.lastProvider, 'null')
    assert.notEqual(session.lastProvider, 'undefined')

    // The asymmetry that made the panel print "null": String(null) is the
    // string "null". The guard is a source-level contract.
    const { readFileSync } = await import('node:fs')
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    assert.match(source, /sessionStats\.lastProvider = String\(request\.provider \?\? ''\)/)
    assert.doesNotMatch(source, /sessionStats\.lastProvider = String\(request\.provider\)/)
  })
})