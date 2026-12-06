import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// ── tab structure ────────────────────────────────────────────────────────

test('pages: five tabs, in the order of use', () => {
  const ids = [...client.matchAll(/\{ id: '(\w+)', label: T\.(\w+) \}/g)].map((m) => m[1])
  assert.deepEqual(ids, ['log', 'nvidia', 'hybrid', 'refresh', 'usage'])
})

test('pages: the log page opens first', () => {
  assert.match(client, /useState\('log'\)/)
})

test('pages: no tab ids survive from the old four-tab layout', () => {
  assert.deepEqual([...client.matchAll(/\{ id: '(\w+)', label:/g)].map((m) => m[1]),
    ['log', 'nvidia', 'hybrid', 'refresh', 'usage'])
})

// ── what each page carries ───────────────────────────────────────────────

test('log page: the three balance windows hang under the log, with no sidebar switch', () => {
  assert.match(client, /tab === 'log' \? h\('div', null, logPage, h\(QuotaCards\)\) : null/)
  // The switch moved to the refresh page; leaving it here would put a display
  // control between the reader and the numbers it controls.
  assert.doesNotMatch(client, /tab === 'quota'/)
  assert.doesNotMatch(client, /function QuotaBlock\(/)
})

test('log page: the balance block keeps its own heading', () => {
  assert.match(client, /T\.quotaSectionTitle/)
})

test('refresh page: the sidebar entry switch and the compact session block sit below it', () => {
  assert.match(client,
    /tab === 'refresh'\s*\?\s*h\('div', null, refreshPage, h\(SidebarToggle\), sessionPage\)\s*: null/)
  assert.match(client, /function SidebarToggle\(/)
})

test('session block: three lines instead of six', () => {
  // The old page had a status row, a detail block and a labelled header block;
  // the compact form is one row, a provider line and a header line.
  assert.doesNotMatch(client, /T\.headerWritten/)
  assert.match(client, /className: 'ogr-session-detail ogr-mono'/)
})

test('nvidia page: latency and measured rate, no detail column', () => {
  assert.match(client, /h\('th', \{ className: 'ogr-nvNum', title: T\.nvSpeedTip \}, T\.nvColSpeed\)/)
  assert.doesNotMatch(client, /T\.nvColNote/)
  assert.doesNotMatch(client, /ogr-nvNote/)
})

test('nvidia page: the model column takes everything the others leave', () => {
  // `auto` on the id column is the strongest guarantee available: the three
  // short columns are fixed, so the id gets every remaining pixel by
  // construction rather than by a percentage that can be outvoted.
  assert.match(client, /\.ogr-nvTable th:nth-child\(1\)\{width:auto\}/)
  const fixed = [...client.matchAll(/\.ogr-nvTable th:nth-child\([2-4]\)\{width:\d+px\}/g)]
  assert.ok(fixed.length >= 3, 'the three short columns are each pinned in px')
  // Nothing else on that table may use a percentage: an auto column and a
  // percentage column compete for the same space, and the id would lose.
  const percent = [...client.matchAll(/\.ogr-nvTable th:nth-child\(\d\)\{width:\d+%\}/g)]
  assert.deepEqual(percent, [], 'no percentage column competes with the auto one')
})

test('nvidia page: the rate column reads as history, not as this run', () => {
  assert.match(client, /className: 'ogr-nvNum ogr-nvRate'/)
  assert.match(client, /History, not this run/)
})

test('usage page: every route the ledger reports is named before any number', () => {
  // The cards used to be a hardcoded pair, so the third route the host now
  // watches (hybrid) would have had nowhere to appear. They are derived from
  // the ledger's own rows instead, and each id is named in the reader's
  // language before a number is printed.
  assert.match(client, /T\.usageRouteOg/)
  assert.match(client, /T\.usageRouteNv/)
  assert.match(client, /T\.usageRouteHybrid/)
  assert.match(client, /const routeCards = routeIds\.map/)
  // No hardcoded pair survives: an id this build does not know still renders
  // (as its raw name), so the list can never be a closed set.
  assert.doesNotMatch(client, /\[ROUTE_OG, NV_ROUTE\]/)
  assert.match(client, /const routeName = \(id\) =>/)
  // The hybrid card says why its own number is not a duplicate.
  assert.match(client, /T\.usageRouteHybridNote/)
})

test('usage page: the ledger method is the only data source', () => {
  // The old assertion matched the whole file, so the NVIDIA page's ledger
  // call (its speed column rides the same tick) satisfied it. Scope the sweep
  // to the function that actually owns the page.
  const usageBody = functionBody('UsagePage')
  assert.match(usageBody, /apiOf\(\)\.ledger\(\)/)
  const called = [...usageBody.matchAll(/apiOf\(\)\.(\w+)\(/g)].map((m) => m[1]).sort()
  assert.deepEqual(called, ['ledger'], 'the usage page calls the ledger and nothing else')
  // Nothing on this page may reach an upstream: the note says so in words.
  assert.match(client, /T\.usageScope/)
})

test('usage page: the nvidia page owns the other ledger call', () => {
  // Same method, different owner: the probe page reads the ledger for its
  // measured-rate column, and the two must not be confused for each other.
  const nvBody = functionBody('NvTab')
  assert.match(nvBody, /apiOf\(\)\.ledger\(\)/, 'the speed column reads the ledger')
  assert.match(nvBody, /ledger rides the same tick/)
  const nvCalls = [...nvBody.matchAll(/apiOf\(\)\.(\w+)\(/g)].map((m) => m[1]).sort()
  assert.deepEqual(nvCalls, ['ledger'], 'the probe page reaches only the ledger this way')
})

/** The body of one client function, from its declaration to the next top-level one. */
function functionBody(name) {
  const start = client.indexOf(`function ${name}(`)
  assert.ok(start > 0, `${name} exists`)
  const next = client.indexOf('\n    function ', start + 10)
  const nextDoc = client.indexOf('\n    /**', start + 10)
  const ends = [next, nextDoc].filter((i) => i > start)
  assert.ok(ends.length > 0, `${name} has an end`)
  return client.slice(start, Math.min(...ends))
}

test('usage page: the usage chart draws bars for hour, day and week', () => {
  assert.match(client, /const \[range, setRange\] = useState\('day'\)/)
  for (const [id, label] of [['hour', 'usageChartHour'], ['day', 'usageChartDay'], ['week', 'usageChartWeek']]) {
    assert.match(client, new RegExp(`\\['${id}', T\\.${label}\\]`), `the ${id} range exists`)
  }
  // Height is relative to the busiest bar in the visible span, so a quiet week
  // still shows shape.
  assert.match(client, /usageBars\(data, range\)/)
  assert.match(client, /bar\.max|bars\.max/)
  assert.doesNotMatch(client, /monthCells|HeatLegend/, 'the calendar is gone')
})

test('usage page: the failure stat card is gone from the grid', () => {
  assert.doesNotMatch(client, /T\.usageStatFail/)
  assert.match(client, /No "failed today" card/)
})

test('usage: the host declares the ledger method and the client declares it too', async () => {
  const { METHODS } = await import('../methods.js')
  assert.ok(METHODS.some((m) => m.method === 'ledger'))
  assert.match(client, /desc\('ledger'\)/)
})

// ── polling: who calls the host, and when ─────────────────────────────────

test('polling: all four pollers count their failures and back off, never hammering at the idle rate', () => {
  // A dead host must not be knocked at 3s/5s/20s/60s forever: each poller
  // keeps a failure count and doubles its wait, capped.
  assert.match(client, /const pollDelay = \(baseMs, fails\)/)
  assert.match(client, /POLL_FAIL_MAX_MS/)
  const callSites = [...client.matchAll(/pollDelay\(/g)].length
  assert.equal(callSites, 4, 'the helper is called by all four pollers (quota, nvidia, usage, panel status)')
  assert.match(client, /pollDelay\(QUOTA_POLL_MS, quotaFails\)/)
  assert.match(client, /pollDelay\(base, fails\)/)
  assert.match(client, /pollDelay\(20_000, fails\)/)
  // The panel-level poll is the one that gives up and offers a retry:
  // "idle forever" is what a dead host used to look like.
  assert.match(client, /fails >= POLL_FAIL_LIMIT/)
  assert.match(client, /setPollError\(/)
  assert.match(client, /setPollKick\(/)
})

test('polling: the dead `active` switch is gone from the two tab pages', () => {
  // It was passed as a literal `true` at both call sites, so its guard could
  // never be false: a switch that never turns anything off.
  assert.doesNotMatch(client, /\{ active: true \}/)
  assert.doesNotMatch(client, /function NvTab\(\{ active \}\)/)
  assert.doesNotMatch(client, /function UsagePage\(\{ active \}\)/)
  assert.doesNotMatch(client, /if \(!active\) return/)
  assert.doesNotMatch(client, /\}, \[active\]\)/)
  assert.match(client, /onNvidia \? h\(NvTab, \{ actRef: nvAct, onBusy: setNvBusy \}\) : null/)
  assert.match(client, /onUsage \? h\(UsagePage\) : null/)
})

test('docs: the header comment describes the polling that actually exists', () => {
  // It used to claim "a hidden tab polls nothing" as a property of the window
  // being hidden. Nothing here listens for visibilitychange: a hidden window
  // slows the panel-level status poll from 3s to 6s, and what really stops a
  // page from polling is that only the active tab is mounted.
  assert.match(client, /window is hidden — hidden only slows the panel-level status poll/)
  assert.doesNotMatch(client, /a hidden tab polls nothing/)
  // The calendar it also mentioned is gone; the bar chart replaced it.
  assert.doesNotMatch(client, /a month calendar/)
  assert.match(client, /a bar chart, and the per-model speed table/)
})

test('nvidia page: the probe button wears its own icon, not the log glyph', () => {
  // It asked for `pulse`, which the Icon map did not define, so the button
  // silently wore the log's activity glyph and the two looked identical.
  assert.match(client, /h\(Icon, \{ name: 'pulse', size: 14 \}\)/)
  assert.match(client, /pulse: \[h\('path'/)
  const paths = client.slice(client.indexOf('function Icon('), client.indexOf('function SwitchControl('))
  assert.ok(/pulse:/.test(paths), 'pulse is one of the map\'s own entries')
  assert.notEqual(paths.match(/activity: \[h\('path', \{ key: 'a', d: '([^']+)'/)[1],
    paths.match(/pulse: \[h\('path', \{ key: 'a', d: '([^']+)'/)[1],
    'pulse draws a different path from activity')
})

test('pages: the probe button sits in the card header, next to where refresh lives', () => {
  // The one action that starts a probe belongs in the same header row as the
  // log page's refresh button — same slot, same place on the screen — instead
  // of a second button further down the card.
  const panel = client.slice(client.indexOf('function Panel('))
  assert.match(panel, /h\(Icon, \{ name: 'pulse', size: 14 \}\)/)
  assert.match(panel, /disabled: nvBusy/)
  // Rendered exactly once: a second copy would mean two sources of truth for
  // "a probe is running".
  assert.equal([...client.matchAll(/T\.nvProbeNow/g)].length, 1, 'the probe label is rendered once')
  // The NVIDIA body hands the action up rather than drawing its own.
  assert.match(client, /function NvTab\(\{ actRef, onBusy \}\) \{/)
  assert.doesNotMatch(client, /ogr-nvProbe/)
})

test('pages: the schedule page carries no route buttons', () => {
  // A schedule page sets a rule; it starts nothing. Refresh/cancel there
  // would act on a route the reader is not looking at.
  assert.match(client, /const showActions = tab === 'log'/)
  assert.doesNotMatch(client, /tab === 'log' \|\| tab === 'refresh'/)
  // The status line still follows the tab, which is what the header says.
  assert.match(client, /const onNvidia = tab === 'nvidia'/)
})

// ── hybrid page: one action, no poller, four host paths ────────────────────

test('hybrid page: the new-combo button lives in the card header, on that tab only', () => {
  // Same slot as the log page's refresh and the NVIDIA page's probe: one
  // primary action per tab, in the row it belongs to.
  assert.match(client, /const onHybrid = tab === 'hybrid'/)
  assert.match(client, /: onHybrid\n\s+\? h\('div', \{ className: 'ogr-headActions' \}/)
  // The caption on the button follows the state it toggles, so the same
  // button both opens and closes the form.
  assert.match(client, /hybForm \? T\.hybCollapse : T\.hybNew/)
  // It is client state: opening a form must not spend a host request.
  assert.match(client, /const \[hybForm, setHybForm\] = useState\(false\)/)
  // Nothing else grows a header action: the refresh and usage pages still
  // carry none.
  assert.doesNotMatch(client, /tab === 'usage' \|\|/)
  // The hybrid page is mounted only while visible, like the others.
  assert.match(client, /onHybrid \? h\(HybridPage, \{/)
})

test('hybrid page: the page polls nothing — a combo changes only when written here', () => {
  // The other four pages poll because something moves without the reader
  // (refresh progress, probe progress, ledger traffic, quota windows). A combo
  // is written by this page and by nothing else, and every mutation re-reads
  // the list on the way back, so a timer would only spend requests re-reading
  // what the reader just wrote. The page is deliberately not a poller.
  const body = functionBody('HybridPage')
  assert.match(body, /void read\(\)/, 'the one read happens on entry')
  assert.doesNotMatch(body, /window\.setTimeout/, 'no timer is armed at all')
  assert.doesNotMatch(body, /pollDelay\(/, 'and no backoff ladder for one that does not exist')
  // Every write that does not carry the fresh state back re-reads, which is
  // what replaces polling. The flags answer with both values, so they patch
  // the snapshot in hand instead of spending a second read.
  assert.equal([...body.matchAll(/await read\(\)/g)].length, 3,
    'save, remove and setActive all refresh the list')
  // The flags answer a click from their own state, never by mutating the
  // host's snapshot: a read still in flight would land on top of an
  // optimistic value and quietly undo it.
  assert.match(body, /const \[flags, setFlags\] = useState/)
  assert.doesNotMatch(body, /setData\(\(prev\) => \(\{ \.\.\.prev, \.\.\./)
  assert.match(body, /setFlags\(previous\)/, 'a refusal rolls the flag back')
})

test('hybrid page: the four host paths are positional, never a wrapped object', () => {
  // The gateway maps parameters by index, so `save({...})` is right and
  // `save({ profile: {...} })` is rejected at the host boundary after passing
  // every client check.
  assert.match(client, /hybApi\(\)\.save\(draft\)/)
  assert.match(client, /hybApi\(\)\.remove\(name\)/)
  assert.match(client, /hybApi\(\)\.setActive\(name\)/)
  assert.match(client, /hybApi\(\)\.setFlags\(next\.injectPrompt, next\.exposeTool\)/)
  assert.doesNotMatch(client, /hybApi\(\)\.save\(\{ profile:/)
  // The two booleans are handed over positionally, by the gateway's mapping.
  assert.match(client, /Both flags are positional/)
  // The hybrid host answers with the result itself, not the Remote envelope:
  // going through `unwrap` would read `{ok:true,…}` as a wrapper and hand
  // back a `.value` that does not exist, so every successful save would look
  // like an empty answer.
  assert.match(client, /const hybResult = \(result, what\) =>/)
  assert.doesNotMatch(client, /unwrap\(await hybApi\(\)\.(save|remove|setActive|setFlags)\(/)
  const body = functionBody('HybridPage')
  assert.match(body, /hybResult\(await hybApi\(\)\.save\(draft\)/)
  assert.match(body, /hybResult\(await hybApi\(\)\.setFlags\(/)
})

test('hybrid page: a rejected save is printed on the form, not swallowed', () => {
  // The host validates name uniqueness, a planner and a reviewer for the
  // review mode. A reader who cannot see why the save failed cannot fix it.
  const body = functionBody('HybridPage')
  assert.match(body, /hybResult\(await hybApi\(\)\.save\(draft\), 'save'\)/)
  // The host's `{ok:false, error}` is raised, not folded into a boolean that
  // the form would then have to guess about.
  assert.match(client, /const hybResult = \(result, what\) => \{[\s\S]*?if \(result && result\.ok === false\) throw new Error/)
  assert.match(body, /setFormError\(e && e\.message \? e\.message : String\(e\)\)/)
  assert.match(body, /formError \? h\('p', \{ className: 'ogr-hybError' \}, formError\)/)
  // And nothing is closed on the way out: the reader keeps the draft.
  assert.doesNotMatch(body, /catch \{[\s\S]{0,80}setDraft\(null\)/)
})

test('hybrid page: the third namespace is declared once and reported like the others', () => {
  assert.match(client, /const HYB_NS = 'hybpanel'/)
  assert.match(client, /const hybApi = \(\) =>/)
  // All three namespaces travel in ONE contribution: two `$mount` calls under
  // one package name fail and take the whole panel with them.
  assert.match(client, /\.\.\.REMOTE_CONTRIBUTION\.hybrid,/)
  // The host/client drift check covers it too, or a stale host answers 404
  // with no explanation.
  assert.match(client, /report\(HYB_NS, REMOTE_CONTRIBUTION\.hybrid\.map/)
})

// ── render smoke tests over a minimal React runtime ───────────────────────
//
// The same idea as render.test.js — walk every page's render path and fail
// loudly if one throws — pointed at the questions the static checks above
// cannot answer: which host calls a page makes, how it reacts to a host that
// stops answering, and whether an unmounted tab really stops polling.
//
// Two things this runtime adds on top of the render suite's: unmount (a path
// that disappears from the tree has its effect cleanups run, as React does),
// and a controllable clock (window.setTimeout queues instead of firing), so a
// poll can be stepped tick by tick.

function createRuntime() {
  const instances = new Map()
  const visited = new Set()
  let renders = 0
  let lastError = null

  const useState = (init) => {
    const inst = current()
    const i = inst.cursor
    inst.cursor += 1
    if (!(i in inst.hooks)) inst.hooks[i] = typeof init === 'function' ? init() : init
    const set = (value) => {
      inst.hooks[i] = typeof value === 'function' ? value(inst.hooks[i]) : value
      scheduleRender()
    }
    return [inst.hooks[i], set]
  }

  const useRef = (init) => {
    const inst = current()
    const i = inst.cursor
    inst.cursor += 1
    if (!(i in inst.hooks)) inst.hooks[i] = { current: init }
    return inst.hooks[i]
  }

  const useEffect = (fn, deps) => {
    const inst = current()
    const i = inst.cursor
    inst.cursor += 1
    const prev = inst.hooks[i]
    const changed = !prev || !deps || deps.length !== prev.deps.length
      || deps.some((d, k) => d !== prev.deps[k])
    if (!changed) return
    // A re-run cancels the previous effect first: the pollers rely on this to
    // stop their timer when their deps change.
    if (prev && typeof prev.cleanup === 'function') prev.cleanup()
    inst.hooks[i] = { deps }
    const ret = fn()
    if (typeof ret === 'function') inst.hooks[i].cleanup = ret
  }

  let holder = null
  const current = () => holder

  let pending = false
  const scheduleRender = () => {
    if (pending) return
    pending = true
    queueMicrotask(() => {
      pending = false
      if (root) renderRoot()
    })
  }

  let root = null
  function renderRoot() {
    renders += 1
    visited.clear()
    try {
      root.output = walk(root.element, 'root')
    } catch (e) {
      // Recorded, not swallowed: a page that throws mid-render must fail the
      // test that stepped it, not the microtask that happened to run it.
      lastError = e
    }
    for (const [path, inst] of instances) {
      if (visited.has(path)) continue
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') hook.cleanup()
      }
      instances.delete(path)
    }
  }

  function walk(element, path) {
    if (element === null || element === undefined || typeof element === 'boolean') return null
    if (typeof element === 'string' || typeof element === 'number') return String(element)
    if (Array.isArray(element)) {
      return element.map((child, index) => walk(child, `${path}[${index}]`))
    }
    const { type, props, children } = element
    if (typeof type === 'function') {
      visited.add(path)
      let instance = instances.get(path)
      if (!instance) {
        instance = { hooks: [], cursor: 0 }
        instances.set(path, instance)
      }
      instance.cursor = 0
      const previous = holder
      holder = instance
      let output
      try {
        output = type(props || {})
      } finally {
        holder = previous
      }
      return walk(output, `${path}>`)
    }
    return {
      type,
      props: props || {},
      children: (children || []).map((child, index) => walk(child, `${path}/${index}`)),
    }
  }

  const createElement = (type, props, ...children) => ({ type, props, children })

  return {
    react: { createElement, Fragment: 'Fragment', useState, useRef, useEffect },
    mount(element) {
      root = { element, output: null }
      renderRoot()
      return root
    },
    /** The tree as it stands, the way a test reaches into what is on screen. */
    get output() { return root ? root.output : null },
    get renderCount() { return renders },
    get error() { return lastError },
    /** Assert the last walk finished cleanly: a thrown page is a bug. */
    assertClean(where) {
      assert.equal(lastError, null, `${where} rendered without throwing${lastError ? `: ${lastError.message}` : ''}`)
    },
    text(node, out = []) {
      if (node === null || node === undefined) return out
      if (typeof node === 'string') { out.push(node); return out }
      if (Array.isArray(node)) { for (const child of node) this.text(child, out); return out }
      if (node.children) { for (const child of node.children) this.text(child, out) }
      return out
    },
  }
}

/** Host-side Remote stubs: enough shape for every page to render. */
function remoteStubs() {
  const resetAt = new Date(Date.now() + 3600_000).toISOString()
  return {
    'remote.ogrefresh': {
      status: async () => ({
        running: false,
        progress: null,
        logs: [{ seq: 1, at: new Date().toISOString(), level: 'info', message: '开始刷新目录' }],
        logSeq: 1,
        logEpoch: 1,
        lastResult: { at: new Date().toISOString(), ok: true, count: 3, elapsedMs: 812, added: [], removed: [] },
        schedule: {
          enabled: true, mode: 'daily', weekdays: [1], time: '09:00', intervalMin: 60,
          nextFire: { kind: 'daily', at: resetAt },
        },
        prefs: { sidebar: true },
        session: { hits: 0, lastAt: null, lastProvider: null, lastModel: null, lastHeader: null, headerName: 'x-opencode-session' },
      }),
      usage: async () => ({
        state: 'ok', error: null,
        windows: {
          rolling: { found: true, remainingPercent: 42, usedPercent: 58, resetsAt: resetAt },
          weekly: { found: true, remainingPercent: 71, usedPercent: 29, resetsAt: resetAt },
          monthly: { found: true, remainingPercent: 88, usedPercent: 12, resetsAt: resetAt },
        },
      }),
      ledger: async () => ({
        version: 1, hasData: true, day: '2026-12-05',
        grand: { input: 12_400, output: 38_900, reasoning: 5_100, cacheRead: 2_000, calls: 128, failed: 3 },
        today: { providers: { nvidia: { input: 300, output: 700, calls: 6, failed: 1 } }, models: [] },
        providers: [
          { id: 'opencode-go', calls: 96, input: 9_000, output: 30_000, reasoning: 4_000, failed: 1, tps: 34, avgTtft: 430 },
          { id: 'nvidia', calls: 32, input: 3_400, output: 8_900, reasoning: 1_100, failed: 2, tps: 52, avgTtft: 790 },
        ],
        days: [
          { day: '2026-12-03', total: 15_600, providers: { 'opencode-go': { input: 6_000, output: 9_000, calls: 22, failed: 1 } }, models: [] },
          { day: '2026-12-04', total: 8_100, providers: { nvidia: { input: 2_400, output: 5_400, calls: 15, failed: 0 } }, models: [] },
          { day: '2026-12-05', total: 2_300, providers: { 'opencode-go': { input: 700, output: 1_500, calls: 9, failed: 0 } }, models: [] },
        ],
        hours: Array.from({ length: 24 }, (_, hour) => ({
          day: '2026-12-05', hour, total: hour === 10 ? 1_200 : 0, providers: {},
        })),
        models: [
          { id: 'nvidia::m-a', provider: 'nvidia', model: 'm-a', calls: 32, input: 3_400, output: 8_900, reasoning: 1_100, failed: 2, tps: 52, avgTtft: 790, lastAt: Date.now() },
        ],
        last: { at: Date.now(), provider: 'nvidia', model: 'm-a', ok: true, input: 300, output: 700, ttftMs: 780, tps: 52 },
        writable: true,
      }),
      refresh: async () => ({ started: true }),
      abort: async () => ({ aborted: false }),
      setSchedule: async (next) => next,
      setSidebar: async (enabled) => ({ sidebar: enabled !== false }),
      clearLogs: async () => ({ ok: true }),
      refreshUsage: async () => ({}),
    },
    'remote.nvprobe': {
      status: async () => ({
        running: false, progress: null, route: { models: [] }, routeError: null,
        lastRun: { at: new Date().toISOString(), elapsedMs: 4_200, error: null },
        counts: { total: 3, ok: 2, dead: 1, slow: 0, inConfig: 2 },
        models: [{ id: 'nvidia/m-a', kind: 'ok', ms: 320, status: 200, inConfig: true, note: '' }],
      }),
      refresh: async () => ({ started: true }),
    },
    'remote.hybpanel': {
      status: async () => ({
        profiles: [
          {
            name: 'deep-research', title: '深度研究', description: 'Planner 定问题，executor 收证据',
            mode: 'plan-execute-review', active: true,
            planner: 'opencode-go/gpt-5', executor: 'nvidia/m-a @high',
            reviewer: '(未设置)', hasReviewer: false, hasExecutor: true,
          },
          {
            name: 'code-plan', title: '代码计划', description: '',
            mode: 'plan-then-execute', active: false,
            planner: 'nvidia/m-b', executor: '(未设置)',
            reviewer: '(未设置)', hasReviewer: false, hasExecutor: false,
          },
        ],
        active: 'deep-research',
        injectPrompt: true,
        exposeTool: false,
        models: [
          { provider: 'hybrid', id: 'deep-research', name: '深度研究', description: '' },
          { provider: 'hybrid', id: 'code-plan', name: '代码计划', description: '' },
        ],
        route: { provider: 'hybrid', modelPrefix: 'hybrid/' },
      }),
      routes: async () => ({
        groups: [
          { provider: 'opencode-go', models: [{ id: 'gpt-5', name: 'GPT-5' }, { id: 'gpt-5-mini' }] },
          { provider: 'nvidia', models: [{ id: 'm-a', name: 'Model A' }, { id: 'm-b' }] },
        ],
      }),
      save: async (profile) => ({ ok: true, profile: { name: profile.name, title: profile.name } }),
      remove: async () => ({ ok: true, active: 'code-plan' }),
      setActive: async (name) => ({ ok: true, active: name }),
      setFlags: async (injectPrompt, exposeTool) => ({
        ok: true, injectPrompt: injectPrompt !== false, exposeTool: exposeTool !== false,
      }),
    },
  }
}

/** Load the browser module in a sandbox whose timers are ours to step. */
async function loadClient() {
  const captured = {}
  const queue = []
  const delayLog = []
  let seq = 0
  const fakeWindow = {
    __ModuleLoader__: { load: (mod) => { captured.mod = mod } },
    setTimeout: (fn) => { seq += 1; queue.push({ id: seq, fn }); return seq },
    clearTimeout: (id) => {
      const at = queue.findIndex((timer) => timer.id === id)
      if (at >= 0) queue.splice(at, 1)
    },
    innerWidth: 1280,
    innerHeight: 900,
  }
  // Every delay the module asks for, in order: the backoff schedule is read
  // straight off the calls rather than inferred from wall-clock time.
  const timedWindow = new Proxy(fakeWindow, {
    get(target, prop) {
      if (prop === 'setTimeout') {
        return (fn, ms) => {
          delayLog.push(ms)
          return fakeWindow.setTimeout(fn)
        }
      }
      return target[prop]
    },
  })
  const sandbox = {
    console,
    navigator: { languages: ['zh-CN'], language: 'zh-CN' },
    document: { hidden: false },
    window: timedWindow,
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(client, sandbox, { filename: 'client.js' })
  assert.ok(captured.mod, 'the module registers itself')
  return {
    api: captured.mod.factory,
    flush() {
      const due = queue.splice(0, queue.length)
      for (const timer of due) timer.fn()
    },
    delays: () => delayLog.slice(),
  }
}

/** Mount the settings panel with counting, overridable host stubs. */
async function loadPanel(counts, overrides) {
  const runtime = createRuntime()
  const { api, flush, delays } = await loadClient()
  const remotes = remoteStubs()
  if (overrides) overrides(remotes)
  for (const namespace of Object.keys(remotes)) {
    for (const name of Object.keys(remotes[namespace])) {
      const fn = remotes[namespace][name]
      const key = `${namespace}.${name}`
      remotes[namespace][name] = async (...args) => {
        counts[key] = (counts[key] || 0) + 1
        return fn(...args)
      }
    }
  }
  const registered = []
  const ctx = {
    locale: { getLocale: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
    effect: () => () => {},
    slots: {
      inject: (_name, register) => { registered.push(register()); return () => {} },
      register: (meta, Component) => ({ meta, Component }),
    },
    remote: { $mount: async () => {} },
    get: (key) => remotes[key],
    on: () => () => {},
  }
  const { apply } = api((id) => {
    if (id === 'react') return runtime.react
    if (id === 'react/jsx-runtime') {
      return { jsx: runtime.react.createElement, jsxs: runtime.react.createElement, Fragment: runtime.react.Fragment }
    }
    throw new Error(`unexpected require: ${id}`)
  })
  await apply(ctx)
  const Panel = registered.find((entry) => entry.meta.name === 'settings.section').Component
  const root = runtime.mount(runtime.react.createElement(Panel, {}))
  return { runtime, root, flush, delays }
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function clickTab(root, label) {
  const buttons = []
  collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role === 'tab') buttons.push(node)
  })
  const target = buttons.find((button) => includesText(button, label))
  assert.ok(target, `a tab labelled ${label} exists`)
  target.props.onClick()
}

function collect(node, visit) {
  if (node === null || node === undefined) return []
  if (Array.isArray(node)) return node.flatMap((child) => collect(child, visit))
  const here = visit(node) ?? []
  return [...here, ...(node.children ? node.children.flatMap((child) => collect(child, visit)) : [])]
}

function includesText(node, text) {
  const out = []
  collect(node, (n) => { if (typeof n === 'string') out.push(n) })
  return out.join(' ').includes(text)
}

function printed(runtime) { return runtime.text(runtime.output).join(' ') }

test('polling: only the mounted tab asks the host, and unmounting stops it', async () => {
  const counts = {}
  const { runtime, root, flush } = await loadPanel(counts)
  await settle()
  runtime.assertClean('the log page')

  // The panel-level status poll and the log page's own quota poll run; the
  // two other tabs are not mounted, so they have said nothing.
  assert.ok(counts['remote.ogrefresh.status'] >= 1, 'the panel status poll runs')
  assert.ok(counts['remote.ogrefresh.usage'] >= 1, 'the log page reads the balance')
  assert.equal(counts['remote.nvprobe.status'], undefined, 'the nvidia page is not mounted')
  assert.equal(counts['remote.ogrefresh.ledger'], undefined, 'the usage page is not mounted')

  // Mounting the probe page starts its own poller. (Its tick also reads the
  // ledger for the rate column, so the ledger count is not the usage page's
  // alone from here on — that is exactly why the sweep above is scoped.)
  clickTab(root, 'NVIDIA')
  await settle()
  runtime.assertClean('the nvidia page')
  const afterMount = counts['remote.nvprobe.status']
  assert.ok(afterMount >= 1, 'the probe page polls once on mount')
  flush(); await settle()
  assert.equal(counts['remote.nvprobe.status'], afterMount + 1, 'the mounted page keeps polling')

  // Switching away unmounts it: the cleanup cancels the timer, so stepping
  // the clock produces no further calls — this is the whole guarantee.
  clickTab(root, '日志')
  await settle()
  runtime.assertClean('back on the log page')
  const afterUnmount = counts['remote.nvprobe.status']
  flush(); await settle()
  flush(); await settle()
  assert.equal(counts['remote.nvprobe.status'], afterUnmount, 'an unmounted tab polls nothing')

  // The usage page, on its own: on the log tab nothing reads the ledger, so
  // every one of those calls is its own.
  clickTab(root, '用量')
  await settle()
  runtime.assertClean('the usage page')
  const ledgerMounts = counts['remote.ogrefresh.ledger']
  assert.ok(ledgerMounts >= 1, 'the usage page polls the ledger on mount')
  flush(); await settle()
  assert.equal(counts['remote.ogrefresh.ledger'], ledgerMounts + 1, 'the usage page keeps polling')
  clickTab(root, '日志')
  await settle()
  const ledgerUnmounted = counts['remote.ogrefresh.ledger']
  flush(); await settle()
  flush(); await settle()
  assert.equal(counts['remote.ogrefresh.ledger'], ledgerUnmounted, 'the usage page stops when it unmounts')
})

test('nvidia page: the header probe button really probes, and refresh leaves the header', async () => {
  const counts = {}
  const { runtime, root, flush } = await loadPanel(counts)
  await settle()
  runtime.assertClean('on the log page')

  // Every button that is not a tab selector.
  const buttons = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role !== 'tab') return [node]
    return []
  })

  // The log page's header holds the refresh pair, and no probe.
  assert.ok(buttons().some((b) => includesText(b, '立即刷新')), 'the log page offers refresh')
  assert.ok(!buttons().some((b) => includesText(b, '一键探活')), 'the log page offers no probe')

  // Switching to the NVIDIA page swaps them: the probe takes the slot the
  // refresh pair occupied, and the pair is gone.
  clickTab(root, 'NVIDIA')
  await settle()
  runtime.assertClean('on the nvidia page')
  assert.ok(buttons().some((b) => includesText(b, '一键探活')), 'the header now offers the probe')
  assert.ok(!buttons().some((b) => includesText(b, '立即刷新')), 'refresh is no longer in the header')
  assert.ok(!buttons().some((b) => includesText(b, '取消刷新')), 'nor is cancel')

  // The schedule page starts nothing at all.
  clickTab(root, '刷新')
  await settle()
  runtime.assertClean('on the refresh page')
  assert.ok(!buttons().some((b) => includesText(b, '立即刷新')), 'the schedule page carries no refresh')
  assert.ok(!buttons().some((b) => includesText(b, '一键探活')), 'or probe')

  // And the header button is wired, not decoration: the page publishes its
  // action through a ref, which is exactly the kind of plumbing that fails
  // silently — a click that does nothing looks like a working button.
  clickTab(root, 'NVIDIA')
  await settle()
  const probe = buttons().find((b) => includesText(b, '一键探活'))
  assert.ok(probe, 'the probe button is back in the header')
  assert.equal(probe.props.disabled, false, 'and it is enabled when idle')
  const refreshBefore = counts['remote.nvprobe.refresh'] || 0
  const statusBefore = counts['remote.nvprobe.status'] || 0
  probe.props.onClick()
  await settle()
  assert.equal(counts['remote.nvprobe.refresh'], refreshBefore + 1, 'clicking it probes the route')
  assert.ok(counts['remote.nvprobe.status'] > statusBefore, 'and reads the finished snapshot')
  flush(); await settle()
  runtime.assertClean('after probing')
})

test('polling: a host that stops answering is backed off, then stopped with a retry', async () => {
  const counts = {}
  const { runtime, root, flush, delays } = await loadPanel(counts, (remotes) => {
    remotes['remote.ogrefresh'].status = async () => {
      throw new Error('status: transport failure for /api/ogrefresh/status: HTTP 502')
    }
  })
  await settle()
  runtime.assertClean('the panel with a dead host')
  assert.equal(counts['remote.ogrefresh.status'], 1, 'the first poll happens')

  // Four backed-off retries, then the poll stops: the fifth failure is the
  // one that gives up instead of doubling again.
  for (let round = 0; round < 4; round += 1) { flush(); await settle() }
  assert.equal(counts['remote.ogrefresh.status'], 5, 'four retries, then no more polls')
  assert.deepEqual(delays().filter((ms) => ms < 60_000), [3000, 6000, 12_000, 24_000],
    'each consecutive failure doubles the wait, capped')
  flush(); await settle()
  flush(); await settle()
  assert.equal(counts['remote.ogrefresh.status'], 5, 'the poll is stopped, not merely slowed')

  // The panel says what is wrong and offers the way back in; "idle" is what
  // a dead host used to look like.
  const text = printed(runtime)
  assert.ok(/宿主服务不可用/.test(text), 'the panel names the outage')
  assert.ok(/待命/.test(text) === false, 'it no longer reads as an idle panel')
  const retry = collect(root.output, (node) => {
    if (node.type === 'button' && includesText(node, '重试')) return [node]
    return []
  })[0]
  assert.ok(retry, 'a retry button is offered')
  retry.props.onClick()
  await settle()
  assert.ok(counts['remote.ogrefresh.status'] > 5, 'the retry re-arms the poll')
})

test('polling: a failed quota read is reported, not shown as "no data"', async () => {
  const counts = {}
  const { runtime } = await loadPanel(counts, (remotes) => {
    remotes['remote.ogrefresh'].usage = async () => {
      throw new Error('usage: transport failure for /api/ogrefresh/usage: HTTP 502')
    }
  })
  await settle()
  const text = printed(runtime)
  assert.ok(text.includes('HTTP 502'), 'the failed read says so')
  assert.ok(/暂无数据/.test(text), 'the windows themselves still read as empty')
  // The two states are distinguishable: the error is not laundered into the
  // empty state, which is what "keep the last good snapshot" silently did.
  const rows = collect(runtime.output, (node) => {
    if (node.props && node.props.className === 'ogr-hint' && node.props.title) return [node]
    return []
  })
  assert.ok(rows.length >= 1 && String(rows[0].props.title).includes('HTTP 502'),
    'the error is carried beside the numbers')

  // And a healthy read clears it again.
  const healthy = await loadPanel({})
  await settle()
  assert.ok(!/HTTP 502/.test(printed(healthy.runtime)), 'a good read leaves no error behind')
})

test('usage page: an unreadable ledger is an error, even with a snapshot in hand', async () => {
  const { runtime, root, flush } = await loadPanel({}, (remotes) => {
    let call = 0
    remotes['remote.ogrefresh'].ledger = async () => {
      call += 1
      if (call === 1) {
        // A host that answers once, with an empty ledger.
        return {
          version: 1, hasData: false, day: '2026-12-05',
          grand: { input: 0, output: 0, reasoning: 0, cacheRead: 0, calls: 0, failed: 0 },
          today: { providers: {}, models: [] }, providers: [], days: [], hours: [], models: [],
          last: null, writable: true,
        }
      }
      throw new Error('ledger: transport failure for /api/ogrefresh/ledger: HTTP 404')
    }
  })
  clickTab(root, '用量')
  await settle()
  runtime.assertClean('the usage page')
  assert.ok(/还没有记录/.test(printed(runtime)), 'the first read is genuinely empty')

  // The next read fails while that snapshot is still in hand. This is the
  // case that used to print "you have no records": the empty-state branch
  // ran first, and an outage read as a quiet zero.
  flush(); await settle()
  runtime.assertClean('the usage page after a failed read')
  const failed = printed(runtime)
  assert.ok(/完全退出并重启 DSH/.test(failed), 'the outage is named, with the fix')
  assert.ok(!/还没有记录/.test(failed), 'an outage is not laundered into "no records"')
  assert.ok(!/HTTP 404/.test(failed), 'the raw status line is not printed')
})

test('usage page: a malformed ledger blanks the chart instead of throwing', async () => {
  const { runtime, root } = await loadPanel({}, (remotes) => {
    remotes['remote.ogrefresh'].ledger = async () => ({
      version: 1, hasData: true, day: '2026-12-05',
      grand: { input: 12_400, output: 38_900, reasoning: 5_100, cacheRead: 2_000, calls: 128, failed: 3 },
      today: { providers: { nvidia: { input: 300, output: 700, calls: 6, failed: 1 } }, models: [] },
      providers: [{ id: 'nvidia', calls: 32, input: 3_400, output: 8_900, reasoning: 1_100, failed: 2, tps: 52, avgTtft: 790 }],
      // `days` and `hours` are the fields the page reads without checking;
      // a payload from another version of the host may carry neither.
      days: 'yesterday', hours: 24,
      models: [], last: null, writable: true,
    })
  })
  clickTab(root, '用量')
  await settle()
  runtime.assertClean('the usage page with a malformed ledger')
  const bars = collect(root.output, (node) => {
    if (node.type === 'div' && node.props && node.props.className === 'ogr-chartCol') return [node]
    return []
  })
  assert.equal(bars.length, 14, 'the day chart still draws its padded 14 bars')
  const text = printed(runtime)
  assert.ok(text.includes('按路由'), 'the page still renders its sections')
  assert.doesNotMatch(text, /NaN|undefined|\[object/, 'no placeholder leaks into the text')
})

test('refresh page: a schedule that will not save rolls the optimistic value back', async () => {
  const { runtime, root } = await loadPanel({}, (remotes) => {
    remotes['remote.ogrefresh'].setSchedule = async () => {
      throw new Error('setSchedule: transport failure for /api/ogrefresh/setSchedule: HTTP 500')
    }
  })
  clickTab(root, '刷新')
  await settle()
  runtime.assertClean('the refresh page')
  const auto = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props['aria-label'] === '自动刷新') return [node]
    return []
  })[0]
  assert.ok(auto(), 'the auto-refresh switch is on the page')
  const before = auto().props['aria-checked']
  auto().props.onClick()
  await settle()
  assert.equal(auto().props['aria-checked'], before, 'the failed save is rolled back')
  const text = printed(runtime)
  assert.ok(text.includes('HTTP 500'), 'the failure is reported')
})

test('hybrid page: the combos render with their routes, and the page asks nothing on a timer', async () => {
  const counts = {}
  const { runtime, root, flush } = await loadPanel(counts)
  await settle()
  runtime.assertClean('on the log page')
  // Nothing reads the hybrid namespace before the tab is opened: an unmounted
  // page must not cost the host a request.
  assert.equal(counts['remote.hybpanel.status'], undefined, 'the hybrid page is not mounted')

  clickTab(root, '混合')
  await settle()
  runtime.assertClean('the hybrid page')
  const printedOnce = printed(runtime)

  // What the row carries: the title, the model id the host will expose, the
  // mode, the three-route chain, and the marker on the active combo.
  assert.ok(printedOnce.includes('深度研究'), 'the combo title is printed')
  assert.ok(printedOnce.includes('hybrid/deep-research'), 'the exposed model id is printed')
  assert.ok(printedOnce.includes('规划-执行-复核'), 'the mode is printed')
  assert.ok(printedOnce.includes('planner'), 'the chain names the planner step')
  assert.ok(printedOnce.includes('planner opencode-go/gpt-5'), 'the planner route is printed')
  assert.ok(printedOnce.includes('executor nvidia/m-a @high'), 'the executor route is printed')
  assert.ok(printedOnce.includes('reviewer 未设置'), 'an unset route says so in place')
  assert.ok(printedOnce.includes('当前'), 'the active combo is marked')
  // The host reports hasExecutor/hasReviewer, and the row must not print an
  // unset step as if it were configured.
  assert.ok(printedOnce.includes('executor 未设置'), 'code-plan has no executor route')
  assert.doesNotMatch(printedOnce, /NaN|undefined|\[object/, 'no placeholder leaks')

  // One read on entry, then nothing. Stepping the clock adds no request, which
  // is the whole guarantee: a page that re-read on a timer would look alive
  // while telling the reader nothing new.
  const reads = counts['remote.hybpanel.status']
  assert.ok(reads >= 1, 'the page reads once on mount')
  flush(); await settle()
  flush(); await settle()
  assert.equal(counts['remote.hybpanel.status'], reads, 'a mounted hybrid page polls nothing')

  // And the route catalog is not fetched either until a form opens: it is
  // llm.listModels host-side, and a reader who never opens the form never
  // pays for it.
  assert.equal(counts['remote.hybpanel.routes'], undefined, 'no catalog read on entry')

  // Switching away unmounts it, so a return costs one fresh read rather than
  // a second live timer.
  clickTab(root, '日志')
  await settle()
  flush(); await settle()
  assert.equal(counts['remote.hybpanel.status'], reads, 'an unmounted hybrid page polls nothing')
})

test('hybrid page: the new-combo button sits in the header, and only there', async () => {
  const counts = {}
  const { runtime, root, flush } = await loadPanel(counts)
  await settle()

  // Every button that is not a tab selector.
  const buttons = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role !== 'tab') return [node]
    return []
  })

  assert.ok(!buttons().some((b) => includesText(b, '+ 新建')), 'the log page offers no new-combo button')
  clickTab(root, '混合')
  await settle()
  runtime.assertClean('the hybrid page')
  const before = counts['remote.hybpanel.status']
  const newBtn = buttons().find((b) => includesText(b, '+ 新建'))
  assert.ok(newBtn, 'the header offers the new-combo action')
  // It is the card header's action slot, the same row the probe button uses.
  assert.ok(collect(root.output, (node) => {
    if (node.type === 'div' && node.props && node.props.className === 'ogr-headActions') return [node]
    return []
  }).length === 1, 'exactly one header action row is rendered')
  assert.equal(printed(runtime).includes('附加说明'), false, 'the form is closed before the click')

  // Opening it is pure client state: the same read count, and the form is on
  // screen with the route catalog behind it.
  newBtn.props.onClick()
  await settle()
  runtime.assertClean('after opening the form')
  assert.equal(counts['remote.hybpanel.status'], before, 'opening the form spends no request')
  assert.ok(printed(runtime).includes('附加说明'), 'the form is open')
  assert.ok(printed(runtime).includes('保存'), 'the save button is offered')
  await settle()
  assert.ok(counts['remote.hybpanel.routes'] >= 1, 'the catalog is fetched the first time')

  // The same button closes it, and the caption follows the state.
  const closeBtn = buttons().find((b) => includesText(b, '收起'))
  assert.ok(closeBtn, 'the open form offers a way back')
  closeBtn.props.onClick()
  await settle()
  runtime.assertClean('after closing the form')
  assert.equal(printed(runtime).includes('附加说明'), false, 'the form is closed again')

  // The other pages never grow the button: a header action belongs to the tab
  // it acts on.
  for (const label of ['NVIDIA', '刷新', '用量']) {
    clickTab(root, label)
    await settle()
    assert.ok(!buttons().some((b) => includesText(b, '+ 新建')), `${label} carries no new-combo button`)
  }
  flush(); await settle()
  runtime.assertClean('after visiting every tab')
})

test('hybrid page: saving calls the host positionally, then collapses and refreshes', async () => {
  const counts = {}
  let savedPayload = null
  const { runtime, root, flush } = await loadPanel(counts, (remotes) => {
    remotes['remote.hybpanel'].save = async (profile) => {
      savedPayload = profile
      return { ok: true, profile: { name: profile.name, title: profile.name } }
    }
  })
  await settle()
  clickTab(root, '混合')
  await settle()
  runtime.assertClean('the hybrid page')

  const buttons = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role !== 'tab') return [node]
    return []
  })
  buttons().find((b) => includesText(b, '+ 新建')).props.onClick()
  await settle()
  runtime.assertClean('with the form open')

  // Fill the three fields that decide whether the host accepts the combo: a
  // name and a planner route. Both are plain controlled inputs, so setting
  // the value through the change handler is exactly what a keystroke does.
  const inputs = () => collect(root.output, (node) => {
    if (node.type === 'input' && node.props && typeof node.props.onChange === 'function') return [node]
    return []
  })
  const byLabel = (fragment) => inputs().find((n) => String(n.props['aria-label'] || '').includes(fragment))
  const name = byLabel('组合名')
  assert.ok(name, 'the name field is on the form')
  name.props.onChange({ target: { value: 'my-combo' } })
  await settle()
  const plannerProvider = byLabel('provider')
  assert.ok(plannerProvider, 'the planner provider field is on the form')
  plannerProvider.props.onChange({ target: { value: 'opencode-go' } })
  await settle()
  const plannerModel = byLabel('model')
  assert.ok(plannerModel, 'the planner model field is on the form')
  plannerModel.props.onChange({ target: { value: 'gpt-5' } })
  await settle()
  runtime.assertClean('after typing')

  // The mode radios exist and pick the review mode, which is the one the host
  // refuses without a reviewer.
  const radios = () => collect(root.output, (node) => {
    if (node.type === 'input' && node.props && node.props.type === 'radio') return [node]
    return []
  })
  assert.equal(radios().length, 2, 'the two modes are offered')
  radios()[1].props.onChange()
  await settle()

  const saveBtn = buttons().find((b) => includesText(b, '保存'))
  assert.ok(saveBtn, 'the save button is on the form')
  const readsBefore = counts['remote.hybpanel.status']
  saveBtn.props.onClick()
  await settle()
  runtime.assertClean('after saving')

  assert.equal(counts['remote.hybpanel.save'], 1, 'the host save method is called once')
  // Positional, by the gateway's index mapping: the payload IS the profile,
  // never a wrapper object around it, which the gateway would reject at the
  // host boundary after every client check had already passed.
  const sent = await savedPayload
  assert.ok(sent, 'the payload was captured')
  assert.equal(sent.name, 'my-combo', 'the typed name is sent')
  assert.equal(sent.mode, 'plan-execute-review', 'the picked mode is sent')
  assert.equal(sent.planner.provider, 'opencode-go', 'the planner provider is sent as a field')
  assert.equal(sent.planner.model, 'gpt-5', 'the planner model is sent as a field')
  assert.deepEqual(Object.keys(sent).sort(),
    ['__original', 'description', 'executor', 'instructions', 'mode', 'name', 'planner', 'reviewer', 'title'].sort(),
    'the payload is the profile itself, with the original name for an edit')

  // Success collapses the form and re-reads the list: the host returns the
  // saved row only, so the fresh state comes from a second status read.
  assert.ok(!printed(runtime).includes('附加说明'), 'the form collapses after a save')
  assert.ok(counts['remote.hybpanel.status'] > readsBefore, 'the list is re-read')
  flush(); await settle()
  runtime.assertClean('after the save settles')
})

test('hybrid page: a rejected save is printed on the form, and the draft survives', async () => {
  const { runtime, root } = await loadPanel({}, (remotes) => {
    // Exactly the host's verdict for a duplicate name: the check this page
    // refuses to swallow, because a reader who cannot see it cannot fix it.
    remotes['remote.hybpanel'].save = async () => ({ ok: false, error: '组合名已存在：my-combo' })
  })
  await settle()
  clickTab(root, '混合')
  await settle()
  runtime.assertClean('the hybrid page')

  const buttons = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role !== 'tab') return [node]
    return []
  })
  buttons().find((b) => includesText(b, '修改')).props.onClick()
  await settle()
  runtime.assertClean('editing a row')

  // Type a name that the host will reject, so the failure is a real one.
  const name = collect(root.output, (node) => {
    if (node.type === 'input' && node.props && node.props['aria-label'] === '组合名') return [node]
    return []
  })[0]
  assert.ok(name, 'the name field is on the form')
  name.props.onChange({ target: { value: 'my-combo' } })
  await settle()

  buttons().find((b) => includesText(b, '保存')).props.onClick()
  await settle()
  runtime.assertClean('after the rejected save')

  const text = printed(runtime)
  assert.ok(text.includes('组合名已存在：my-combo'), 'the host error is printed verbatim')
  // The form stays open with the draft in it: closing it would throw away the
  // work the reader just did and hide the thing they have to change.
  assert.ok(text.includes('附加说明'), 'the form stays open')
  assert.ok(text.includes('my-combo') || text.includes('深度研究'), 'a row is still listed')
})

test('hybrid page: delete asks first, and cancelling costs no host call', async () => {
  const counts = {}
  const { runtime, root, flush } = await loadPanel(counts)
  await settle()
  clickTab(root, '混合')
  await settle()
  runtime.assertClean('the hybrid page')
  const buttons = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role !== 'tab') return [node]
    return []
  })

  // First click only arms the confirmation: a deletion must not be one reflex
  // away from losing a combo.
  buttons().find((b) => includesText(b, '删除')).props.onClick()
  await settle()
  runtime.assertClean('armed for deletion')
  assert.equal(counts['remote.hybpanel.remove'], undefined, 'arming costs no host call')
  const armed = printed(runtime)
  assert.ok(armed.includes('确认删除'), 'the row asks the question')
  assert.ok(armed.includes('确认删除 deep-research') || armed.includes('确认删除 code-plan'),
    'the question names the combo')

  // Cancelling closes it and leaves the list alone.
  const cancel = buttons().find((b) => includesText(b, '取消'))
  assert.ok(cancel, 'the confirmation offers a way out')
  const removesBefore = counts['remote.hybpanel.remove']
  cancel.props.onClick()
  await settle()
  flush(); await settle()
  assert.equal(counts['remote.hybpanel.remove'], removesBefore, 'cancelling deletes nothing')
  assert.ok(!printed(runtime).includes('确认删除'), 'the confirmation is gone')

  // Confirming really does call the host, once, and re-reads the list.
  const removes = counts['remote.hybpanel.remove'] || 0
  const rowsBefore = counts['remote.hybpanel.status']
  buttons().find((b) => includesText(b, '删除')).props.onClick()
  await settle()
  buttons().find((b) => includesText(b, '确认删除')).props.onClick()
  await settle()
  runtime.assertClean('after deleting')
  assert.equal(counts['remote.hybpanel.remove'], removes + 1, 'the host remove method is called once')
  assert.ok(counts['remote.hybpanel.status'] > rowsBefore, 'the list is re-read afterwards')
})

test('hybrid page: setting a combo active calls the host with its name', async () => {
  const counts = {}
  const seen = []
  const { runtime, root, flush } = await loadPanel(counts, (remotes) => {
    remotes['remote.hybpanel'].setActive = async (name) => {
      seen.push(name)
      return { ok: true, active: name }
    }
  })
  await settle()
  clickTab(root, '混合')
  await settle()
  runtime.assertClean('the hybrid page')

  const buttons = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role !== 'tab') return [node]
    return []
  })
  // The active combo's own button is disabled: switching to what is already
  // selected is not a thing to offer. Exactly one of the rows offers a live
  // action, and it is the inactive one.
  const all = buttons().filter((b) => includesText(b, '设为当前'))
  assert.equal(all.length, 2, 'both rows carry the action')
  const enabled = all.filter((b) => b.props.disabled !== true)
  assert.equal(enabled.length, 1, 'only the inactive row enables it')
  const setter = enabled[0]
  setter.props.onClick()
  await settle()
  flush(); await settle()
  runtime.assertClean('after switching')

  assert.deepEqual(seen, ['code-plan'], 'the host is told which combo to activate')
  assert.ok(counts['remote.hybpanel.status'] >= 2, 'the list is re-read afterwards')
})

test('hybrid page: the two flags call the host with both booleans, positionally', async () => {
  const counts = {}
  const seen = []
  const { runtime, root, flush } = await loadPanel(counts, (remotes) => {
    remotes['remote.hybpanel'].setFlags = async (injectPrompt, exposeTool) => {
      seen.push([injectPrompt, exposeTool])
      return { ok: true, injectPrompt, exposeTool }
    }
  })
  await settle()
  clickTab(root, '混合')
  await settle()
  runtime.assertClean('the hybrid page')

  const switches = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role === 'switch') return [node]
    return []
  })
  assert.ok(switches().length >= 2, 'both flags are on the page')
  const inject = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role === 'switch'
      && node.props['aria-label'] === '注入协议到系统提示') return [node]
    return []
  })[0]
  assert.ok(inject(), 'the injection flag is labelled')

  const before = inject().props['aria-checked']
  inject().props.onClick()
  await settle()
  flush(); await settle()
  runtime.assertClean('after flipping the flag')

  assert.equal(seen.length, 1, 'the host is called once')
  assert.deepEqual(seen[0], [false, false],
    'both booleans go over positionally, in the gateway\'s order')
  // The host answered with its own values, so the switch agrees with it.
  assert.equal(inject().props['aria-checked'], !before, 'the switch follows the host\'s answer')

  // A refusal rolls the optimistic value back rather than leaving a control
  // that says one thing while the host does another.
  seen.length = 0
  const failing = await loadPanel({}, (remotes) => {
    remotes['remote.hybpanel'].setFlags = async () => ({ ok: false, error: '无法写入组合状态文件' })
  })
  await failing.runtime.assertClean('the failing panel')
  clickTab(failing.root, '混合')
  await settle()
  failing.runtime.assertClean('the failing hybrid page')
  const failSwitch = collect(failing.runtime.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role === 'switch'
      && node.props['aria-label'] === '注入协议到系统提示') return [node]
    return []
  })[0]
  const held = failSwitch.props['aria-checked']
  failSwitch.props.onClick()
  await settle()
  assert.equal(failSwitch.props['aria-checked'], held, 'the refused flip is rolled back')
  const failed = printed(failing.runtime)
  assert.ok(failed.includes('无法写入组合状态文件'), 'the failure is reported')
  flush(); await settle()
})

test('usage page: a ledger holding only hybrid rows still renders every section', async () => {
  const { runtime, root, flush } = await loadPanel({}, (remotes) => {
    remotes['remote.ogrefresh'].ledger = async () => ({
      version: 1, hasData: true, day: '2026-12-05',
      grand: { input: 4_000, output: 9_000, reasoning: 0, cacheRead: 0, calls: 24, failed: 0 },
      today: { providers: { hybrid: { input: 1_000, output: 2_000, calls: 6, failed: 0 } }, models: [] },
      // Only the hybrid route has rows: the other two are absent, not zero.
      providers: [
        { id: 'hybrid', calls: 24, input: 4_000, output: 9_000, reasoning: 0, failed: 0, tps: 41, avgTtft: 610 },
      ],
      days: [{ day: '2026-12-05', total: 13_000, providers: { hybrid: { input: 4_000, output: 9_000, calls: 24, failed: 0 } }, models: [] }],
      hours: Array.from({ length: 24 }, (_, hour) => ({
        day: '2026-12-05', hour, total: hour === 9 ? 1_500 : 0,
        providers: hour === 9 ? { hybrid: { input: 500, output: 1_000, calls: 3 } } : {},
      })),
      models: [
        { id: 'hybrid::deep-research', provider: 'hybrid', model: 'deep-research', calls: 24, input: 4_000, output: 9_000, reasoning: 0, failed: 0, tps: 41, avgTtft: 610, lastAt: Date.now() },
      ],
      last: { at: Date.now(), provider: 'hybrid', model: 'deep-research', ok: true, input: 300, output: 700, ttftMs: 590, tps: 41 },
      writable: true,
    })
  })
  clickTab(root, '用量')
  await settle()
  runtime.assertClean('the usage page with only hybrid rows')
  const text = printed(runtime)

  // All three routes are named, and the hybrid card carries its own note
  // about double counting. An empty route reads as "you have one but have not
  // used it", which is a different fact from "the page does not know it".
  for (const fragment of ['OpenCode Go', 'NVIDIA', '混合组合', '按路由', '按模型']) {
    assert.ok(text.includes(fragment), `the page prints "${fragment}"`)
  }
  assert.ok(text.includes('hybrid/deep-research') === false, 'the model table lists the combo name, not the id')
  assert.ok(text.includes('deep-research'), 'the per-model table names the combo')
  assert.ok(/组合调用记在/.test(text), 'the hybrid card explains its own counting')
  // The chart still draws: a hybrid-only ledger is not an empty one.
  const bars = collect(root.output, (node) => {
    if (node.type === 'div' && node.props && node.props.className === 'ogr-chartCol') return [node]
    return []
  })
  assert.equal(bars.length, 14, 'the day chart still draws its padded 14 bars')
  assert.doesNotMatch(text, /NaN|undefined|\[object/, 'no placeholder leaks into the text')
  flush(); await settle()
  runtime.assertClean('after the poller ticks once more')
})

test('usage page: a route the ledger knows but this build does not keeps its raw id', async () => {
  // A newer host may report a fourth route. The cards are derived from the
  // ledger's rows, so it must appear — under its own id, because there is no
  // copy for a route this dictionary has never heard of.
  const { runtime, root } = await loadPanel({}, (remotes) => {
    remotes['remote.ogrefresh'].ledger = async () => ({
      version: 1, hasData: true, day: '2026-12-05',
      grand: { input: 0, output: 0, reasoning: 0, cacheRead: 0, calls: 5, failed: 0 },
      today: { providers: {}, models: [] },
      providers: [
        { id: 'opencode-go', calls: 5, input: 0, output: 0, reasoning: 0, failed: 0, tps: null, avgTtft: null },
        { id: 'some-other-route', calls: 2, input: 0, output: 0, reasoning: 0, failed: 0, tps: null, avgTtft: null },
      ],
      days: [], hours: [], models: [], last: null, writable: true,
    })
  })
  clickTab(root, '用量')
  await settle()
  runtime.assertClean('the usage page with an unknown route')
  const text = printed(runtime)
  assert.ok(text.includes('some-other-route'), 'the unknown route id is printed as itself')
  assert.ok(text.includes('OpenCode Go'), 'and the known one is still named')
  assert.doesNotMatch(text, /NaN|undefined|\[object/, 'no placeholder leaks')
})

test('hybrid page: a host without the namespace names the gap, not an empty list', async () => {
  const counts = {}
  const { runtime, root } = await loadPanel(counts, (remotes) => {
    // Exactly a stale route table: the client method is mounted, the host
    // method is not, so every call is a transport 404.
    remotes['remote.hybpanel'].status = async () => {
      throw new Error('client api: hybpanel/status failed: transport failure for /api/hybpanel/status: HTTP 404')
    }
  })
  await settle()
  clickTab(root, '混合')
  await settle()
  runtime.assertClean('the hybrid page with a stale host')
  const text = printed(runtime)
  assert.ok(/混合组合暂不可用/.test(text), 'the outage is named in words')
  assert.ok(/完全退出并重启 DSH/.test(text), 'and the way back in is named too')
  assert.ok(!/还没有组合/.test(text), 'an outage is not laundered into "no combos yet"')
  assert.ok(!/HTTP 404/.test(text), 'the raw status line is not printed')
})