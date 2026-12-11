/**
 * NVIDIA probe half of the model-catalog panel.
 *
 * One button, one job: probe every model on the `nvidia` route, show each
 * model's verdict and latency, and write the usable list back into the
 * catalog. There is no schedule, no per-model action, and no negative cache —
 * a click re-probes everything, which is what "one-click probe" means.
 *
 * Why the route needs probing at all: `GET /models` answers "what this account
 * can see", not "what this account can chat with". Retired models stay listed
 * and answer 410 with their retirement date; embedding, retrieval, classifier,
 * and rerank models have no Chat Completions endpoint at all and answer 404.
 * Only a real request tells the two apart from a working model.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { NV_METHODS } from './nv-methods.js'

const SERVICE_KEY = 'nvProbePanel'
const NAMESPACE = 'nvprobe'
/** Route key inside llm-pi-ai's `providers` dict. */
export const NV_ROUTE = 'nvidia'
/** NVIDIA's OpenAI-compatible endpoint; matches pi-ai's catalog entry. */
const DEFAULT_BASE = 'https://integrate.api.nvidia.com/v1'

/** URLs compare with the noise removed: case and a trailing slash. */
function normalizeBase(url) {
  return String(url ?? '').trim().replace(/\/+$/, '').toLowerCase()
}

/** The catalog-exclusion list: ids the reader unchecked, kept out of writes. */
function sanitizeExcluded(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value
    .filter((v) => typeof v === 'string' && isNonEmpty(v) && v.length < 300))]
    .slice(0, 500)
}
/** pi-ai's own env name for this route; the route config may name another. */
const DEFAULT_CREDENTIAL = 'NVIDIA_API_KEY'
const PI_AI = '@deepseek-ai/dsh-llm-pi-ai'

/** Probe tuning: a liveness check, not a benchmark. */
const CONCURRENCY = 5
const TIMEOUT_MS = 25_000
const MAX_TOKENS = 8
/**
 * Pause each worker takes between two of its own probes. Per-worker only:
 * with CONCURRENCY workers pulling from the queue the aggregate burst is still
 * that many requests — this throttles one worker, not the fleet.
 */
const PROBE_GAP_MS = 100
/**
 * NVIDIA takes the historical `max_tokens` spelling (pi-ai records
 * `maxTokensField: 'max_tokens'` for this route); the newer name is only tried
 * when a 400 blames the parameter rather than the model.
 */
const TOKEN_PARAMS = ['max_tokens', 'max_completion_tokens']
const PARAM_REJECTION_RE = /max_completion_tokens|max_tokens|unsupported (?:parameter|value|field)|unrecognized|unknown (?:parameter|field|argument)|invalid (?:parameter|param|field|argument)/i

const STATE_VERSION = 1
const STATE_MAX_BYTES = 1_000_000
const STATE_MAX_RESULTS = 500
/** Where the last verdicts (and their latencies) survive a restart. Resolved
 *  per call: a test (or a later reload) can retarget it via the env override —
 *  a value frozen at import made every probe-writing test write the real file. */
function stateFile() {
  return process.env.NVIDIA_BUDDY_STATE
    || join(homedir(), '.dsh', 'nvidia-buddy-state.json')
}

function now() {
  return new Date().toISOString()
}

function isNonEmpty(v) {
  return typeof v === 'string' && v.trim().length > 0
}

/**
 * A sleep the caller can cut short: a worker asked to stop mid-gap must not sit
 * out the rest of it (and must not fire one more request afterwards).
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
    }
  })
}

/**
 * Timeout signal for one request, optionally unioned with the caller's.
 * `AbortSignal.any` is Node 20.3+; on older runtimes the extra signal is
 * dropped rather than the call failing to start at all.
 */
function timeoutSignal(ms, extra) {
  const timeout = AbortSignal.timeout(ms)
  if (extra && typeof AbortSignal.any === 'function') return AbortSignal.any([timeout, extra])
  return timeout
}

// ── classification ────────────────────────────────────────────────────────

/**
 * Classify a probe HTTP status.
 *
 * NVIDIA's own verdicts: 410 means the model reached end of life (the body
 * names the date), 404 means this account has no such chat function — which is
 * how every embedding, retrieval, and classifier model answers, since they are
 * not Chat Completions at all. Both are terminal. 429 / 5xx / timeouts say
 * nothing about the model, so they stay "slow" for the table rather than being
 * treated as a verdict.
 *
 * The `auth` kind is a dead end by design: 401 is a credential fault, not a
 * model verdict, so the run throws on HTTP 401 *before* any verdict is stored
 * and nothing downstream (usableIds, sanitizeResults) ever reads that kind. It
 * exists only to label the response while it is being classified.
 */
export function classifyStatus(status) {
  if (status >= 200 && status < 300) return 'ok'
  if (status === 401) return 'auth'
  if (status === 400 || status === 403 || status === 404 || status === 410 || status === 422) return 'dead'
  return 'slow'
}

/** Display name derived from a model id. */
export function displayName(id) {
  const value = String(id ?? '')
  const tail = value.includes('/') ? value.slice(value.indexOf('/') + 1) : value
  return tail
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => (/^[a-z]/.test(part) ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(' ')
    || value
}

/** Vendor prefix of a model id (`nvidia/...` → `nvidia`). */
export function vendorOf(id) {
  const value = String(id ?? '')
  return value.includes('/') ? value.slice(0, value.indexOf('/')) : ''
}

/**
 * The ids to probe: NVIDIA's listing first, then anything the route already
 * carries (the listing can lag behind the route by a refresh).
 */
export function collectIds(advertisedIds = [], configuredIds = []) {
  const out = []
  const seen = new Set()
  for (const raw of [...advertisedIds, ...configuredIds]) {
    if (!isNonEmpty(raw)) continue
    const id = String(raw)
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * Which probed models go into the catalog.
 *
 * A model is kept when its probe answered 2xx. A transient failure (429, 5xx,
 * timeout) keeps a model the route already had — a hiccup is not evidence the
 * model is gone — but never onboards a model that has not been seen working.
 */
export function usableIds({ results = {}, configuredIds = [], order = [] } = {}) {
  const configured = new Set(configuredIds)
  const keep = []
  const seen = new Set()
  for (const id of order) {
    const result = results[id]
    if (!result || seen.has(id)) continue
    if (result.kind === 'ok' || (result.kind === 'slow' && configured.has(id))) {
      seen.add(id)
      keep.push(id)
    }
  }
  return keep
}

/**
 * Stable signature of a written model list, used to skip a no-op config edit.
 *
 * A string entry and `{ id }` describe the same written model (buildModels
 * accepts both spellings from the route), so they must encode identically:
 * comparing them differently made the first pass after a route shape change
 * always report "changed" and rewrite the whole config for nothing.
 */
export function modelsSignature(list) {
  return (Array.isArray(list) ? list : []).map((m) => {
    const entry = typeof m === 'string' ? { id: m } : (m && typeof m === 'object' ? m : null)
    if (!entry) return ''
    return [entry.id ?? '', entry.name ?? '', Array.isArray(entry.input) ? entry.input.join('+') : '',
      entry.contextWindow ?? '', entry.maxTokens ?? '',
      entry.reasoningEfforts === undefined ? '' : JSON.stringify(entry.reasoningEfforts),
      entry.compat === undefined ? '' : JSON.stringify(entry.compat)].join('|')
  }).join('\n')
}

/**
 * Build the entries to write, carrying every field a kept model already had.
 *
 * The route's configured entries are the only trustworthy source of capacities
 * and modalities: pi-ai's installed catalog describes only 20 NVIDIA models,
 * and an invented context window would silently mis-size requests. A new id
 * therefore gets just its id and a display name and falls back to the route
 * defaults.
 */
export function buildModels({ ids = [], existing = [], advertised = [] } = {}) {
  const byId = new Map()
  for (const entry of existing) {
    const id = typeof entry === 'string' ? entry : entry && entry.id
    if (isNonEmpty(id)) byId.set(String(id), entry)
  }
  const advById = new Map()
  for (const entry of advertised) {
    const id = typeof entry === 'string' ? entry : entry && entry.id
    if (isNonEmpty(id)) advById.set(String(id), entry)
  }
  return ids.map((id) => {
    const prev = byId.get(id)
    if (prev && typeof prev === 'object') return { ...prev, id }
    const entry = { id, name: displayName(id) }
    const adv = advById.get(id)
    if (adv && typeof adv === 'object') {
      const inputs = Array.isArray(adv.modalities?.input) ? adv.modalities.input : []
      if (inputs.some((v) => String(v).startsWith('image'))) entry.input = ['text', 'image']
    }
    return entry
  })
}

// ── persisted verdicts ────────────────────────────────────────────────────

export function sanitizeResults(input, nowMs = Date.now()) {
  const out = {}
  if (!input || typeof input !== 'object') return out
  let kept = 0
  for (const [id, value] of Object.entries(input)) {
    if (kept >= STATE_MAX_RESULTS) break
    if (!isNonEmpty(id) || !value || typeof value !== 'object') continue
    const at = Number(value.at)
    if (!Number.isFinite(at) || at <= 0) continue
    const kind = value.kind === 'ok' || value.kind === 'dead' || value.kind === 'slow'
      ? value.kind
      : 'slow'
    // Verdicts older than a week describe a catalog that has since changed.
    if (nowMs - at > 7 * 24 * 60 * 60 * 1000) continue
    out[id] = {
      kind,
      status: Number(value.status) || 0,
      note: typeof value.note === 'string' ? value.note.slice(0, 200) : '',
      ms: Number(value.ms) > 0 ? Number(value.ms) : 0,
      at,
    }
    kept += 1
  }
  return out
}

function readPersisted() {
  try {
    const text = readFileSync(stateFile(), 'utf8')
    if (text.length > STATE_MAX_BYTES) return null
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') return null
    if (Number(parsed.v) !== STATE_VERSION) return null
    return parsed
  } catch {
    return null
  }
}

// ── mount ─────────────────────────────────────────────────────────────────

/**
 * Methods the declared table has that the service does not implement.
 *
 * A drift here used to be invisible: this half returned a hardcoded empty
 * list, so a renamed or half-implemented method shipped as a silent Remote
 * 404. Computing the gap against NV_METHODS on every mount keeps the
 * declaration the single source of truth, exactly like the opencode-go guard.
 */
export function methodGap(table, service) {
  return (Array.isArray(table) ? table : [])
    .filter((m) => !m || typeof service?.[m.method] !== 'function')
    .map((m) => m?.method)
}

/**
 * Mount the NVIDIA probe service.
 *
 * @param ctx - the plugin's Cordis context; needs configEditor, credentials.
 * @param options.relay - `{ fetch }` shared with the opencode-go half.
 * @param options.version - package version, appended to the user agent.
 * @param options.namespace - Remote namespace named in the Typert manifest.
 * @param options.serviceKey - Service key the manifest's invocations target.
 * @param options.editRoute - optional `configEditor.edit` wrapper (see
 *   `outsideHmr` in index.js) that escapes an ambient HMR transaction.
 * @returns {{ service, dispose, missing }} — `dispose` aborts an in-flight run
 *   so an unload leaves no probe that can still write the catalog, and
 *   `missing` lists declared-but-unimplemented methods.
 */
export function mountNvidia(ctx, { relay, version = '0.0.0', namespace = NAMESPACE, serviceKey = SERVICE_KEY, editRoute = null } = {}) {
  const editor = ctx.configEditor
  const credentials = ctx.credentials
  const userAgent = `opencodego-buddy/${version}`
  const persisted = readPersisted()

  let results = sanitizeResults(persisted?.results, Date.now())
  let excluded = sanitizeExcluded(persisted?.excluded)
  let running = false
  let progress = null
  let lastRun = persisted?.lastRun && typeof persisted.lastRun === 'object' ? persisted.lastRun : null
  /** Last /models listing, so applySelection can rebuild names without a fetch. */
  let advertisedCache = []
  /** Abort controller of the running probe pass; null when idle. */
  let runAbort = null

  /**
   * Write the verdict file through a pid-suffixed temp name.
   *
   * A fixed `.tmp` name collides when two processes write the same state file
   * (the host and a CLI run, a reload racing the old fiber), so each writer
   * stages under its own pid; the suffix also makes leftovers identifiable,
   * which the catch below removes. A failed write is recorded but never sticky
   * (the old latch silently disabled the file for the rest of the session):
   * each new write tries again.
   */
  function persist() {
    const tmp = `${stateFile()}.tmp.${process.pid}`
    try {
      mkdirSync(dirname(stateFile()), { recursive: true })
      const body = JSON.stringify({
        v: STATE_VERSION,
        results,
        lastRun,
        excluded,
      })
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, stateFile())
    } catch {
      // Verdicts are a convenience: an unwritable directory only costs the
      // latencies after a restart, so it must not fail the probe — and the
      // next run simply writes again.
      try { unlinkSync(tmp) } catch { /* never written, or already renamed */ }
    }
  }

  /**
   * Locate the llm-pi-ai entry carrying the nvidia route.
   *
   * Identity is the provider URL, not the key name: any provider whose
   * baseURL is the NVIDIA endpoint is this route whatever it is named. The
   * `nvidia` key stays a fallback for existing configs that omit baseURL or
   * point the named route at a mirror. Nothing matching means the route is
   * not configured, and the caller says so with the URL to configure.
   */
  function findRoute() {
    if (!editor || typeof editor.configuration !== 'function') {
      throw new Error('configEditor 不可用，无法写入模型目录')
    }
    let withoutRoute = null
    for (const { entry, inherited, override } of editor.configuration()) {
      const opts = entry && entry.options
      const name = opts && (opts.name ?? opts.id)
      if (!name || !(name === PI_AI || String(name).includes('dsh-llm-pi-ai'))) continue
      const current = { ...(inherited ?? {}), ...(override ?? {}) }
      const providers = current.providers && typeof current.providers === 'object' ? current.providers : {}
      const byUrl = Object.entries(providers).find(([, value]) =>
        value && typeof value === 'object'
        && normalizeBase(value.baseURL) === normalizeBase(DEFAULT_BASE))
      if (byUrl) return { entry, route: byUrl[1], routeKey: byUrl[0] }
      if (providers[NV_ROUTE] && typeof providers[NV_ROUTE] === 'object') {
        return { entry, route: providers[NV_ROUTE], routeKey: NV_ROUTE }
      }
      if (!withoutRoute) withoutRoute = entry
    }
    if (withoutRoute) {
      throw new Error(`llm-pi-ai 已找到，但缺少 nvidia 路由：请把供应商的 baseURL 配置为 ${DEFAULT_BASE}（或保留 nvidia 路由名）`)
    }
    throw new Error('找不到 llm-pi-ai 插件')
  }

  function routeIds(route) {
    return (Array.isArray(route?.models) ? route.models : [])
      .map((m) => (typeof m === 'string' ? m : m && m.id))
      .filter(isNonEmpty)
      .map(String)
  }

  function routeBase(route) {
    return isNonEmpty(route?.baseURL) ? String(route.baseURL).replace(/\/+$/, '') : DEFAULT_BASE
  }

  function credentialName(route) {
    return isNonEmpty(route?.apiKeyEnv) ? String(route.apiKeyEnv) : DEFAULT_CREDENTIAL
  }

  async function resolveKey(ref) {
    if (credentials && typeof credentials.resolve === 'function') {
      const hit = await credentials.resolve(ref)
      const value = hit && (hit.value ?? hit)
      if (isNonEmpty(value)) return value.trim()
    }
    throw new Error(`未找到 ${ref} 凭证`)
  }

  /** One probe attempt with an explicit token-limit parameter name. */
  async function attempt(key, base, id, tokenParam, signal) {
    const started = Date.now()
    try {
      const res = await relay.fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          'user-agent': userAgent,
        },
        body: JSON.stringify({
          model: id,
          messages: [{ role: 'user', content: 'ping' }],
          stream: false,
          [tokenParam]: MAX_TOKENS,
        }),
        // The request's own timeout unioned with the run's abort signal: a
        // disposed run stops mid-flight instead of completing into a write.
        signal: timeoutSignal(TIMEOUT_MS, signal),
      })
      const text = await res.text()
      if (res.ok) return { id, status: res.status, kind: 'ok', note: '', ms: Date.now() - started }
      let note = ''
      try {
        const j = JSON.parse(text)
        note = `${j?.error?.type ?? j?.title ?? ''}: ${j?.error?.message ?? j?.detail ?? ''}`.trim()
      } catch {
        note = text.replace(/\s+/g, ' ')
      }
      return {
        id,
        status: res.status,
        kind: classifyStatus(res.status),
        note: note.slice(0, 160),
        ms: Date.now() - started,
      }
    } catch (error) {
      const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      return {
        id,
        status: 0,
        kind: 'slow',
        note: aborted ? `超时（>${TIMEOUT_MS / 1000}s）` : `请求失败 ${error?.message ?? error}`,
        ms: Date.now() - started,
      }
    }
  }

  /**
   * Probe one model. A 400 that names a token-limit parameter is retried with
   * the other spelling; if both are rejected on parameter grounds the failure
   * stays "slow", because a request-shape complaint is not a model verdict.
   * `signal` is the run's abort signal (see run): every request carries it so
   * dispose stops the probe where it stands.
   */
  async function probe(key, base, id, signal) {
    let result = await attempt(key, base, id, TOKEN_PARAMS[0], signal)
    if (result.status === 400 && PARAM_REJECTION_RE.test(result.note)) {
      for (const tokenParam of TOKEN_PARAMS.slice(1)) {
        result = await attempt(key, base, id, tokenParam, signal)
        if (result.kind === 'ok') return result
        if (result.status !== 400 || !PARAM_REJECTION_RE.test(result.note)) return result
      }
      return { ...result, kind: 'slow', note: '参数不被接受' }
    }
    return result
  }

  /** Write the kept ids into the route; returns the diff. */
  async function writeCatalog(ids, advertised) {
    const { entry, route, routeKey } = findRoute()
    const existing = Array.isArray(route.models) ? route.models : []
    const models = buildModels({ ids, existing, advertised })
    if (models.length === 0) throw new Error('没有可用模型，拒绝清空目录')
    const oldIds = routeIds(route)
    const changed = modelsSignature(existing) !== modelsSignature(models)
    if (changed) {
      // `current` is the row's raw config while `inherited` is what other
      // layers compose in; the write replaces the row's whole config, so both
      // must be merged or a route living in an inherited layer would take the
      // rest of that layer's providers with it. `editRoute` (when supplied)
      // escapes an ambient HMR transaction instead of being rejected as
      // nested by `hmr.runExclusive`.
      const doEdit = typeof editRoute === 'function'
        ? editRoute
        : (entry, change) => editor.edit(entry, change)
      await doEdit(entry, (current, inherited) => {
        const base = {
          ...(inherited && typeof inherited === 'object' ? inherited : {}),
          ...(current && typeof current === 'object' ? current : {}),
        }
        const providers = {
          ...(inherited && typeof inherited.providers === 'object' ? inherited.providers : {}),
          ...(base.providers && typeof base.providers === 'object' ? base.providers : {}),
        }
        const currentRoute = providers[routeKey] && typeof providers[routeKey] === 'object' ? providers[routeKey] : {}
        return { ...base, providers: { ...providers, [routeKey]: { ...currentRoute, models } } }
      })
    }
    return {
      changed,
      count: models.length,
      added: ids.filter((id) => !oldIds.includes(id)),
      removed: oldIds.filter((id) => !ids.includes(id)),
    }
  }

  /** Probe everything, then write the survivors. One button, one pass. */
  async function run() {
    if (running) return { started: false, reason: 'running' }
    // The whole pass runs under one abort signal so dispose can stop it
    // mid-flight: a probe that resolves after the fiber is torn down must not
    // still write the catalog, the verdict file, or the log.
    running = true
    const abortController = new AbortController()
    runAbort = abortController
    const started = Date.now()
    progress = { done: 0, total: 0 }
    const disposedRun = () => abortController.signal.aborted

    try {
      const { route } = findRoute()
      const base = routeBase(route)
      const key = await resolveKey(credentialName(route))
      const configured = routeIds(route)

      // The listing is a convenience: when it fails, the route's own ids are
      // still probed rather than reporting a dead panel.
      let advertised = []
      let listingError = null
      try {
        const res = await relay.fetch(`${base}/models`, {
          headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'user-agent': userAgent },
          signal: timeoutSignal(45_000, abortController.signal),
        })
        if (!res.ok) throw new Error(`GET /models 返回 ${res.status}`)
        const body = await res.json()
        if (!Array.isArray(body.data)) throw new Error('/models 响应缺少 data 数组')
        advertised = body.data.filter((m) => m && isNonEmpty(m.id))
      } catch (error) {
        listingError = error?.message ?? String(error)
      }
      if (disposedRun()) return { started: false, reason: 'disposed' }

      const ids = collectIds(advertised.map((m) => String(m.id)), configured)
      // Nothing to probe is a completed run with zero models, not a failure:
      // a red "needs attention" block that survives restarts is worse than an
      // empty table with the counters at zero.
      if (ids.length === 0) {
        lastRun = {
          at: now(),
          elapsedMs: Date.now() - started,
          total: 0, ok: 0, dead: 0, slow: 0,
          count: 0, added: [], removed: [], changed: false,
          listingError,
        }
        if (!disposedRun()) persist()
        return { started: true, ...lastRun }
      }

      progress = { done: 0, total: ids.length }
      const fresh = {}
      let cursor = 0
      let done = 0
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, async () => {
        for (;;) {
          if (disposedRun()) return
          const index = cursor
          cursor += 1
          if (index >= ids.length) return
          const result = await probe(key, base, ids[index], abortController.signal)
          // Aborted mid-flight: drop the verdict rather than store a result
          // the caller no longer wants.
          if (disposedRun()) return
          fresh[result.id] = { ...result, at: Date.now() }
          done += 1
          progress = { done, total: ids.length }
          // Interruptible gap: a stopped worker must not sit it out and then
          // issue one more request.
          if (PROBE_GAP_MS > 0) await sleep(PROBE_GAP_MS, abortController.signal)
        }
      }))

      if (disposedRun()) throw new Error('刷新已取消')
      if (Object.values(fresh).some((r) => r.status === 401)) {
        throw new Error('鉴权失败（HTTP 401），请检查凭证')
      }

      results = { ...results, ...fresh }
      advertisedCache = advertised
      const keep = usableIds({ results, configuredIds: configured, order: ids })
      // Reader-unchecked ids stay out of the catalog but keep their verdicts.
      const kept = keep.filter((id) => !excluded.includes(id))
      // Nothing may be written for a run the plugin has already left behind.
      if (disposedRun()) throw new Error('刷新已取消')
      const write = await writeCatalog(kept, advertised)

      lastRun = {
        at: now(),
        elapsedMs: Date.now() - started,
        total: ids.length,
        ok: Object.values(fresh).filter((r) => r.kind === 'ok').length,
        dead: Object.values(fresh).filter((r) => r.kind === 'dead').length,
        slow: Object.values(fresh).filter((r) => r.kind === 'slow').length,
        count: write.count,
        added: write.added,
        removed: write.removed,
        changed: write.changed,
        listingError,
      }
      // The last dispose window is between the catalog write and this write:
      // a run the plugin has already left behind stores no verdict file either.
      if (!disposedRun()) persist()
      return { started: true, ...lastRun }
    } catch (error) {
      // A disposed run leaves no trace at all: no error row, no verdict file.
      if (disposedRun()) return { started: false, reason: 'disposed' }
      lastRun = {
        at: now(),
        error: error?.message ? String(error.message) : String(error),
        elapsedMs: Date.now() - started,
      }
      persist()
      return { started: true, ...lastRun }
    } finally {
      running = false
      progress = null
      runAbort = null
    }
  }

  /**
   * Stop the running pass, if any.
   *
   * Called with the fiber's teardown (index.js registers it as an effect):
   * after it returns, no probe of this run may still land a write.
   */
  function dispose() {
    if (runAbort) {
      try { runAbort.abort() } catch { /* already settled */ }
    }
  }

  const service = {
    /** Probe every model and write the survivors. */
    refresh() {
      return run()
    },

    /** Rewrite the catalog to exactly `ids`; the rest of the usable set is
     *  remembered as excluded so the next probe keeps them out. */
    async applySelection(ids) {
      const wanted = [...new Set((Array.isArray(ids) ? ids : [])
        .filter((v) => typeof v === 'string' && isNonEmpty(v)))]
      const usableKnown = Object.entries(results)
        .filter(([, r]) => r && r.kind === 'ok')
        .map(([id]) => id)
      const usableSet = new Set(usableKnown)
      const selected = wanted.filter((id) => usableSet.has(id))
      if (selected.length === 0) throw new Error('没有可写入的模型：请先探活出可用模型')
      excluded = sanitizeExcluded(usableKnown.filter((id) => !selected.includes(id)))
      const write = await writeCatalog(selected, advertisedCache)
      lastRun = {
        ...(lastRun || { at: now(), elapsedMs: 0, total: 0, ok: 0, dead: 0, slow: 0 }),
        count: write.count,
        added: write.added,
        removed: write.removed,
        changed: write.changed,
      }
      persist()
      return { ok: true, count: write.count, excluded: excluded.length }
    },

    /** Current verdicts, latencies, and the last run's summary. */
    async status() {
      let route = null
      let routeError = null
      let configured = []
      const names = new Map()
      try {
        const found = findRoute()
        configured = routeIds(found.route)
        for (const entry of Array.isArray(found.route.models) ? found.route.models : []) {
          if (entry && typeof entry === 'object' && isNonEmpty(entry.id) && isNonEmpty(entry.name)) {
            names.set(String(entry.id), String(entry.name))
          }
        }
        route = {
          baseURL: routeBase(found.route),
          apiKeyEnv: credentialName(found.route),
          modelCount: configured.length,
        }
      } catch (error) {
        routeError = error?.message ? String(error.message) : String(error)
      }

      const models = Object.entries(results)
        .map(([id, result]) => ({
          id,
          name: names.get(id) || displayName(id),
          vendor: vendorOf(id),
          inConfig: configured.includes(id),
          kind: result.kind,
          status: result.status,
          note: result.note,
          ms: result.ms,
          at: new Date(result.at).toISOString(),
        }))
        // Fastest first: the point of this page is picking a model that works.
        .sort((a, b) => Number(a.kind !== 'ok') - Number(b.kind !== 'ok') || a.ms - b.ms)

      return {
        running,
        progress: progress ? { ...progress } : null,
        models,
        route,
        routeError,
        // Copied like `progress` above: the panel serializes this snapshot for
        // the browser, and handing out the live object would let a later run
        // mutate a response the browser is still reading.
        lastRun: lastRun ? { ...lastRun } : null,
        counts: {
          total: models.length,
          ok: models.filter((m) => m.kind === 'ok').length,
          dead: models.filter((m) => m.kind === 'dead').length,
          slow: models.filter((m) => m.kind === 'slow').length,
          inConfig: configured.length,
        },
        excluded: [...excluded],
      }
    },
  }

  // Binding read by the typert gateway: service must be the receiver itself.
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey, namespace }),
    enumerable: true,
  })

  const provide = typeof ctx.provide === 'function'
    ? ctx.provide.bind(ctx)
    : ctx.reflect.provide.bind(ctx.reflect)
  provide(serviceKey, service)

  // The drift guard is computed here, not hardcoded: a declared-but-missing
  // method must surface in the panel's log instead of failing as a Remote 404.
  return { service, dispose, missing: methodGap(NV_METHODS, service) }
}
