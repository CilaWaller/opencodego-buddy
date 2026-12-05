import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// ── tab structure ────────────────────────────────────────────────────────

test('pages: four tabs, in the order of use', () => {
  const ids = [...client.matchAll(/\{ id: '(\w+)', label: T\.(\w+) \}/g)].map((m) => m[1])
  assert.deepEqual(ids, ['log', 'nvidia', 'refresh', 'usage'])
})

test('pages: the log page opens first', () => {
  assert.match(client, /useState\('log'\)/)
})

test('pages: no tab ids survive from the old five-tab layout', () => {
  assert.deepEqual([...client.matchAll(/\{ id: '(\w+)', label:/g)].map((m) => m[1]),
    ['log', 'nvidia', 'refresh', 'usage'])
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

test('usage page: both routes are named before any number', () => {
  assert.match(client, /T\.usageRouteOg/)
  assert.match(client, /T\.usageRouteNv/)
  assert.match(client, /const routeCards = \[ROUTE_OG, NV_ROUTE\]\.map/)
})

test('usage page: the ledger method is the only data source', () => {
  assert.match(client, /apiOf\(\)\.ledger\(\)/)
  // Nothing on this page may reach an upstream: the note says so in words.
  assert.match(client, /T\.usageScope/)
})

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