/**
 * Hybrid model combos: the 混合 page's host half.
 *
 * Ported from the standalone dsh-hybrid-models bundle (0.4.0) so the combos
 * live in this plugin's own card and share its state file conventions. A combo
 * names a **planner** route (the model the conversation actually talks to), an
 * **executor** route (where delegated `subagent` steps run) and an optional
 * **reviewer** route. Each saved combo becomes a selectable model
 * `hybrid/<name>`; selecting it injects the orchestration protocol
 * (plan → delegate → review) into the stream and proxies the call to the
 * planner route.
 *
 * Why this owns its own state file: the combos are edited from the panel at
 * any moment and read on every model call, so they must be one atomic write
 * away from being correct — same contract as the catalog cache and the NVIDIA
 * verdicts. It is a different file so a combo edit never waits behind the
 * usage ledger's sample ring.
 *
 * Accounting note that shapes the wrapper in index.js: a hybrid call is
 * recorded once, as `hybrid/<profile>`. The call it delegates to the planner
 * route is marked with HYBRID_INNER and deliberately *not* recorded again —
 * the same tokens would otherwise appear under two routes and the usage page's
 * totals would read double.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const HYBRID_ROUTE = 'hybrid'
/**
 * Marks a stream call this module delegates to a planner route, so the usage
 * ledger counts the combo once instead of twice. A Symbol rather than a string
 * property: it is invisible to JSON, to `Object.keys`, and to any provider that
 * walks the options it is handed.
 */
export const HYBRID_INNER = Symbol('opencodego-buddy.hybridInner')
/** Cap the persisted shape: a combo list is hand-edited, not machine-generated. */
const MAX_PROFILES = 50
const MAX_NAME_LEN = 64
const MAX_TEXT_LEN = 4000
const HYBRID_VERSION = 1

const HYBRID_FILE = process.env.OPENCODEGO_BUDDY_HYBRID_FILE
  || join(homedir(), '.dsh', 'opencodego-buddy-hybrid.json')

const MODES = ['plan-then-execute', 'plan-execute-review']

/**
 * Built-in combos, used until the panel writes its own list. They carry empty
 * routes on purpose: a preset that silently picked a model would spend money
 * the reader never chose.
 */
export const DEFAULT_PROFILES = [
  {
    name: 'research-spec',
    title: 'Research spec (planner + executor + reviewer)',
    description: 'Planner 定义研究问题与验收标准；executor 收集证据；reviewer 追问缺口与矛盾。',
    mode: 'plan-execute-review',
    planner: { provider: '', model: '', reasoningEffort: '' },
    executor: { provider: '', model: '', reasoningEffort: '' },
    reviewer: { provider: '', model: '', reasoningEffort: '' },
    instructions: 'Use for research/spec tasks. Planner outputs scope, questions, and acceptance criteria. Executor subagents collect sources and draft sections. Reviewer challenges missing evidence and contradictions.',
  },
  {
    name: 'code-plan-exec',
    title: 'Code plan + execute',
    description: 'Planner 把工作拆成可验证的小步；executor 每个子代理只实现一步。',
    mode: 'plan-then-execute',
    planner: { provider: '', model: '', reasoningEffort: '' },
    executor: { provider: '', model: '', reasoningEffort: '' },
    reviewer: { provider: '', model: '', reasoningEffort: '' },
    instructions: 'Use for coding tasks. Planner produces a step plan with file targets and tests. Executor subagents implement only the assigned step and report diff/tests.',
  },
  {
    name: 'bug-hunt-fix',
    title: 'Bug hunt + fix',
    description: 'Planner 定位根因；executor 打最小修复并跑验证。',
    mode: 'plan-then-execute',
    planner: { provider: '', model: '', reasoningEffort: '' },
    executor: { provider: '', model: '', reasoningEffort: '' },
    reviewer: { provider: '', model: '', reasoningEffort: '' },
    instructions: 'Use for debugging. Planner reproduces/isolates cause and defines acceptance test. Executor applies the smallest fix and runs the test.',
  },
  {
    name: 'fast-draft-deep-review',
    title: 'Fast draft + deep review',
    description: 'executor 快速起草；更强的 reviewer 校验正确性与风险。',
    mode: 'plan-execute-review',
    planner: { provider: '', model: '', reasoningEffort: '' },
    executor: { provider: '', model: '', reasoningEffort: '' },
    reviewer: { provider: '', model: '', reasoningEffort: '' },
    instructions: 'Use for high-stakes answers. Draft quickly with executor, then run reviewer subagent to falsify claims, check edge cases, and request missing evidence before final answer.',
  },
]

// ── pure helpers (no ctx, no io: the tests drive these directly) ──────────

export function normalizeRoute(route) {
  const r = route && typeof route === 'object' ? route : {}
  return {
    provider: String(r.provider || '').trim(),
    model: String(r.model || '').trim(),
    reasoningEffort: String(r.reasoningEffort || '').trim(),
  }
}

export function hasRoute(route) {
  return !!(route && route.provider && route.model)
}

export function routeLabel(route) {
  if (!hasRoute(route)) return '(未设置)'
  return `${route.provider}/${route.model}${route.reasoningEffort ? ` @${route.reasoningEffort}` : ''}`
}

function clip(value, max) {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) : text
}

export function normalizeProfiles(list) {
  const items = Array.isArray(list) && list.length > 0 ? list : DEFAULT_PROFILES
  const out = []
  const seen = new Set()
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue
    const name = String(raw.name || '').trim().slice(0, MAX_NAME_LEN)
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      title: clip(raw.title || name, 200),
      description: clip(raw.description || '', 400),
      mode: MODES.includes(raw.mode) ? raw.mode : 'plan-then-execute',
      planner: normalizeRoute(raw.planner),
      executor: normalizeRoute(raw.executor),
      reviewer: normalizeRoute(raw.reviewer),
      instructions: clip(raw.instructions || '', MAX_TEXT_LEN),
    })
    if (out.length >= MAX_PROFILES) break
  }
  return out
}

export function findProfile(profiles, name) {
  return profiles.find((p) => p.name === name) || null
}

export function pickActiveName(profiles, requested) {
  if (requested && findProfile(profiles, requested)) return requested
  return profiles[0]?.name || DEFAULT_PROFILES[0].name
}

export function profileSummary(p, activeName) {
  return {
    name: p.name,
    title: p.title,
    description: p.description,
    mode: p.mode,
    active: p.name === activeName,
    planner: routeLabel(p.planner),
    executor: routeLabel(p.executor),
    reviewer: routeLabel(p.reviewer),
    hasReviewer: hasRoute(p.reviewer),
    hasExecutor: hasRoute(p.executor),
  }
}

/** The orchestration protocol the planner is told to follow. */
export function renderProtocol(profile) {
  if (!profile) return ''
  const lines = []
  lines.push(`Active hybrid profile: ${profile.title || profile.name} (${profile.name})`)
  lines.push(`Mode: ${profile.mode}`)
  lines.push(`Planner route: ${routeLabel(profile.planner)}`)
  lines.push(`Executor route: ${routeLabel(profile.executor)}`)
  lines.push(`Reviewer route: ${routeLabel(profile.reviewer)}`)
  if (profile.instructions) lines.push(`Profile instructions: ${profile.instructions}`)
  lines.push('Orchestration protocol (follow when this profile is active):')
  lines.push('1. Plan first (planner role). Produce a short numbered plan with acceptance criteria and which steps can run independently.')
  lines.push('2. Delegate execution. For each independent execution step, call the `subagent` tool with a self-contained prompt. '
    + (hasRoute(profile.executor)
      ? `Use executor route provider=${profile.executor.provider} model=${profile.executor.model}${profile.executor.reasoningEffort ? ` reasoning_effort=${profile.executor.reasoningEffort}` : ''}.`
      : 'Use the default subagent model (executor route not configured).'))
  lines.push('3. Prefer parallel subagents for independent steps; do not delegate trivial one-line work.')
  lines.push('4. Integrate results. Verify outputs against acceptance criteria; if something is missing, run a focused follow-up subagent.')
  if (profile.mode === 'plan-execute-review' || hasRoute(profile.reviewer)) {
    const reviewer = hasRoute(profile.reviewer)
      ? `Use reviewer route provider=${profile.reviewer.provider} model=${profile.reviewer.model}${profile.reviewer.reasoningEffort ? ` reasoning_effort=${profile.reviewer.reasoningEffort}` : ''}.`
      : 'Use a subagent for review (reviewer route not configured).'
    lines.push('5. Review pass. Before final answer, run a reviewer subagent to challenge gaps/contradictions, then fix issues. ' + reviewer)
    lines.push('6. Final answer. Report plan, what was delegated, key evidence/results, and any unresolved risks.')
  } else {
    lines.push('5. Final answer. Report plan, what was delegated, key evidence/results, and any unresolved risks.')
  }
  lines.push('When calling subagent for this profile, include the exact route fields shown above when present. Do not claim delegation happened unless the subagent tool was actually called.')
  return lines.join('\n')
}

export function routeForDelegation(route) {
  if (!hasRoute(route)) return null
  const out = { provider: route.provider, model: route.model }
  if (route.reasoningEffort) out.reasoning_effort = route.reasoningEffort
  return out
}

/** State shape the file holds. */
export function sanitizeHybrid(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const profiles = normalizeProfiles(Array.isArray(raw.profiles) ? raw.profiles : [])
  return {
    profiles,
    activeProfile: pickActiveName(profiles, String(raw.activeProfile || '')),
    injectPrompt: raw.injectPrompt !== false,
    exposeTool: raw.exposeTool !== false,
  }
}

/** Validate a combo coming from the panel; returns {ok, error} or {ok, profile}. */
export function validateProfile(input, existing = []) {
  if (!input || typeof input !== 'object') return { ok: false, error: '组合内容不是对象' }
  const name = String(input.name || '').trim().slice(0, MAX_NAME_LEN)
  if (!name) return { ok: false, error: '组合名不能为空' }
  // Editing the row you started from keeps its name; any other clash is a real
  // duplicate, because the panel offers no way to rename into a taken name.
  const original = String(input.__original || '').trim()
  if (existing.some((p) => p.name === name && p.name !== original)) {
    return { ok: false, error: `组合名已存在：${name}` }
  }
  const mode = MODES.includes(input.mode) ? input.mode : 'plan-then-execute'
  const profile = {
    name,
    title: clip(input.title || name, 200),
    description: clip(input.description || '', 400),
    mode,
    planner: normalizeRoute(input.planner),
    executor: normalizeRoute(input.executor),
    reviewer: normalizeRoute(input.reviewer),
    instructions: clip(input.instructions || '', MAX_TEXT_LEN),
  }
  if (!hasRoute(profile.planner)) {
    return { ok: false, error: 'planner 必须设置 provider 与 model——对话本身就跑在它上面' }
  }
  if (mode === 'plan-execute-review' && !hasRoute(profile.reviewer)) {
    return { ok: false, error: '规划-执行-复核 模式需要 reviewer 路由' }
  }
  return { ok: true, profile }
}

// ── persistence ───────────────────────────────────────────────────────────

function readPersisted(file = HYBRID_FILE) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    // Absent is the normal first run: the built-in presets carry the page.
    return null
  }
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') return null
    if (Number(parsed.v) !== HYBRID_VERSION) return null
    return sanitizeHybrid(parsed)
  } catch {
    return null
  }
}

export function mountHybrid(ctx, { version = '0.0.0', namespace = 'hybpanel', serviceKey = 'hybridPanel', file = HYBRID_FILE } = {}) {
  const persisted = readPersisted(file) || sanitizeHybrid({})
  let state = { ...persisted }
  /** Session-local override set through the tool's `select` action. */
  let activeOverride = ''

  function readProfiles() {
    return normalizeProfiles(state.profiles)
  }
  function readActiveName() {
    const profiles = readProfiles()
    if (activeOverride && findProfile(profiles, activeOverride)) return activeOverride
    return pickActiveName(profiles, state.activeProfile)
  }
  function getActive() {
    const profiles = readProfiles()
    return findProfile(profiles, readActiveName()) || profiles[0]
  }

  function persist() {
    const tmp = `${file}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(tmp, `${JSON.stringify({ v: HYBRID_VERSION, ...state })}\n`, 'utf8')
      renameSync(tmp, file)
    } catch {
      // A combo that cannot be saved is still a combo for this session: the
      // adapter reads memory, the panel reads memory, and the next save retries.
    }
  }

  function mutate(fn) {
    const next = fn({ ...state, profiles: readProfiles().map((p) => ({ ...p })) })
    if (next) {
      state = sanitizeHybrid(next)
      persist()
      try { ctx.emit('llm/models-updated', HYBRID_ROUTE) } catch { /* host may not emit */ }
    }
    return state
  }

  // ── the virtual provider ───────────────────────────────────────────────
  // Every effect returns a disposer, even when the host lacks the service: a
  // caller that collects effect returns to tear them down later (our own tests
  // do) must never be handed undefined.
  ctx.effect(() => {
    const llm = ctx.llm
    if (!llm || typeof llm.registerAdapter !== 'function') return () => {}

    const adapter = {
      providerInfo() {
        return { id: HYBRID_ROUTE, name: '混合模型组合' }
      },
      providerRetryPolicy() { return undefined },
      imageRequestPricing() { return undefined },
      imageRequestTarget(_provider, _model, image) {
        return { width: image.width, height: image.height, maxBytes: image.bytes }
      },
      async prepareCall(provider, model, signal) {
        return {
          model: await adapter.resolveModel(provider, model, signal),
          stream: (options) => adapter.stream(options),
        }
      },
      async listModels() {
        return readProfiles().map((p) => ({
          provider: HYBRID_ROUTE,
          id: p.name,
          name: p.title || p.name,
          description: p.description || `混合组合（${p.mode}）`,
          inputModalities: ['text'],
        }))
      },
      async resolveModel(_provider, model) {
        const p = findProfile(readProfiles(), model) || getActive()
        const planner = p?.planner
        if (hasRoute(planner)) {
          const real = await llm.resolveModelInfo(planner.provider, planner.model)
          return {
            ...real,
            provider: HYBRID_ROUTE,
            id: p.name,
            name: p.title || p.name,
            description: `${p.description ? `${p.description} | ` : ''}planner=${routeLabel(planner)}`,
          }
        }
        return {
          provider: HYBRID_ROUTE,
          id: p?.name || model,
          name: p?.title || p?.name || model,
          description: p?.description || '混合组合（未设置 planner 路由）',
          inputModalities: ['text'],
          context: { contextWindow: 128000 },
        }
      },
      async *stream(options) {
        const p = findProfile(readProfiles(), options.model) || getActive()
        const planner = p?.planner
        if (!hasRoute(planner)) {
          throw new Error(`混合组合「${p?.name || options.model}」没有配置 planner 路由：请在 设置 → 模型目录刷新 → 混合 里设置 planner.provider 与 planner.model。`)
        }
        const protocol = renderProtocol(p)
        const messages = Array.isArray(options.messages) ? [...options.messages] : []
        // Wire-shape system message per the message contract: content must be
        // text ContentBlocks and source must carry kind 'system-prompt', or
        // downstream adapters reject the message.
        const protocolBlock = { type: 'text', text: protocol }
        const systemIndex = messages.findIndex((m) => m?.role === 'system')
        if (systemIndex >= 0) {
          const lead = messages[systemIndex]
          const blocks = Array.isArray(lead.content) ? lead.content : []
          messages[systemIndex] = { ...lead, content: [...blocks, protocolBlock] }
        } else {
          messages.unshift({
            role: 'system',
            id: 'hybrid-orchestration-protocol',
            content: [protocolBlock],
            source: { kind: 'system-prompt' },
          })
        }
        const nextOptions = {
          ...options,
          provider: planner.provider,
          model: planner.model,
          messages,
        }
        if (planner.reasoningEffort) nextOptions.reasoningEffort = planner.reasoningEffort
        // Marked so the usage ledger counts this combo once, under `hybrid`.
        nextOptions[HYBRID_INNER] = true
        yield* llm.stream(nextOptions)
      },
    }

    return llm.registerAdapter([HYBRID_ROUTE], adapter)
  })

  // ── the protocol in the system prompt ─────────────────────────────────
  ctx.effect(() => {
    if (!state.injectPrompt) return () => {}
    const sp = ctx.systemPrompt
    if (!sp || typeof sp.section !== 'function') return () => {}
    const dispose = sp.section({
      name: 'opencodego-buddy-hybrid',
      order: 220,
      text: () => renderProtocol(getActive()),
    })
    return () => (typeof dispose === 'function' ? dispose() : undefined)
  })

  // ── the profile tool the model can consult ────────────────────────────
  ctx.effect(() => {
    if (!state.exposeTool) return () => {}
    const tools = ctx.tools
    if (!tools || typeof tools.register !== 'function') return () => {}

    const def = {
      name: 'hybrid_profile',
      description: '列出或查看混合模型组合（planner/executor/reviewer 路由），并取得可直接用于 subagent 的路由字段。委派任务前先用它确认当前组合。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'active', 'select', 'resolve'],
            description: 'list: 列出组合；active: 当前组合；select: 按名字切换当前组合（仅本会话）；resolve: 返回 executor/reviewer 的委派路由字段。',
          },
          name: { type: 'string', description: '组合名（select 必填；resolve 可省，默认当前组合）。' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            action: { type: 'string' },
            active: { type: 'string' },
            profiles: { type: 'array', items: { type: 'object', properties: {}, additionalProperties: true } },
            profile: { type: 'object', properties: {}, additionalProperties: true },
            planner_route: { type: 'object', properties: {}, additionalProperties: true },
            executor_route: { type: 'object', properties: {}, additionalProperties: true },
            reviewer_route: { type: 'object', properties: {}, additionalProperties: true },
            delegation_hint: { type: 'object', properties: {}, additionalProperties: true },
            protocol: { type: 'string' },
            error: { type: 'string' },
          },
          additionalProperties: true,
        },
        render: () => ({ parts: [] }),
      },
      execute: async (args) => {
        const action = String(args?.action || '')
        const profiles = readProfiles()
        const activeName = readActiveName()
        if (action === 'list') {
          return { ok: true, action, active: activeName, profiles: profiles.map((p) => profileSummary(p, activeName)) }
        }
        if (action === 'select') {
          const name = String(args?.name || '').trim()
          const p = findProfile(profiles, name)
          if (!p) {
            return { ok: false, action, active: activeName, error: `未知组合：${name}`, profiles: profiles.map((x) => x.name) }
          }
          activeOverride = p.name
          return { ok: true, action, active: activeOverride, profile: profileSummary(p, activeOverride) }
        }
        const targetName = String(args?.name || '').trim() || activeName
        const p = findProfile(profiles, targetName) || getActive()
        if (!p) return { ok: false, action, active: activeName, error: '还没有配置任何组合。' }
        const planner = routeForDelegation(p.planner)
        const executor = routeForDelegation(p.executor)
        const reviewer = routeForDelegation(p.reviewer)
        return {
          ok: true,
          action,
          active: activeName,
          profile: profileSummary(p, activeName),
          ...(planner ? { planner_route: planner } : {}),
          ...(executor ? { executor_route: executor } : {}),
          ...(reviewer ? { reviewer_route: reviewer } : {}),
          delegation_hint: executor
            ? { tool: 'subagent', fields: { ...executor, prompt: '<self-contained task>' } }
            : { tool: 'subagent', fields: { prompt: '<self-contained task>' }, note: '未配置 executor 路由，subagent 将使用默认模型选择。' },
          protocol: renderProtocol(p),
        }
      },
    }

    const dispose = ctx.tools.register(def)
    return () => (typeof dispose === 'function' ? dispose() : undefined)
  })

  // ── the panel's service ───────────────────────────────────────────────
  const service = {
    /** Combos, the active one, and the two switches. */
    status() {
      const profiles = readProfiles()
      const activeName = readActiveName()
      return {
        profiles: profiles.map((p) => profileSummary(p, activeName)),
        active: activeName,
        injectPrompt: state.injectPrompt,
        exposeTool: state.exposeTool,
        models: profiles.map((p) => ({
          provider: HYBRID_ROUTE,
          id: p.name,
          name: p.title || p.name,
          description: p.description || `混合组合（${p.mode}）`,
        })),
        route: { provider: HYBRID_ROUTE, modelPrefix: `${HYBRID_ROUTE}/` },
      }
    },

    /**
     * Everything the model picker can offer as a route, grouped by provider.
     * The panel's route fields are typed, not free text: a typo would silently
     * become a combo whose planner fails on the first call.
     */
    async routes() {
      const llm = ctx.llm
      if (!llm || typeof llm.listModels !== 'function') return { groups: [], error: '宿主 LLM 服务不可用' }
      try {
        const models = await llm.listModels()
        const groups = new Map()
        for (const entry of Array.isArray(models) ? models : []) {
          if (!entry || typeof entry !== 'object') continue
          const provider = String(entry.provider || '').trim()
          const id = String(entry.id || entry.model || '').trim()
          if (!provider || !id) continue
          if (!groups.has(provider)) groups.set(provider, [])
          groups.get(provider).push({ id, name: String(entry.name || id) })
        }
        return {
          groups: [...groups].map(([provider, items]) => ({ provider, models: items })).sort((a, b) => a.provider.localeCompare(b.provider)),
        }
      } catch (error) {
        return { groups: [], error: error?.message ? String(error.message) : String(error) }
      }
    },

    /** Create or update one combo. `original` names the row being edited. */
    save(profile) {
      const existing = readProfiles()
      const checked = validateProfile({ ...profile, __original: profile?.__original }, existing)
      if (!checked.ok) return { ok: false, error: checked.error }
      const next = existing.filter((p) => p.name !== checked.profile.name)
      next.push(checked.profile)
      const renamed = checked.profile.name !== String(profile?.__original || '')
      const activeWasRenamed = renamed && state.activeProfile === profile.__original
      mutate((prev) => ({
        ...prev,
        profiles: next,
        activeProfile: activeWasRenamed || !findProfile(next, prev.activeProfile)
          ? checked.profile.name
          : prev.activeProfile,
      }))
      return { ok: true, profile: profileSummary(checked.profile, state.activeProfile) }
    },

    remove(name) {
      const target = String(name || '').trim()
      const profiles = readProfiles()
      if (!findProfile(profiles, target)) return { ok: false, error: `未知组合：${target}` }
      const next = profiles.filter((p) => p.name !== target)
      mutate((prev) => ({
        ...prev,
        profiles: next.length > 0 ? next : normalizeProfiles([]).map((p) => ({ ...p })),
        activeProfile: prev.activeProfile === target ? pickActiveName(next.length > 0 ? next : normalizeProfiles([]), '') : prev.activeProfile,
      }))
      return { ok: true, active: state.activeProfile }
    },

    setActive(name) {
      const target = String(name || '').trim()
      const profiles = readProfiles()
      if (!findProfile(profiles, target)) return { ok: false, error: `未知组合：${target}` }
      mutate((prev) => ({ ...prev, activeProfile: target }))
      return { ok: true, active: target }
    },

    setFlags(injectPrompt, exposeTool) {
      mutate((prev) => ({
        ...prev,
        injectPrompt: injectPrompt !== false,
        exposeTool: exposeTool !== false,
      }))
      return { ok: true, injectPrompt: state.injectPrompt, exposeTool: state.exposeTool }
    },
  }

  const provide = typeof ctx.provide === 'function'
    ? ctx.provide.bind(ctx)
    : ctx.reflect.provide.bind(ctx.reflect)
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey, namespace }),
    enumerable: true,
  })
  provide(serviceKey, service)

  return { service, dispose: () => { activeOverride = '' } }
}