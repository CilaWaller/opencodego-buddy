import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Keys the two locale objects define. Both must stay complete: a missing key
 * renders as nothing at all, which reads as "the page forgot this line"
 * rather than as an error.
 */
function localeKeys(objectName) {
  const start = client.indexOf(`const ${objectName} = {`)
  assert.ok(start > 0, `${objectName} exists`)
  // Walk to the matching close brace so nested arrays/objects are skipped.
  let depth = 0
  let end = start
  for (let i = client.indexOf('{', start); i < client.length; i += 1) {
    if (client[i] === '{') depth += 1
    else if (client[i] === '}') {
      depth -= 1
      if (depth === 0) { end = i; break }
    }
  }
  const body = client.slice(start, end)
  return new Set([...body.matchAll(/^\s{6}([A-Za-z][A-Za-z0-9_]*):/gm)].map((m) => m[1]))
}

const ZH_KEYS = localeKeys('ZH')
const EN_KEYS = localeKeys('EN')

test('i18n: both locales define the same keys', () => {
  const missingInEn = [...ZH_KEYS].filter((k) => !EN_KEYS.has(k)).sort()
  const missingInZh = [...EN_KEYS].filter((k) => !ZH_KEYS.has(k)).sort()
  assert.deepEqual(missingInEn, [], `EN is missing: ${missingInEn.join(', ')}`)
  assert.deepEqual(missingInZh, [], `ZH is missing: ${missingInZh.join(', ')}`)
})

test('i18n: every key the pages read is defined in both locales', () => {
  const used = new Set([...client.matchAll(/\bT\.([A-Za-z][A-Za-z0-9_]*)/g)].map((m) => m[1]))
  const missing = [...used].filter((k) => !ZH_KEYS.has(k) || !EN_KEYS.has(k)).sort()
  assert.deepEqual(missing, [], `undefined locale keys: ${missing.join(', ')}`)
})

test('i18n: the new usage and speed keys exist', () => {
  for (const key of ['tabUsage', 'usageScope', 'usageRouteOg', 'usageRouteNv', 'usageColTps',
    'usageStatTps', 'usageStatTtft', 'usageChartTitle', 'usageModelTitle', 'nvColSpeed',
    'nvSpeedTip', 'quotaSectionTitle', 'usageEmpty', 'usageNone', 'usageTipTps',
    'usageChartHour', 'usageChartDay', 'usageChartWeek', 'usageChartRangeHour',
    'usageChartRangeDay', 'usageChartRangeWeek', 'usageChartHint', 'usageUnavailable']) {
    assert.ok(ZH_KEYS.has(key), `ZH defines ${key}`)
    assert.ok(EN_KEYS.has(key), `EN defines ${key}`)
  }
  // The failure card was removed from the stat grid on purpose.
  assert.ok(!ZH_KEYS.has('usageStatFail'), 'the failed-today card is gone')
})

test('i18n: locale files carry the plugin-list copy', () => {
  for (const lang of ['zh', 'en']) {
    const json = JSON.parse(readFileSync(new URL(`../locale/${lang}.json`, import.meta.url), 'utf8'))
    assert.equal(typeof json.meta?.title, 'string', `locale/${lang}.json has meta.title`)
    assert.equal(typeof json.meta?.description, 'string', `locale/${lang}.json has meta.description`)
    // The listing copy must name the four pages, or it describes the old panel.
    for (const word of (lang === 'zh' ? ['日志', 'NVIDIA', '用量'] : ['Log', 'NVIDIA', 'Usage'])) {
      assert.ok(json.meta.description.includes(word), `locale/${lang}.json mentions ${word}`)
    }
  }
})

// ── styles referenced vs defined ─────────────────────────────────────────

const cssBlock = (() => {
  const start = client.indexOf('const css = `')
  assert.ok(start > 0, 'the style block exists')
  return client.slice(start, client.indexOf('`', start + 13))
})()

test('css: every ogr-* class the pages use is defined in the style block', () => {
  const defined = new Set([...cssBlock.matchAll(/\.(ogr-[A-Za-z0-9_-]+)/g)].map((m) => m[1]))
  // Data-tone selectors are attributes, not classes; they are checked below.
  const used = new Set([...client.matchAll(/className: '(ogr-[A-Za-z0-9_-]+)'/g)].map((m) => m[1]))
  const missing = [...used].filter((k) => !defined.has(k)).sort()
  assert.deepEqual(missing, [], `classes used but never styled: ${missing.join(', ')}`)
})

test('css: the bar chart is styled, and the calendar is gone', () => {
  for (const cls of ['ogr-seg', 'ogr-segBtn', 'ogr-chart', 'ogr-chartCol', 'ogr-chartTrack',
    'ogr-chartFill', 'ogr-chartLabel']) {
    assert.ok(cssBlock.includes(`.${cls}`), `.${cls} is defined`)
  }
  assert.doesNotMatch(cssBlock, /ogr-heat/, 'no calendar rules remain')
  assert.doesNotMatch(client, /monthCells|HeatLegend/, 'no calendar components remain')
})