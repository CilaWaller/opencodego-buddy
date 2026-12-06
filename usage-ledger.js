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
 *
 * Everything read back from disk is untrusted input: a hand-edited file, a
 * file written by a different version of this module, or a truncated one must
 * never be able to inject a negative token count or crash a bucket. So
 * `load()` gates on version and size, then normalizes every bucket to the
 * full shape, clamping counts on the way in.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const VERSION = 1
/** Bounded ring of per-call samples; the snapshot publishes only the tail. */
const MAX_SAMPLES = 400
/** Daily buckets kept; older days are pruned on write and on load. */
const MAX_DAYS = 120
/** Days of hourly buckets kept; the chart only ever draws one of them. */
const MAX_HOUR_DAYS = 2

/**
 * Upper bound on what we will parse back from disk, sized by the largest
 * ledger this module can legitimately write: 120 days × (2 routes + ~20
 * models) of rows is on the order of 600 KB, plus a 400-sample ring. A file
 * past 2 MB is not a ledger that grew — it is a corrupt or foreign one, and
 * parsing it would spend the whole heap on garbage.
 */
const MAX_BYTES = 2_000_000
/**
 * Consecutive write failures tolerated before this mount stops writing.
 * Why three: one EACCES (an editor holding the file open) or ENOSPC (a full
 * disk) clears on its own, and `dirty` survives the failure so the next
 * record retries. Three in a row means this disk is not going to take the
 * write, and hammering it on every call would tax the stream cleanup path.
 */
const MAX_WRITE_FAILURES = 3
/**
 * Coalescing window before a write hits the disk. Why 400 ms: one long agent
 * turn emits many calls, and they belong in one write rather than a write
 * each — yet short enough that a `dispose()` in the same second still catches
 * the last burst via its own flush.
 */
const FLUSH_DELAY_MS = 400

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

/** A day key as `dayKey()` writes it: `YYYY-MM-DD`, nothing else. */
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/
/** An hour bucket key: the day, a `T`, and the zero-padded local hour. */
const HOUR_KEY = /^\d{4}-\d{2}-\d{2}T\d{2}$/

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

/**
 * Read a count: non-numbers and negative numbers both become 0.
 *
 * Used on both sides of the disk. Entry values that are negative (a provider
 * bug reporting a negative usage frame) and rows a hand edited to a negative
 * count must not be able to make a total smaller than zero, so the clamp
 * lives here rather than at each call site.
 */
const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

const plainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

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

/**
 * One counter row, read from anywhere.
 *
 * Only genuine numbers are copied across: `Number(true) === 1` and
 * `Number("7") === 7` are both ways a hand-edited file puts fiction in, and a
 * negative count is clamped to zero so an edited row cannot subtract from a
 * real total.
 */
function readRow(value) {
  const base = emptyRow()
  if (!plainObject(value)) return base
  for (const key of Object.keys(base)) {
    const n = value[key]
    if (typeof n === 'number' && Number.isFinite(n)) base[key] = n < 0 ? 0 : n
  }
  return base
}

/**
 * One sample from the ring, or null when it is not a sample.
 *
 * A sample that cannot be placed on a timeline (no usable `at`) is dropped
 * rather than kept as a zero: it draws nothing and adds no information.
 */
function readSample(value) {
  if (!plainObject(value)) return null
  const provider = value.provider
  const model = value.model
  if (typeof provider !== 'string' || provider === '') return null
  if (typeof model !== 'string' || model === '') return null
  const at = Number(value.at)
  if (!Number.isFinite(at) || at <= 0) return null
  return {
    at,
    provider,
    model,
    ok: value.ok === true,
    input: num(value.input),
    output: num(value.output),
    ttftMs: value.ttftMs == null ? null : num(value.ttftMs),
    tps: value.tps == null ? null : num(value.tps),
  }
}

function readDayBucket(value) {
  const bucket = { total: num(value?.total), providers: {}, models: {} }
  if (plainObject(value?.providers)) {
    for (const [id, row] of Object.entries(value.providers)) {
      if (id) bucket.providers[id] = readRow(row)
    }
  }
  if (plainObject(value?.models)) {
    for (const [id, row] of Object.entries(value.models)) {
      if (id) bucket.models[id] = readRow(row)
    }
  }
  return bucket
}

function readHourBucket(value) {
  const bucket = { total: num(value?.total), providers: {} }
  if (plainObject(value?.providers)) {
    for (const [id, row] of Object.entries(value.providers)) {
      if (id) bucket.providers[id] = readRow(row)
    }
  }
  return bucket
}

function readDays(value) {
  const out = {}
  if (!plainObject(value)) return out
  for (const [key, bucket] of Object.entries(value)) {
    // Prune compares day keys with string order, which only means what we
    // want if every key is the shape `dayKey()` writes. Anything else is not
    // a day this module ever made, so it does not come in.
    if (!DAY_KEY.test(key)) continue
    out[key] = readDayBucket(bucket)
  }
  return out
}

function readHours(value) {
  const out = {}
  if (!plainObject(value)) return out
  for (const [key, bucket] of Object.entries(value)) {
    if (!HOUR_KEY.test(key)) continue
    out[key] = readHourBucket(bucket)
  }
  return out
}

function readModels(value) {
  const out = {}
  if (!plainObject(value)) return out
  for (const [id, row] of Object.entries(value)) {
    if (id) out[id] = readRow(row)
  }
  return out
}

function readSamples(value) {
  const kept = []
  if (!Array.isArray(value)) return kept
  for (const item of value) {
    const sample = readSample(item)
    if (sample) kept.push(sample)
    if (kept.length > MAX_SAMPLES) kept.splice(0, kept.length - MAX_SAMPLES)
  }
  return kept
}

/**
 * @param {{file?: string, now?: () => number}} [options]
 *   `now` injects the clock: day and hour bucketing follows it, and
 *   `record()` and `snapshot()` default to it when no explicit time is given.
 *   A test can therefore place calls on both sides of midnight deterministically.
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
  const now = typeof options.now === 'function' ? options.now : Date.now
  let writeTimer = null
  let writeFailures = 0
  let writeTripped = false
  let recordFailures = 0
  let dirty = false
  let disposed = false

  const tmpName = () => `${file}.${process.pid}.tmp`

  /** Remove temp files a dead run left behind; ours can only be from a crash. */
  function sweepTmp() {
    // The fixed `${file}.tmp` name this module used before every instance got
    // its own pid is exactly how two windows overwrote each other's partial
    // write: the loser's file was renamed by the winner. Swept at load so it
    // cannot be mistaken for a ledger; pid-suffixed ones are per-instance and
    // only this pid can still be writing.
    for (const stale of [`${file}.tmp`, tmpName()]) {
      try { rmSync(stale, { force: true }) } catch { /* never there */ }
    }
  }

  function load() {
    if (!file) return
    // Swept whether or not the ledger file itself is there: a temp file left
    // by a dead run is litter even on the first run of a fresh install, and
    // waiting until a parse succeeds would leave exactly that behind.
    sweepTmp()
    let parsed = null
    try {
      const text = readFileSync(file, 'utf8')
      if (text.length > MAX_BYTES) return
      parsed = JSON.parse(text)
    } catch {
      // Absent or unreadable is the normal first run; a corrupt file starts a
      // fresh ledger rather than failing the hook that called us.
    }
    if (!plainObject(parsed)) return
    // Version gate, same as the other state files in this package: a shape
    // that is compatible but whose meaning changed (a redefined counter) is
    // discarded whole rather than half-trusted, because half-trusting it
    // silently corrupts the totals it looks most confident about.
    if (Number(parsed.v) !== VERSION) return

    state.days = readDays(parsed.days)
    state.hours = readHours(parsed.hours)
    state.models = readModels(parsed.models)
    state.samples = readSamples(parsed.samples)
    // Nothing calls record() while the app is shut, so buckets do not retire
    // themselves: pruning only on write would leave an idle ledger showing
    // 120-day-old days the next time the page is opened. Prune at load too.
    prune()
  }

  function flush() {
    if (disposed || !file || writeTripped || !dirty) return
    const tmp = tmpName()
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(tmp, JSON.stringify(state), 'utf8')
      renameSync(tmp, file)
      writeFailures = 0
      dirty = false
    } catch {
      // A failed rename leaves the temp file behind as an orphan that holds
      // its name forever; clean it up so the next attempt starts clean.
      try { rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
      writeFailures += 1
      if (writeFailures >= MAX_WRITE_FAILURES) writeTripped = true
    }
    // A failed write keeps `dirty` set on purpose: the next record schedules
    // another attempt, so a transient EACCES recovers instead of disabling
    // persistence for the rest of this mount.
  }

  function scheduleFlush() {
    if (disposed || !file || writeTripped || writeTimer) return
    writeTimer = setTimeout(() => {
      writeTimer = null
      flush()
    }, FLUSH_DELAY_MS)
    // A pending write must not hold the process open at shutdown.
    if (typeof writeTimer.unref === 'function') writeTimer.unref()
  }

  /**
   * Buckets a day from memory or disk, always in the full shape.
   *
   * `load()` already normalizes, but a bucket can also arrive from a caller
   * that wrote into `state` directly, and the failure mode of a missing
   * sub-object here used to be a TypeError swallowed by `record()`'s catch —
   * a whole day's usage lost with no signal. Belt and braces: normalize on
   * read-in, and repair on read-out.
   */
  function dayBucketAt(day) {
    const bucket = state.days[day] ?? (state.days[day] = { total: 0, providers: {}, models: {} })
    if (!bucket.providers) bucket.providers = {}
    if (!bucket.models) bucket.models = {}
    return bucket
  }

  function hourBucketAt(hourKey) {
    const bucket = state.hours[hourKey] ?? (state.hours[hourKey] = { total: 0, providers: {} })
    if (!bucket.providers) bucket.providers = {}
    return bucket
  }

  load()

  /**
   * Fold one completed call into the ledger.
   *
   * Never throws: this runs inside the `llm/stream` wrapper's cleanup, where
   * an exception would take the caller's stream with it.
   *
   * Never silent either: a record that does fail is counted and the count is
   * in the snapshot, so "today's usage is missing" has a visible cause instead
   * of being a blank page someone has to guess about.
   *
   * @param {{
   *   provider: string, model: string, ok: boolean,
   *   input?: number, output?: number, reasoning?: number, cacheRead?: number,
   *   ttftMs?: number, decodeMs?: number, decodeTokens?: number,
   *   at?: number,
   * }} entry
   */
  function record(entry) {
    if (disposed) return
    try {
      const provider = String(entry?.provider ?? '')
      const model = String(entry?.model ?? '')
      if (!provider || !model) return
      // `at` is the call's start, which is what the wrapper stamps: one call
      // spans the midnight boundary in one bucket — the day it started.
      // Splitting it would make the day buckets stop adding up to the model
      // table's `calls`, and moving the whole call to the end time would just
      // move that inconsistency to the other side of the boundary.
      const at = Number.isFinite(Number(entry?.at)) ? Number(entry.at) : now()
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
      const bucket = dayBucketAt(day)
      const dayProvider = readRow(bucket.providers[provider])
      const dayModel = readRow(bucket.models[`${provider}::${model}`])
      const lifetime = readRow(state.models[`${provider}::${model}`])

      // The hour bucket carries only what the bar chart draws: total tokens and
      // the per-route split behind its tooltip. Model rows belong to the day
      // and lifetime tables, not here — 24 buckets a day would otherwise
      // duplicate the whole model dimension.
      const hourKey = hourKeyOf(at)
      const hourBucket = hourBucketAt(hourKey)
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
      // Recording is best-effort by contract; see the doc comment above. The
      // count is what keeps that contract from being a silent one.
      recordFailures += 1
    }
  }

  function prune() {
    // Age first: a day is retired once it falls out of the last MAX_DAYS
    // calendar days, so an idle ledger viewed after a long break shows the
    // window it should. Counting alone could not do that — a bucket only
    // goes when a 121st distinct day appears, and nothing appears at all
    // while nobody is calling.
    const cutoff = new Date(now())
    cutoff.setDate(cutoff.getDate() - (MAX_DAYS - 1))
    const limit = dayKey(cutoff.getTime())
    for (const key of Object.keys(state.days)) {
      if (DAY_KEY.test(key) && key < limit) delete state.days[key]
    }
    const keys = Object.keys(state.days).filter((key) => DAY_KEY.test(key)).sort()
    // Count stays as the hard bound: one key per calendar day, but a clock
    // that ran backwards would otherwise widen the window without limit.
    if (keys.length > MAX_DAYS) {
      for (const key of keys.slice(0, keys.length - MAX_DAYS)) delete state.days[key]
    }
    // Hour buckets exist only to draw one day's 24 bars, so yesterday is
    // already history. Two days leaves room for a reader on the far side of
    // midnight without the file growing a month of hours — and, like the day
    // buckets, the age is what enforces that: an idle ledger would otherwise
    // keep drawing hour buckets nobody can reach any more.
    const hourCutoff = new Date(now())
    hourCutoff.setDate(hourCutoff.getDate() - (MAX_HOUR_DAYS - 1))
    const hourLimit = dayKey(hourCutoff.getTime())
    for (const key of Object.keys(state.hours)) {
      if (HOUR_KEY.test(key) && key.slice(0, 10) < hourLimit) delete state.hours[key]
    }
    const hourDays = [...new Set(
      Object.keys(state.hours).filter((key) => HOUR_KEY.test(key)).map((key) => key.slice(0, 10)),
    )].sort()
    if (hourDays.length > MAX_HOUR_DAYS) {
      const dropped = new Set(hourDays.slice(0, hourDays.length - MAX_HOUR_DAYS))
      for (const key of Object.keys(state.hours)) {
        if (dropped.has(key.slice(0, 10))) delete state.hours[key]
      }
    }
  }

  /** Everything the usage page needs, in one plain-object snapshot. */
  function snapshot() {
    const today = dayKey(now())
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
      .filter((key) => DAY_KEY.test(key))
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
    const hourDays = [...new Set(
      Object.keys(state.hours).filter((key) => HOUR_KEY.test(key)).map((key) => key.slice(0, 10)),
    )].sort()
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
      // Observability for the two ways this module can quietly lose data: a
      // write the filesystem refused (writable goes false only after a run of
      // them), and an entry `record()` could not fold. Both are counts rather
      // than flags so the panel and the tests can say how much was lost.
      writable: !!file && !writeTripped,
      writeFailures,
      recordFailures,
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
      // Flush before the flag: dispose's own write must go through, and
      // everything after — a late `record()`, a pending timer that already
      // fired and re-armed, an external `flush()` — is refused. Without the
      // flag a late record would re-arm a timer and write into a mount that
      // has already been taken apart.
      flush()
      disposed = true
    },
  }
}

export default createUsageLedger