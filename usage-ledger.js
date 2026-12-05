/**
 * Local usage ledger for the two routes this plugin owns.
 *
 * Counts the requests this machine actually sent through the `opencode-go`
 * and `nvidia` routes — not the subscription balance, which is the `/usage`
 * endpoint's job — and keeps the per-model speed history the NVIDIA table
 * marks itself with.
 *
 * Why a ledger at all: both routes are ordinary pi-ai providers, so the only
 * honest source of token counts and timing is the `llm/stream` waterfall,
 * which wraps every streaming call. Recording there adds no request: the
 * usage frame the provider already sends is the number, and the chunk
 * arrivals are the clock. A probe never enters this ledger, so the numbers
 * on the usage page are real conversation traffic and nothing else.
 *
 * Speed is measured the way `dsh-our-free-model` had to learn it — inside the
 * decode window only (first frame to finish), never across the first-token
 * wait, and never as a mean of per-call rates. One 1 ms window would
 * otherwise publish tens of thousands of tok/s and drag a whole card with it
 * (that plugin logged 63 000 tok/s carrying a card to 2 493). A window too
 * short to time, or too fast to be real, is dropped rather than averaged in.
 *
 * Host-side only: `index.js` imports this module. The browser half receives
 * plain snapshots over the Remote boundary and never touches the filesystem.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const VERSION = 1
/** Bounded ring of per-call samples; the panel reads the tail. */
const MAX_SAMPLES = 400
/** Daily buckets kept; older days are pruned on write. */
const MAX_DAYS = 120
/** Days of hourly buckets kept; the chart only ever draws one of them. */
const MAX_HOUR_DAYS = 2

/**
 * Two bounds on what counts as a measurable decode window.
 *
 * `MIN_DECODE_MS`: a window this short cannot be timed at all — the frames
 * were almost certainly coalesced in transit, not decoded one by one.
 * `MAX_CREDIBLE_TPS`: sustained output on these routes runs at tens of tok/s,
 * so anything above this is an artifact, not a fast model.
 */
const MIN_DECODE_MS = 250
const MAX_CREDIBLE_TPS = 250

const emptyRow = () => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  calls: 0,
  failed: 0,
  ttftMs: 0,
  ttftSamples: 0,
  decodeMs: 0,
  decodeTokens: 0,
  lastAt: 0,
})

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)

/** Local calendar day. A day key must be the reader's day, not UTC's. */
function dayKey(at = Date.now()) {
  const d = new Date(at)
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/** Local hour bucket: `<day>T<hh>`. Only the last two days are kept. */
function hourKeyOf(at) {
  const h = String(new Date(at).getHours()).padStart(2, '0')
  return `${dayKey(at)}T${h}`
}

/**
 * Classify one completed call's decode window.
 * @returns {{measurable: boolean, decodeMs: number, tps: number|null}}
 */
export function decodeWindow(decodeMs, tokens, ok) {
  const ms = Number.isFinite(decodeMs) && decodeMs > 0 ? decodeMs : 0
  const count = Number.isFinite(tokens) ? tokens : 0
  if (ok !== true || count <= 0 || ms < MIN_DECODE_MS) {
    return { measurable: false, decodeMs: 0, tps: null }
  }
  const tps = (count / ms) * 1000
  if (!Number.isFinite(tps) || tps > MAX_CREDIBLE_TPS) {
    return { measurable: false, decodeMs: 0, tps: null }
  }
  return { measurable: true, decodeMs: ms, tps: Math.round(tps) }
}

/** Weighted rate from accumulated totals; null when nothing was measurable. */
function rateOf(row) {
  const tps = row.decodeMs > 0 && row.decodeTokens > 0
    ? row.decodeTokens / (row.decodeMs / 1000)
    : null
  return tps === null ? null : Math.round(tps)
}

const avgOf = (row) => (row.ttftSamples > 0 ? Math.round(row.ttftMs / row.ttftSamples) : null)

function readRow(value) {
  const base = emptyRow()
  if (!value || typeof value !== 'object') return base
  for (const key of Object.keys(base)) {
    if (Number.isFinite(Number(value[key]))) base[key] = Number(value[key])
  }
  return base
}

/**
 * @param {{file?: string, now?: () => number}} [options]
 */
export function createUsageLedger(options = {}) {
  const state = {
    v: VERSION,
    days: {},
    hours: {},
    models: {},
    samples: [],
  }

  const file = options.file || ''
  let writeTimer = null
  let broken = false
  let dirty = false

  function load() {
    if (!file) return
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return
      if (parsed.days && typeof parsed.days === 'object') state.days = parsed.days
      if (parsed.hours && typeof parsed.hours === 'object') state.hours = parsed.hours
      if (parsed.models && typeof parsed.models === 'object') state.models = parsed.models
      if (Array.isArray(parsed.samples)) state.samples = parsed.samples.slice(-MAX_SAMPLES)
    } catch {
      // Absent or unreadable is the normal first run; a corrupt file starts a
      // fresh ledger rather than failing the hook that called us.
    }
  }

  function flush() {
    if (!file || broken || !dirty) return
    dirty = false
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(state), 'utf8')
      renameSync(tmp, file)
    } catch {
      // A ledger that cannot be written is still a ledger: the in-memory
      // totals drive this session's page and the next run starts clean.
      broken = true
    }
  }

  function scheduleFlush() {
    if (!file || broken || writeTimer) return
    writeTimer = setTimeout(() => {
      writeTimer = null
      flush()
    }, 400)
    // A pending write must not hold the process open at shutdown.
    if (typeof writeTimer.unref === 'function') writeTimer.unref()
  }

  load()

  /**
   * Fold one completed call into the ledger.
   *
   * Never throws: this runs inside the `llm/stream` wrapper's cleanup, where
   * an exception would take the caller's stream with it.
   *
   * @param {{
   *   provider: string, model: string, ok: boolean,
   *   input?: number, output?: number, reasoning?: number, cacheRead?: number,
   *   ttftMs?: number, decodeMs?: number, decodeTokens?: number,
   * }} entry
   */
  function record(entry) {
    try {
      const provider = String(entry?.provider ?? '')
      const model = String(entry?.model ?? '')
      if (!provider || !model) return
      const at = Number.isFinite(Number(entry?.at)) ? Number(entry.at) : Date.now()
      const ok = entry?.ok === true
      const input = num(entry?.input)
      const output = num(entry?.output)
      const reasoning = num(entry?.reasoning)
      const cacheRead = num(entry?.cacheRead)
      const ttftMs = ok && Number.isFinite(Number(entry?.ttftMs)) && Number(entry.ttftMs) >= 0
        ? Number(entry.ttftMs)
        : null
      const measured = decodeWindow(num(entry?.decodeMs), num(entry?.decodeTokens), ok)

      const day = dayKey(at)
      const bucket = state.days[day] ?? { total: 0, providers: {}, models: {} }
      const dayProvider = readRow(bucket.providers[provider])
      const dayModel = readRow(bucket.models[`${provider}::${model}`])
      const lifetime = readRow(state.models[`${provider}::${model}`])

      // The hour bucket carries only what the bar chart draws: total tokens and
      // the per-route split behind its tooltip. Model rows belong to the day
      // and lifetime tables, not here — 24 buckets a day would otherwise
      // duplicate the whole model dimension.
      const hourKey = hourKeyOf(at)
      const hourBucket = state.hours[hourKey] ?? { total: 0, providers: {} }
      const hourProvider = readRow(hourBucket.providers[provider])

      for (const row of [dayProvider, dayModel, lifetime]) {
        row.input += input
        row.output += output
        row.reasoning += reasoning
        row.cacheRead += cacheRead
        row.calls += 1
        row.failed += ok ? 0 : 1
        row.decodeMs += measured.decodeMs
        row.decodeTokens += measured.measurable ? num(entry?.decodeTokens) : 0
        if (ttftMs !== null) {
          row.ttftMs += ttftMs
          row.ttftSamples += 1
        }
        row.lastAt = at
      }

      hourProvider.input += input
      hourProvider.output += output
      hourProvider.calls += 1
      hourProvider.failed += ok ? 0 : 1

      bucket.providers[provider] = dayProvider
      bucket.models[`${provider}::${model}`] = dayModel
      bucket.total = (num(bucket.total) + input + output)
      state.days[day] = bucket
      hourBucket.providers[provider] = hourProvider
      hourBucket.total = (num(hourBucket.total) + input + output)
      state.hours[hourKey] = hourBucket
      state.models[`${provider}::${model}`] = lifetime

      state.samples.push({
        at,
        provider,
        model,
        ok,
        input,
        output,
        ttftMs: ttftMs === null ? null : Math.round(ttftMs),
        tps: measured.tps,
      })
      if (state.samples.length > MAX_SAMPLES) state.samples.splice(0, state.samples.length - MAX_SAMPLES)

      prune()
      dirty = true
      scheduleFlush()
    } catch {
      // Recording is best-effort by contract; see the doc comment above.
    }
  }

  function prune() {
    const keys = Object.keys(state.days).sort()
    if (keys.length > MAX_DAYS) {
      for (const key of keys.slice(0, keys.length - MAX_DAYS)) delete state.days[key]
    }
    // Hour buckets exist only to draw one day's 24 bars, so yesterday is
    // already history. Two days leaves room for a reader on the far side of
    // midnight without the file growing a month of hours.
    const hourDays = [...new Set(Object.keys(state.hours).map((key) => key.slice(0, 10)))].sort()
    if (hourDays.length > MAX_HOUR_DAYS) {
      const dropped = new Set(hourDays.slice(0, hourDays.length - MAX_HOUR_DAYS))
      for (const key of Object.keys(state.hours)) {
        if (dropped.has(key.slice(0, 10))) delete state.hours[key]
      }
    }
  }

  /** Everything the usage page needs, in one plain-object snapshot. */
  function snapshot() {
    const today = dayKey()
    const todayBucket = state.days[today]
    const grand = emptyRow()
    /** Combined decode totals, so a single rate can be weighted across both
     *  routes rather than picking one of them. */
    const decode = { ms: 0, tokens: 0 }
    const providers = new Map()
    const models = []

    for (const [id, row] of Object.entries(state.models)) {
      const value = readRow(row)
      grand.input += value.input
      grand.output += value.output
      grand.reasoning += value.reasoning
      grand.cacheRead += value.cacheRead
      grand.calls += value.calls
      grand.failed += value.failed
      const [provider, ...rest] = id.split('::')
      const model = rest.join('::')
      models.push({
        id,
        provider,
        model,
        calls: value.calls,
        input: value.input,
        output: value.output,
        reasoning: value.reasoning,
        failed: value.failed,
        tps: rateOf(value),
        avgTtft: avgOf(value),
        lastAt: value.lastAt,
      })
      const agg = providers.get(provider) ?? emptyRow()
      agg.input += value.input
      agg.output += value.output
      agg.reasoning += value.reasoning
      agg.cacheRead += value.cacheRead
      agg.calls += value.calls
      agg.failed += value.failed
      agg.decodeMs += value.decodeMs
      agg.decodeTokens += value.decodeTokens
      agg.ttftMs += value.ttftMs
      agg.ttftSamples += value.ttftSamples
      providers.set(provider, agg)
      decode.ms += value.decodeMs
      decode.tokens += value.decodeTokens
    }

    models.sort((a, b) => (b.input + b.output) - (a.input + a.output))

    const days = Object.keys(state.days)
      .sort()
      .map((day) => {
        const bucket = state.days[day] ?? {}
        const byProvider = {}
        for (const [provider, row] of Object.entries(bucket.providers ?? {})) {
          const value = readRow(row)
          byProvider[provider] = {
            input: value.input,
            output: value.output,
            calls: value.calls,
            failed: value.failed,
          }
        }
        const byModel = []
        for (const [id, row] of Object.entries(bucket.models ?? {})) {
          const value = readRow(row)
          byModel.push({
            id,
            provider: id.split('::')[0],
            model: id.slice(id.indexOf('::') + 2),
            input: value.input,
            output: value.output,
            calls: value.calls,
            failed: value.failed,
            tps: rateOf(value),
            avgTtft: avgOf(value),
          })
        }
        byModel.sort((a, b) => (b.input + b.output) - (a.input + a.output))
        return { day, total: num(bucket.total), providers: byProvider, models: byModel }
      })

    const todayModels = days.find((d) => d.day === today)?.models ?? []
    const todayByProvider = days.find((d) => d.day === today)?.providers ?? {}

    const providerList = [...providers.entries()].map(([id, value]) => ({
      id,
      calls: value.calls,
      input: value.input,
      output: value.output,
      reasoning: value.reasoning,
      failed: value.failed,
      tps: rateOf(value),
      avgTtft: avgOf(value),
    }))
    providerList.sort((a, b) => b.calls - a.calls)

    const last = state.samples.length > 0 ? state.samples[state.samples.length - 1] : null

    /**
     * The 24 bars of the "hour" view. The day shown is the latest one that has
     * hourly buckets — normally today, but yesterday for a reader who opens
     * the page before the first call of a new day.
     */
    const hourDays = [...new Set(Object.keys(state.hours).map((key) => key.slice(0, 10)))].sort()
    const hourDay = hourDays.length > 0 ? hourDays[hourDays.length - 1] : today
    const hours = Array.from({ length: 24 }, (_, hour) => {
      const bucket = state.hours[`${hourDay}T${String(hour).padStart(2, '0')}`]
      const providers = {}
      for (const [id, row] of Object.entries(bucket?.providers ?? {})) {
        const value = readRow(row)
        providers[id] = { input: value.input, output: value.output, calls: value.calls }
      }
      return { day: hourDay, hour, total: num(bucket?.total), providers }
    })

    return {
      version: VERSION,
      hasData: grand.calls > 0,
      day: today,
      hours,
      grand: {
        input: grand.input,
        output: grand.output,
        reasoning: grand.reasoning,
        cacheRead: grand.cacheRead,
        calls: grand.calls,
        failed: grand.failed,
        tps: decode.ms > 0 && decode.tokens > 0
          ? Math.round(decode.tokens / (decode.ms / 1000))
          : null,
      },
      today: { providers: todayByProvider, models: todayModels },
      providers: providerList,
      days,
      models,
      last,
      writable: !!file && !broken,
    }
  }

  return {
    record,
    snapshot,
    flush,
    decodeWindow,
    /** Historical weighted rate for one model, for the NVIDIA table's column. */
    speedOf(provider, model) {
      const row = readRow(state.models[`${provider}::${model}`])
      const tps = rateOf(row)
      if (tps === null) return null
      return { tps, calls: row.calls, avgTtft: avgOf(row) }
    },
    dispose() {
      if (writeTimer) clearTimeout(writeTimer)
      writeTimer = null
      flush()
    },
  }
}

export default createUsageLedger