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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const SERVICE_KEY = 'nvProbePanel'
const NAMESPACE = 'nvprobe'
/** Route key inside llm-pi-ai's `providers` dict. */
export const NV_ROUTE = 'nvidia'
/** NVIDIA's OpenAI-compatible endpoint; matches pi-ai's catalog entry. */
const DEFAULT_BASE = 'https://integrate.api.nvidia.com/v1'
/** pi-ai's own env name for this route; the route config may name another. */
const DEFAULT_CREDENTIAL = 'NVIDIA_API_KEY'
const PI_AI = '@deepseek-ai/dsh-llm-pi-ai'

/** Probe tuning: a liveness check, not a benchmark. */
const CONCURRENCY = 5
const TIMEOUT_MS = 25_000
const MAX_TOKENS = 8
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
/** Where the last verdicts (and their latencies) survive a restart. */
const STATE_FILE = process.env.NVIDIA_BUDDY_STATE
  || join(homedir(), '.dsh', 'nvidia-buddy-state.json')

function now() {
  return new Date().toISOString()
}

function isNonEmpty(v) {
  return typeof v === 'string' && v.trim().length > 0
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function timeoutSignal(ms) {
  return AbortSignal.timeout(ms)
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

/** Stable signature of a written model list, used to skip a no-op config edit. */
export function modelsSignature(list) {
  return (Array.isArray(list) ? list : []).map((m) => {
    if (typeof m === 'string') return `s:${m}`
    if (!m || typeof m !== 'object') return ''
    return [m.id, m.name ?? '', Array.isArray(m.input) ? m.input.join('+') : '',
      m.contextWindow ?? '', m.maxTokens ?? '',
      m.reasoningEfforts === undefined ? '' : JSON.stringify(m.reasoningEfforts),
      m.compat === undefined ? '' : JSON.stringify(m.compat)].join('|')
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
    const text = readFileSync(STATE_FILE, 'utf8')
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
 * Mount the NVIDIA probe service.
 *
 * @param ctx - the plugin's Cordis context; needs configEditor, credentials.
 * @param options.relay - `{ fetch }` shared with the opencode-go half.
 * @param options.version - package version, appended to the user agent.
 * @param options.namespace - Remote namespace named in the Typert manifest.
 * @param options.serviceKey - Service key the manifest's invocations target.
 */
export function mountNvidia(ctx, { relay, version = '0.0.0', namespace = NAMESPACE, serviceKey = SERVICE_KEY } = {}) {
  const editor = ctx.configEditor
  const credentials = ctx.credentials
  const userAgent = `opencodego-buddy/${version}`
  const persisted = readPersisted()

  let results = sanitizeResults(persisted?.results, Date.now())
  let running = false
  let progress = null
  let lastRun = persisted?.lastRun && typeof persisted.lastRun === 'object' ? persisted.lastRun : null
  let persistBroken = false

  function persist() {
    if (persistBroken) return
    try {
      mkdirSync(dirname(STATE_FILE), { recursive: true })
      const body = JSON.stringify({
        v: STATE_VERSION,
        results,
        lastRun,
      })
      const tmp = `${STATE_FILE}.tmp`
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, STATE_FILE)
    } catch {
      // Verdicts are a convenience: an unwritable directory only costs the
      // latencies after a restart, so it must not fail the probe.
      persistBroken = true
    }
  }

  /** Locate the llm-pi-ai entry carrying the nvidia route. */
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
      if (providers[NV_ROUTE] && typeof providers[NV_ROUTE] === 'object') {
        return { entry, route: providers[NV_ROUTE] }
      }
      if (!withoutRoute) withoutRoute = entry
    }
    if (withoutRoute) {
      throw new Error('llm-pi-ai 已找到，但缺少 nvidia 路由配置；请先在 cordis.patch.yml 中配置该路由')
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
  async function attempt(key, base, id, tokenParam) {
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
        signal: timeoutSignal(TIMEOUT_MS),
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
   */
  async function probe(key, base, id) {
    let result = await attempt(key, base, id, TOKEN_PARAMS[0])
    if (result.status === 400 && PARAM_REJECTION_RE.test(result.note)) {
      for (const tokenParam of TOKEN_PARAMS.slice(1)) {
        result = await attempt(key, base, id, tokenParam)
        if (result.kind === 'ok') return result
        if (result.status !== 400 || !PARAM_REJECTION_RE.test(result.note)) return result
      }
      return { ...result, kind: 'slow', note: '参数不被接受' }
    }
    return result
  }

  /** Write the kept ids into the route; returns the diff. */
  async function writeCatalog(ids, advertised) {
    const { entry, route } = findRoute()
    const existing = Array.isArray(route.models) ? route.models : []
    const models = buildModels({ ids, existing, advertised })
    if (models.length === 0) throw new Error('没有可用模型，拒绝清空目录')
    const oldIds = routeIds(route)
    const changed = modelsSignature(existing) !== modelsSignature(models)
    if (changed) {
      // `current` is the row's raw config while `inherited` is what other
      // layers compose in; the write replaces the row's whole config, so both
      // must be merged or a route living in an inherited layer would take the
      // rest of that layer's providers with it.
      await editor.edit(entry, (current, inherited) => {
        const base = {
          ...(inherited && typeof inherited === 'object' ? inherited : {}),
          ...(current && typeof current === 'object' ? current : {}),
        }
        const providers = {
          ...(inherited && typeof inherited.providers === 'object' ? inherited.providers : {}),
          ...(base.providers && typeof base.providers === 'object' ? base.providers : {}),
        }
        const currentRoute = providers[NV_ROUTE] && typeof providers[NV_ROUTE] === 'object' ? providers[NV_ROUTE] : {}
        return { ...base, providers: { ...providers, [NV_ROUTE]: { ...currentRoute, models } } }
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
    running = true
    const started = Date.now()
    progress = { done: 0, total: 0 }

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
          signal: timeoutSignal(45_000),
        })
        if (!res.ok) throw new Error(`GET /models 返回 ${res.status}`)
        const body = await res.json()
        if (!Array.isArray(body.data)) throw new Error('/models 响应缺少 data 数组')
        advertised = body.data.filter((m) => m && isNonEmpty(m.id))
      } catch (error) {
        listingError = error?.message ?? String(error)
      }

      const ids = collectIds(advertised.map((m) => String(m.id)), configured)
      if (ids.length === 0) throw new Error('没有可探活的模型')

      progress = { done: 0, total: ids.length }
      const fresh = {}
      let cursor = 0
      let done = 0
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, async () => {
        for (;;) {
          const index = cursor
          cursor += 1
          if (index >= ids.length) return
          const result = await probe(key, base, ids[index])
          fresh[result.id] = { ...result, at: Date.now() }
          done += 1
          progress = { done, total: ids.length }
          await sleep(100)
        }
      }))

      if (Object.values(fresh).some((r) => r.status === 401)) {
        throw new Error('鉴权失败（HTTP 401），请检查凭证')
      }

      results = { ...results, ...fresh }
      const keep = usableIds({ results, configuredIds: configured, order: ids })
      const write = await writeCatalog(keep, advertised)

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
      persist()
      return { started: true, ...lastRun }
    } catch (error) {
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
    }
  }

  const service = {
    /** Probe every model and write the survivors. */
    refresh() {
      return run()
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
        lastRun,
        counts: {
          total: models.length,
          ok: models.filter((m) => m.kind === 'ok').length,
          dead: models.filter((m) => m.kind === 'dead').length,
          slow: models.filter((m) => m.kind === 'slow').length,
          inConfig: configured.length,
        },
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

  return { service, missing: [] }
}

export default { mountNvidia, NV_ROUTE }
