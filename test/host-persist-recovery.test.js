/**
 * The sticky persist breaker (fix 5), in a file of its own.
 *
 * `STATE_FILE` is resolved per call now, so bending the env override before
 * the module mounts is enough — which this file's single test arranges.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('persist: a write that fails once does not disable it forever', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-broken-'))
  const prev = {
    state: process.env.OPENCODEGO_BUDDY_STATE,
    usage: process.env.OPENCODEGO_BUDDY_USAGE_FILE,
    nv: process.env.NVIDIA_BUDDY_STATE,
    cc: process.env.COMMANDCODE_BUDDY_STATE,
    dsh: process.env.DSH_INSTALL_DIR,
  }
  // Point the state file inside a *file*: mkdirSync(recursive) over a regular
  // file fails with ENOTDIR, so every write attempt fails until the
  // obstruction is removed.
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'x', 'utf8')
  process.env.OPENCODEGO_BUDDY_STATE = join(blocker, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  process.env.COMMANDCODE_BUDDY_STATE = join(dir, 'cc-state.json')
  delete process.env.DSH_INSTALL_DIR

  try {
    const { apply } = await import('../index.js')
    const services = {}
    const cleanup = []
    apply({
      configEditor: {
        configuration: () => [{
          entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
          inherited: {},
          override: { providers: { 'opencode-go': { models: [] } } },
        }],
        edit: async () => {},
      },
      credentials: { resolve: async () => ({ value: 'k' }) },
      effect: (fn) => { cleanup.push(fn()) },
      get: () => undefined,
      on: () => () => {},
      provide: (key, value) => { services[key] = value },
      timer: { interval: () => () => {} },
    })
    const service = services.ogRefreshPanel

    service.setSchedule({ enabled: true, mode: 'daily', time: '09:00' })
    await new Promise((resolve) => setTimeout(resolve, 500)) // the debounce window
    assert.equal(existsSync(process.env.OPENCODEGO_BUDDY_STATE), false, 'the write cannot land, and that is fine')
    const warnings = service.status().logs
      .filter((entry) => entry.level === 'warn' && entry.message.includes('状态持久化不可用'))
    assert.equal(warnings.length, 1, 'the outage is reported once, not once per write')

    // Remove the obstruction: the next write must recover on its own, with no
    // restart and no manual reset. The old sticky flag kept writing disabled
    // for the rest of the session, silently losing every later change.
    unlinkSync(blocker)
    service.setSchedule({ ...service.status().schedule, enabled: true })
    await new Promise((resolve) => setTimeout(resolve, 500))

    assert.ok(existsSync(process.env.OPENCODEGO_BUDDY_STATE), 'persistence recovered after the cause cleared')
    const written = JSON.parse(readFileSync(process.env.OPENCODEGO_BUDDY_STATE, 'utf8'))
    assert.equal(written.schedule.enabled, true)
    assert.equal(written.schedule.mode, 'daily')
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})