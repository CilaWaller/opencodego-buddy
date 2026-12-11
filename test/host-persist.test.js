/**
 * Persistence and probe-worker teardown on the host half:
 *
 *  - fix 5: the sticky persist circuit breaker is a recoverable cooldown, the
 *    temp write name carries the pid, and a failed rename leaves no file;
 *  - fix 6: the probe worker's between-request gap is interruptible, so an
 *    aborted refresh settles at once instead of sitting out the gap (and the
 *    per-worker-vs-fleet throttle is documented where the constant lives).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('persist: state paths resolve per call, so tests cannot pollute the real files', () => {
  // The import-time freeze (`const STATE_FILE = process.env…`) made every
  // probe-writing test write ~/.dsh/<route>-buddy-state.json: an env override
  // set after the import could not reach the frozen constant, so test verdicts
  // (fake ids, 401 error rows) surfaced in the real panel with no user action.
  // A regression to that pattern re-opens the hole — fail loudly instead.
  for (const file of ['index.js', 'nvidia.js', 'commandcode.js']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /const STATE_FILE\s*=/, `${file}: STATE_FILE frozen at import`)
    assert.match(source, /function stateFile\(\)/, `${file}: the state path is a per-call function`)
    assert.match(source, /stateFile\(\)/, `${file}: reads and writes go through stateFile()`)
  }
})


function fakeCtx(services) {
  const listeners = {}
  const cleanup = []
  const routes = { 'opencode-go': { models: [] } }
  return {
    listeners,
    cleanup,
    routes,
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

async function inScratchDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'og-persist-'))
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

async function boot(services) {
  const { apply } = await import('../index.js')
  const { ctx, cleanup } = fakeCtx(services)
  apply(ctx)
  return { service: services.ogRefreshPanel, cleanup }
}

/** Wait for the debounced state write (400ms) to land or to be attempted. */
async function settlePersist(extra = 0) {
  await new Promise((resolve) => setTimeout(resolve, 500 + extra))
}

// ── the sticky breaker (fix 5) ─────────────────────────────────────────────
// The recovery case lives in host-persist-recovery.test.js: the state path is
// resolved per call now, so bending the env before the mount is enough.

test('persist: the temp name carries the pid and a healthy write leaves no litter', async () => {
  await inScratchDir(async (dir) => {
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    assert.match(source, /const tmp = `\$\{stateFile\(\)\}\.tmp\.\$\{process\.pid\}`/)
    // …and a tmp file that rename never consumed must not linger.
    assert.match(source, /try \{ unlinkSync\(tmp\) \}/)

    const services = {}
    const { cleanup } = await boot(services)
    try {
      services.ogRefreshPanel.setSchedule({ enabled: true, mode: 'daily', time: '07:15' })
      await settlePersist()
      const leftovers = readdirSync(dir).filter((name) => name.includes('.tmp.'))
      assert.deepEqual(leftovers, [], 'no staging file may survive a successful write')
      const state = JSON.parse(readFileSync(process.env.OPENCODEGO_BUDDY_STATE, 'utf8'))
      assert.equal(state.schedule.time, '07:15')
      assert.equal(typeof state.armedAt, 'number', 'the interval anchor is persisted')
    } finally {
      for (const off of cleanup) off()
    }
  })
})

// ── the probe worker answers to abort (fix 6) ─────────────────────────────

test('probe worker: abort settles the refresh inside half a gap, with no further requests', async () => {
  // The per-worker gap is read from the source rather than re-stated here, so
  // the assertion stays honest about what "half a gap" means.
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const gap = Number(/PROBE_GAP_MS = (\d+)/.exec(source)[1])
  const fetching = { afterAbort: 0, total: 0 }

  const relayFetch = async (url, init) => {
    if (init?.signal?.aborted) fetching.afterAbort += 1
    fetching.total += 1
    const u = String(url)
    if (u.endsWith('/models')) {
      return {
        ok: true, status: 200,
        json: async () => ({ data: Array.from({ length: 24 }, (_unused, i) => ({ id: `probe-${i}`, name: `P${i}` })) }),
      }
    }
    return { ok: true, status: 200, text: async () => '{}' }
  }

  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = relayFetch
    const services = {}
    const { service, cleanup } = await boot(services)
    try {
      const deadline = Date.now() + 8_000
      service.refresh({ force: true })
      // Wait until the probe phase has produced its first verdicts.
      while (Date.now() < deadline) {
        const status = service.status()
        if (status.progress?.phase === 'probing' && status.progress.done >= 1) break
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      assert.ok(fetching.total > 6, 'the refresh must reach the probe phase')

      const abortedAt = Date.now()
      const outcome = service.abort()
      assert.equal(outcome.aborted, true)
      while (service.status().running && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      const settleMs = Date.now() - abortedAt

      assert.equal(service.status().running, false)
      assert.equal(service.status().lastResult.error, '刷新已取消')
      assert.equal(fetching.afterAbort, 0, 'no request may be issued after the abort')
      // The old code let each worker sit out the rest of its gap first.
      assert.ok(settleMs < gap / 2, `settled in ${settleMs}ms, expected < ${gap / 2}ms`)
    } finally {
      globalThis.fetch = realFetch
      for (const off of cleanup) off()
    }
  })
})

test('probe worker: the gap constant documents the per-worker boundary', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const at = source.indexOf('const PROBE_GAP_MS')
  // The doc comment sits above the constant; slice from there, not from the
  // constant itself, or the test would pass with the comment deleted.
  const gapBlock = source.slice(source.lastIndexOf('/**', at), source.indexOf('const PROBE_MAX_TOKENS'))
  assert.match(gapBlock, /per-worker\s*\n\s*\*\s*gap/)
  assert.match(gapBlock, /PROBE_CONCURRENCY requests/)
  // And the worker passes the signal through, so the gap can be interrupted.
  assert.match(source, /sleep\(PROBE_GAP_MS, abortController\.signal\)/)
})