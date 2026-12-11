/**
 * Command Code probe half of the model-catalog panel.
 *
 * Command Code (commandcode.ai) exposes the same kind of forwarding relay the
 * opencode-go route does: an OpenAI-compatible `/provider/v1` with a
 * `GET /models` list that advertises far more than one plan can actually chat
 * with. A model can be listed and still answer 403 (not in this plan's pool),
 * 400 (Anthropic-only models exposed through `/messages`), or 429/5xx
 * (transient). Only a real Chat Completions request separates the two.
 *
 * This module owns the `commandcode` route's catalog: it fetches the advertised
 * list, probes the models that are new or due for a retry, keeps models that
 * already worked through a transient failure, and writes the survivors back
 * through `configEditor`. The auto-refresh schedule itself lives in the
 * opencode-go half (`index.js`) and drives this run too, so the two routes share
 * one schedule, one sidebar entry and one settings card.
 *
 * State is persisted separately from the opencode-go file
 * (`~/.dsh/commandcode-buddy-state.json`) so a corrupt catalog on one route
 * cannot take the other's cache down with it.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  NEG_HARD_MS,
  NEG_SOFT_MS,
  STATE_MAX_BYTES,
  STATE_MAX_USABLE_IDS,
  classifyStatus,
  fingerprintModels,
  isNonEmpty,
  modelSignature,
  planCatalog,
  sanitizeAdvertised,
  sanitizeLastRun,
  sanitizeModelStates,
  sanitizeNegatives,
  toModel,
} from './catalog.js'

/** Route key inside llm-pi-ai's `providers` dict. */
export const CC_ROUTE = 'commandcode'
/** Command Code's OpenAI-compatible endpoint; the route may override it. */
const DEFAULT_BASE = 'https://api.commandcode.ai/provider/v1'

/** URLs compare with the noise removed: case and a trailing slash. */
function normalizeBase(url) {
  return String(url ?? '').trim().replace(/\/+$/, '').toLowerCase()
}
/** Credential the route names; pi-ai has no built-in catalog for this route. */
const DEFAULT_CREDENTIAL = 'COMMANDCODE_API_KEY'
const PI_AI = '@deepseek-ai/dsh-llm-pi-ai'
/** Every probe below talks Chat Completions, so that is what the route promises. */
const ROUTE_API = 'openai-completions'

/** Probe tuning: a liveness check, not a benchmark. */
const PROBE_CONCURRENCY = 6
const PROBE_TIMEOUT_MS = 15_000
/**
 * Pause each worker takes between two of its own probes. Per-worker only: the
 * aggregate burst is still up to PROBE_CONCURRENCY requests whenever the queue
 * is that deep — this throttles one worker, not the fleet.
 */
const PROBE_GAP_MS = 120
const PROBE_MAX_TOKENS = 8
/**
 * Relays disagree on the token-limit parameter name: current OpenAI-compatible
 * models take `max_completion_tokens`, older ones only `max_tokens`. A 400 that
 * complains about a parameter says nothing about the model itself, so the
 * probe retries with the next spelling before that status may blacklist
 * anything.
 */
const PROBE_TOKEN_PARAMS = ['max_completion_tokens', 'max_tokens']
/** A 400 matching this is a parameter/spelling complaint, not a model verdict. */
const PARAM_REJECTION_RE = /max_completion_tokens|max_tokens|unsupported (?:parameter|value|field)|unrecognized|unknown (?:parameter|field|argument)|invalid (?:parameter|param|field|argument)/i

const STATE_VERSION = 1
/** Where the catalog cache, verdicts and last run survive a restart. Resolved
 *  per call so a test can retarget it via the env override after module load. */
function stateFile() {
  return process.env.COMMANDCODE_BUDDY_STATE
    || join(homedir(), '.dsh', 'commandcode-buddy-state.json')
}

function now() {
  return new Date().toISOString()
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

function timeoutSignal(ms, extra) {
  const timeout = AbortSignal.timeout(ms)
  if (extra && typeof AbortSignal.any === 'function') return AbortSignal.any([timeout, extra])
  // Older runtimes have no AbortSignal.any: drop the extra signal rather than
  // making every request fail before it starts.
  return timeout
}

function readPersistedState() {
  try {
    const text = readFileSync(stateFile(), 'utf8')
    if (text.length > STATE_MAX_BYTES) return null
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') return null
    // A state file written by an incompatible release is ignored rather than
    // half-trusted: the defaults it would silently override are worse.
    if (Number(parsed.v) !== STATE_VERSION) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Mount the Command Code probe service.
 *
 * @param ctx - the plugin's Cordis context; needs configEditor, credentials.
 * @param options.relay - `{ fetch }` shared with the opencode-go half.
 * @param options.version - package version, appended to the user agent.
 * @param options.log - `(level, message)` sink; the shared log panel prefixes it.
 * @param options.editRoute - optional `configEditor.edit` wrapper (see
 *   `outsideHmr` in index.js) that escapes an ambient HMR transaction; tests
 *   and alternate hosts may omit it to use the editor directly.
 * @returns {{ run, status, abort, dispose }} — `run` is called by the shared
 *   refresh (manual and scheduled), `status` by the settings card, and
 *   `dispose` with the fiber's teardown so no probe outlives the plugin.
 */
export function mountCommandCode(ctx, { relay, version = '0.0.0', log, editRoute = null } = {}) {
  const editor = ctx.configEditor
  const credentials = ctx.credentials
  const userAgent = `opencodego-buddy/${version}`
  const persisted = readPersistedState()

  let catalogCache = persisted?.catalog && typeof persisted.catalog === 'object'
      && Array.isArray(persisted.catalog.usableIds)
    ? {
        fingerprint: String(persisted.catalog.fingerprint ?? ''),
        usableIds: persisted.catalog.usableIds.filter(isNonEmpty).slice(0, STATE_MAX_USABLE_IDS),
        at: Number(persisted.catalog.at) > 0 ? Number(persisted.catalog.at) : 0,
      }
    : null
  let negatives = sanitizeNegatives(persisted?.negatives, Date.now())
  let modelStates = sanitizeModelStates(persisted?.models)
  let lastRun = sanitizeLastRun(persisted?.lastRun)
  let lastAdvertised = sanitizeAdvertised(persisted?.advertised)

  let running = false
  let progress = null
  let activeAbort = null
  let disposed = false

  function pushLog(level, message) {
    try {
      if (typeof log === 'function') log(level, message)
    } catch {
      // A broken log sink must never fail the run that is reporting to it.
    }
  }

  /**
   * Write the state file through a pid-suffixed temp name. A failed write is
   * not fatal: the next run simply writes again.
   */
  function persistNow() {
    const tmp = `${stateFile()}.tmp.${process.pid}`
    try {
      mkdirSync(dirname(stateFile()), { recursive: true })
      const body = JSON.stringify({
        v: STATE_VERSION,
        catalog: catalogCache,
        negatives: sanitizeNegatives(negatives, Date.now()),
        models: modelStates,
        lastRun,
        // The read side caps at 1 MiB; cap the write side too, or a relay that
        // ever lists thousands of ids would push the file past the read gate
        // and the next start would silently discard all Command Code state.
        advertised: lastAdvertised.slice(0, STATE_MAX_USABLE_IDS),
      })
      if (body.length > STATE_MAX_BYTES) {
        pushLog('warn', `状态体积超过 ${STATE_MAX_BYTES} 字节，本次未写入 ${stateFile()}`)
        return
      }
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, stateFile())
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* never written, or already renamed */ }
      pushLog('warn', `状态持久化不可用（${stateFile()}）：${error?.message ?? error}`)
    }
  }

  /**
   * Locate the llm-pi-ai entry that carries the commandcode route.
   *
   * Identity is the provider URL, not the key name: any provider whose
   * baseURL is the Command Code endpoint is this route whatever it is named.
   * The `commandcode` key stays a fallback for existing configs that omit
   * baseURL or point the named route at a mirror. Nothing matching means the
   * route is not configured, and the caller says so with the URL to configure.
   */
  function findRouteEntry() {
    if (!editor || typeof editor.configuration !== 'function') {
      throw new Error('configEditor 不可用，无法写入 Command Code 模型目录')
    }
    const seen = []
    let withoutRoute = null
    for (const { entry, inherited, override } of editor.configuration()) {
      const opts = entry && entry.options
      const name = opts && (opts.name ?? opts.id)
      seen.push(name ? String(name) : '(unnamed)')
      if (!name || !(name === PI_AI || String(name).includes('dsh-llm-pi-ai'))) continue
      const current = { ...(inherited ?? {}), ...(override ?? {}) }
      const providers = current.providers && typeof current.providers === 'object' ? current.providers : {}
      const byUrl = Object.entries(providers).find(([, value]) =>
        value && typeof value === 'object'
        && normalizeBase(value.baseURL) === normalizeBase(DEFAULT_BASE))
      if (byUrl) return { entry, route: byUrl[1], routeKey: byUrl[0] }
      if (providers[CC_ROUTE] && typeof providers[CC_ROUTE] === 'object') {
        return { entry, route: providers[CC_ROUTE], routeKey: CC_ROUTE }
      }
      if (!withoutRoute) withoutRoute = entry
    }
    if (withoutRoute) {
      throw new Error(`llm-pi-ai 已找到，但缺少 commandcode 路由：请把供应商的 baseURL 配置为 ${DEFAULT_BASE}（或保留 commandcode 路由名）`)
    }
    throw new Error(`找不到 llm-pi-ai 插件；已扫描：${seen.slice(0, 12).join(', ')}`)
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

  /** The model the agent currently defaults to on this route, when one is set. */
  function currentDefaultModel() {
    try {
      // Read through the owning service instead of matching config-entry names:
      // the selection may come from a volatile settings layer, not the patch.
      const svc = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
      const selected = typeof svc?.currentSelection === 'function' ? svc.currentSelection() : null
      if (!selected || String(selected.provider ?? '') !== CC_ROUTE || !isNonEmpty(selected.model)) return null
      return String(selected.model)
    } catch {
      // A missing default-model service only costs us the warning below.
    }
    return null
  }

  /** One probe attempt with an explicit token-limit parameter name. */
  async function probeOnce(key, base, id, signal, tokenParam) {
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
          [tokenParam]: PROBE_MAX_TOKENS,
        }),
        signal,
      })
      const text = await res.text()
      const ms = Date.now() - started
      if (res.ok) return { id, status: res.status, kind: 'ok', note: '', ms }
      let note = ''
      try {
        const j = JSON.parse(text)
        note = `${j?.error?.type ?? j?.error?.code ?? ''}: ${j?.error?.message ?? ''}`.trim().slice(0, 160)
      } catch {
        note = text.replace(/\s+/g, ' ').slice(0, 120)
      }
      return { id, status: res.status, kind: classifyStatus(res.status), note, ms }
    } catch (error) {
      const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      return {
        id,
        status: 0,
        kind: 'soft',
        note: aborted ? `超时（>${PROBE_TIMEOUT_MS / 1000}s）` : `请求失败 ${error?.message ?? error}`,
        ms: Date.now() - started,
      }
    }
  }

  /**
   * Probe one model. A 400 that names a token-limit parameter is retried with
   * the other spelling; if every spelling is rejected on parameter grounds the
   * failure stays `soft`, because a request-shape complaint is not a model
   * verdict.
   */
  async function probe(key, base, id, signal) {
    let result = await probeOnce(key, base, id, signal, PROBE_TOKEN_PARAMS[0])
    if (result.status !== 400 || !PARAM_REJECTION_RE.test(result.note)) return result
    for (const tokenParam of PROBE_TOKEN_PARAMS.slice(1)) {
      result = await probeOnce(key, base, id, signal, tokenParam)
      if (result.kind === 'ok') return result
      if (result.status !== 400 || !PARAM_REJECTION_RE.test(result.note)) return result
    }
    return { ...result, kind: 'soft', note: `${result.note}（参数不被接受，稍后重试）` }
  }

  /** Route id → display name, from the configured entries. */
  function configuredNames(route) {
    const names = new Map()
    for (const entry of Array.isArray(route?.models) ? route.models : []) {
      if (entry && typeof entry === 'object' && isNonEmpty(entry.id) && isNonEmpty(entry.name)) {
        names.set(String(entry.id), String(entry.name))
      }
    }
    return names
  }

  /** Full table for the settings card: every known model with its verdict. */
  function buildModelList() {
    let configured = []
    let routeError = null
    let names = new Map()
    try {
      const found = findRouteEntry()
      configured = routeIds(found.route)
      names = configuredNames(found.route)
    } catch (error) {
      routeError = error?.message ? String(error.message) : String(error)
    }
    const configSet = new Set(configured)

    const known = []
    const seen = new Set()
    const push = (id, name) => {
      const key = String(id || '')
      if (!isNonEmpty(key) || seen.has(key)) return
      seen.add(key)
      known.push({ id: key, name: isNonEmpty(name) ? String(name) : key })
    }
    for (const m of lastAdvertised) push(m.id, m.name)
    for (const id of Object.keys(modelStates)) push(id, id)
    for (const id of configured) push(id, names.get(id) || id)
    for (const id of (catalogCache?.usableIds || [])) push(id, id)

    const nowMs = Date.now()
    const models = known.map(({ id, name }) => {
      const st = modelStates[id]
      const neg = negatives[id]
      let kind = st?.kind || 'unknown'
      let status = st?.status || 0
      let note = st?.note || ''
      let ms = Number(st?.ms) || 0
      let at = Number(st?.at) || 0

      if (!st && neg && Number(neg.until) > nowMs) {
        kind = neg.hard ? 'excluded' : 'slow'
        status = Number(neg.status) || 0
        note = neg.reason || ''
        at = 0
      }
      if (!st && !neg && Array.isArray(catalogCache?.usableIds) && catalogCache.usableIds.includes(id)) {
        kind = 'carried'
        status = 200
        note = '在可用缓存中'
        at = Number(catalogCache?.at) || 0
      }
      return {
        id,
        name,
        inConfig: configSet.has(id),
        kind,
        status,
        note,
        ms,
        at: at ? new Date(at).toISOString() : null,
      }
    })

    const rank = { ok: 0, carried: 0, slow: 1, dead: 2, excluded: 2, unknown: 3 }
    models.sort((a, b) => (rank[a.kind] ?? 3) - (rank[b.kind] ?? 3) || a.id.localeCompare(b.id))

    const okCount = models.filter((m) => m.kind === 'ok' || m.kind === 'carried').length
    return {
      models,
      routeError,
      counts: {
        total: models.length,
        ok: okCount,
        dead: models.filter((m) => m.kind === 'dead').length,
        slow: models.filter((m) => m.kind === 'slow').length,
        excluded: models.filter((m) => m.kind === 'excluded').length,
        inConfig: configured.length,
      },
    }
  }

  /** Write the kept ids into the route; returns the diff. */
  async function writeCatalog(ids, advertised) {
    const { entry, route, routeKey } = findRouteEntry()
    const existing = Array.isArray(route.models) ? route.models : []
    const oldById = new Map()
    for (const item of existing) {
      const id = typeof item === 'string' ? item : item && item.id
      if (isNonEmpty(id)) oldById.set(String(id), item)
    }
    const byId = new Map()
    for (const m of advertised) {
      if (m && isNonEmpty(m.id)) byId.set(String(m.id), m)
    }
    const models = ids.map((id) => {
      const prev = oldById.get(id)
      // A configured entry is the only trustworthy source of capacities the
      // relay does not advertise (maxTokens, input modalities, compat flags).
      if (prev && typeof prev === 'object') return { ...prev, id }
      return toModel(byId.get(id) ?? { id })
    }).filter((m) => isNonEmpty(m.id))
    if (models.length === 0) throw new Error('没有可用模型，拒绝写入空目录')

    const api = isNonEmpty(route.api) ? route.api : ROUTE_API
    const baseURL = isNonEmpty(route.baseURL) ? route.baseURL : DEFAULT_BASE
    const changed = !isNonEmpty(route.api)
      || !isNonEmpty(route.baseURL)
      || modelSignature(existing) !== modelSignature(models)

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
        return {
          ...base,
          providers: { ...providers, [routeKey]: { ...currentRoute, api, baseURL, models } },
        }
      })
    }

    const oldIds = [...oldById.keys()]
    return {
      changed,
      count: models.length,
      added: ids.filter((id) => !oldById.has(id)),
      removed: oldIds.filter((id) => !ids.includes(id)),
      api,
      baseURL,
    }
  }

  /**
   * One pass over the subscription: fetch the advertised catalog, probe what
   * needs probing, write the survivors. Called by the shared refresh (manual
   * and scheduled) — this module owns no schedule of its own.
   */
  async function run({ trigger = '手动', force = false, listOnly = false } = {}) {
    if (disposed) return { started: false, reason: 'disposed' }
    if (running) {
      pushLog('warn', '已有探活任务在运行，忽略本次触发')
      return { started: false, reason: 'running' }
    }
    running = true
    const abortController = new AbortController()
    activeAbort = abortController
    const started = Date.now()
    pushLog('info', `探活开始（${trigger}${force ? '，强制全量' : ''}）`)
    /** Set once the route exists; a missing route must not write a state file. */
    let routeFound = false
    /** Verdicts as they were before this pass, restored when the pass fails. */
    let statesBeforeRun = null

    try {
      const { route } = findRouteEntry()
      routeFound = true
      statesBeforeRun = { ...modelStates }
      const base = routeBase(route)
      // The route's own entries count as "already in the catalog": on a
      // state-less first run a transient failure must keep them, exactly like
      // a cached id. (Without this, the first CC run could drop a configured
      // model that merely hit a 500 — the rule the README promises.)
      const configuredIds = routeIds(route)
      const key = await resolveKey(credentialName(route))
      pushLog('info', `已读取 ${credentialName(route)}`)

      const res = await relay.fetch(`${base}/models`, {
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          'user-agent': userAgent,
        },
        signal: timeoutSignal(45_000, abortController.signal),
      })
      if (!res.ok) throw new Error(`GET /models 返回 ${res.status}`)
      const body = await res.json()
      if (!Array.isArray(body.data)) throw new Error('/models 响应缺少 data 数组')
      const advertised = body.data.filter((m) => m && isNonEmpty(m.id))
      const ids = [...new Set(advertised.map((m) => String(m.id)))]
      lastAdvertised = ids.map((id) => {
        const m = advertised.find((x) => String(x.id) === id)
        return { id, name: m && isNonEmpty(m.name) ? String(m.name) : id }
      })
      pushLog('info', `订阅列表：${advertised.length} 个模型`)

      if (listOnly) {
        const completedAt = Date.now()
        lastRun = {
          at: now(),
          elapsedMs: completedAt - started,
          ok: true,
          error: '',
          total: advertised.length,
          usable: catalogCache?.usableIds.length ?? 0,
          probed: 0,
          count: advertised.length,
          added: [],
          removed: [],
          changed: false,
          listOnly: true,
          trigger,
        }
        persistNow()
        pushLog('info', `仅刷新列表完成：获取到 ${advertised.length} 个模型（未执行探活）`)
        return { started: true, ...lastRun }
      }

      const fingerprint = fingerprintModels(advertised)
      const plannedAt = Date.now()
      const plan = planCatalog({
        advertisedIds: ids,
        negatives,
        prevUsable: catalogCache?.usableIds ?? [],
        force,
        cacheAt: catalogCache?.at ?? 0,
        cacheFingerprint: catalogCache?.fingerprint ?? '',
        fingerprint,
        now: plannedAt,
      })

      for (const skipped of plan.skipped) {
        pushLog('info', `跳过 ${skipped.id}（${skipped.reason}）`)
      }
      pushLog('info', `复用 ${plan.carry.length} 个，待探活 ${plan.probe.length} 个${plan.trusted ? '（目录未变化）' : ''}`)

      const runStamp = Date.now()
      for (const id of plan.carry) {
        modelStates[id] = { ...(modelStates[id] || {}), kind: 'carried', status: 200, note: '沿用上次可用结果', ms: modelStates[id]?.ms || 0, at: runStamp }
      }
      for (const skipped of plan.skipped) {
        modelStates[skipped.id] = {
          ...(modelStates[skipped.id] || {}),
          kind: 'excluded',
          status: 0,
          note: skipped.reason || '已排除',
          ms: 0,
          at: runStamp,
        }
      }

      const queue = plan.probe
      const total = queue.length
      progress = { phase: total > 0 ? 'probing' : 'writing', done: 0, total }
      if (total > 0) {
        pushLog('info', `开始探活 ${total} 个模型（${PROBE_CONCURRENCY} 并发，${PROBE_TIMEOUT_MS / 1000}s 超时）…`)
      }

      const results = []
      let cursor = 0
      let done = 0
      /** A 401 is a credential fault: stop probing, store no verdicts. */
      let authFailed = false
      const workers = Math.min(PROBE_CONCURRENCY, Math.max(1, total))
      await Promise.all(Array.from({ length: workers }, async () => {
        for (;;) {
          if (abortController.signal.aborted || authFailed) return
          const index = cursor
          cursor += 1
          if (index >= queue.length) return
          const id = queue[index]
          const r = await probe(key, base, id, timeoutSignal(PROBE_TIMEOUT_MS, abortController.signal))
          if (abortController.signal.aborted) return
          if (r.status === 401) {
            authFailed = true
            return
          }
          results.push(r)
          const probeKind = r.kind === 'ok' ? 'ok' : r.kind === 'hard' ? 'dead' : 'slow'
          modelStates[r.id] = { kind: probeKind, status: r.status || 0, note: r.note || '', ms: Number(r.ms) || 0, at: Date.now() }
          done += 1
          progress = { phase: 'probing', done, total }
          if (r.kind === 'ok') {
            pushLog('info', `[${done}/${total}] ✓ ${id}`)
          } else {
            const kind = r.status === 0 ? '网络异常' : `HTTP ${r.status}`
            pushLog('warn', `[${done}/${total}] ✗ ${id}（${kind}）：${r.note || '无说明'}`)
          }
          if (PROBE_GAP_MS > 0) await sleep(PROBE_GAP_MS, abortController.signal)
        }
      }))

      if (abortController.signal.aborted) throw new Error('探活已取消')
      if (authFailed) {
        throw new Error('鉴权失败（HTTP 401），本次结果未写入，原有目录保持不变')
      }

      const completedAt = Date.now()
      const nextNegatives = { ...negatives }
      const usable = new Set(plan.carry)
      // Seed the route's configured ids before folding in the verdicts: a model
      // that was already in the catalog must survive a transient failure even
      // when this is the very first run (no usable cache yet). A hard negative
      // still wins, so a model known to be refused is not resurrected.
      for (const id of ids) {
        if (!configuredIds.includes(id)) continue
        const neg = negatives[id]
        if (neg && neg.hard === true && Number(neg.until) > completedAt) continue
        usable.add(id)
      }
      for (const r of results) {
        if (r.kind === 'ok') {
          usable.add(r.id)
          delete nextNegatives[r.id]
          continue
        }
        if (r.kind === 'hard') {
          usable.delete(r.id)
          nextNegatives[r.id] = {
            hard: true,
            until: completedAt + NEG_HARD_MS,
            status: r.status,
            reason: r.note || `HTTP ${r.status}`,
          }
        } else if (r.kind === 'soft') {
          // Keep a carried-over model: a 429/timeout says nothing about the
          // model being gone, only that this probe could not confirm it.
          nextNegatives[r.id] = {
            hard: false,
            until: completedAt + NEG_SOFT_MS,
            status: r.status,
            reason: r.note || (r.status ? `HTTP ${r.status}` : '网络异常'),
          }
        }
      }
      const pruned = sanitizeNegatives(nextNegatives, completedAt)
      const usableIds = ids.filter((id) => usable.has(id)
        && !(pruned[id] && pruned[id].hard && pruned[id].until > completedAt))

      // The catalog is replaced wholesale, so a default model the probes could
      // not reach disappears from the selector. Say so before the list is gone.
      const preferred = currentDefaultModel()
      if (preferred && !usableIds.includes(preferred)) {
        pushLog('warn', `当前默认模型 ${preferred} 不在本次可用列表中，刷新后请到模型选择器改选`)
      }

      progress = { phase: 'writing', done: total, total }
      pushLog('info', `探活完成：可用 ${usableIds.length}，排除 ${ids.length - usableIds.length}，正在核对配置…`)

      const write = await writeCatalog(usableIds, advertised)
      catalogCache = { fingerprint, usableIds, at: completedAt }
      negatives = pruned
      lastRun = {
        at: now(),
        elapsedMs: completedAt - started,
        ok: true,
        error: '',
        total: advertised.length,
        usable: write.count,
        probed: total,
        count: write.count,
        added: write.added,
        removed: write.removed,
        changed: write.changed,
        trigger,
      }
      persistNow()
      pushLog('info', write.changed
        ? `已写入 ${write.count} 个模型到 commandcode 路由（api=${write.api}，baseURL=${write.baseURL}，经 configEditor）`
        : `目录无变化（${write.count} 个模型），跳过配置写入`)
      return { started: true, ...lastRun }
    } catch (error) {
      if (disposed) return { started: false, reason: 'disposed' }
      // A failed pass wrote no catalog, so its per-model verdicts must not be
      // persisted either: the table would claim fresh results while the route
      // still holds the old list.
      if (statesBeforeRun) modelStates = statesBeforeRun
      const message = abortController.signal.aborted
        ? '探活已取消'
        : (error && error.message ? error.message : String(error))
      pushLog('error', `探活失败：${message}`)
      lastRun = {
        at: now(),
        elapsedMs: Date.now() - started,
        ok: false,
        error: message,
        total: lastAdvertised.length,
        usable: 0,
        probed: 0,
        trigger,
      }
      // A missing route is a settings problem, not catalog history: writing it
      // would litter ~/.dsh with an error row on every profile that has no
      // commandcode route configured. Status already reports routeError.
      if (routeFound) persistNow()
      return { started: true, ...lastRun }
    } finally {
      running = false
      progress = null
      activeAbort = null
    }
  }

  /** Cancel the running pass, if any. */
  function abort() {
    if (!running || !activeAbort) return { aborted: false }
    try {
      activeAbort.abort()
    } catch {
      return { aborted: false }
    }
    pushLog('warn', '收到取消请求，正在中止 Command Code 探活…')
    return { aborted: true }
  }

  /** Stop everything: called with the fiber's teardown. */
  function dispose() {
    disposed = true
    if (running) abort()
  }

  /** Snapshot for the settings card and the shared status poll. */
  function status() {
    let route = null
    let routeError = null
    try {
      const found = findRouteEntry()
      route = {
        baseURL: routeBase(found.route),
        apiKeyEnv: credentialName(found.route),
        modelCount: routeIds(found.route).length,
      }
    } catch (error) {
      routeError = error?.message ? String(error.message) : String(error)
    }
    const list = buildModelList()
    return {
      running,
      progress: progress ? { ...progress } : null,
      models: list.models,
      counts: list.counts,
      lastRun: lastRun ? { ...lastRun } : null,
      route,
      routeError: routeError || list.routeError,
    }
  }

  return { run, status, abort, dispose }
}
