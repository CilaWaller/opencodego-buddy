import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_PROFILES,
  HYBRID_INNER,
  HYBRID_ROUTE,
  findProfile,
  hasRoute,
  mountHybrid,
  normalizeProfiles,
  normalizeRoute,
  pickActiveName,
  profileSummary,
  renderProtocol,
  routeForDelegation,
  routeLabel,
  sanitizeHybrid,
  validateProfile,
} from '../hybrid.js'

/**
 * A ctx whose llm/tools/systemPrompt are recording stubs. Effects run on
 * registration the way Cordis runs them, so `calls` holds what actually
 * mounted; each one's disposer is kept so a test can tear it down.
 */
function fakeCtx(overrides = {}) {
  const calls = { adapters: [], sections: [], tools: [], emits: [], disposers: [] }
  const ctx = {
    llm: {
      registerAdapter: (providers, adapter) => {
        calls.adapters.push({ providers, adapter })
        return () => { calls.adapters.length = 0 }
      },
      resolveModelInfo: async (provider, model) => ({ provider, model, contextWindow: 200000 }),
      listModels: async () => [
        { provider: 'nvidia', id: 'nvidia/a', name: 'A' },
        { provider: 'opencode-go', id: 'gpt-x', name: 'GPT X' },
      ],
      stream: async function* stream() { yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 7 } } },
      ...overrides.llm,
    },
    tools: {
      register: (def) => { calls.tools.push(def); return () => {} },
      ...overrides.tools,
    },
    systemPrompt: {
      section: (spec) => { calls.sections.push(spec); return () => {} },
      ...overrides.systemPrompt,
    },
    provide: (key, service) => { calls.provided = { key, service }; },
    emit: (name, arg) => calls.emits.push([name, arg]),
    effect: (fn) => {
      const dispose = typeof fn === 'function' ? fn() : undefined
      calls.disposers.push(dispose)
      return () => { if (typeof dispose === 'function') dispose() }
    },
  }
  return { ctx, calls }
}

// ── pure helpers ──────────────────────────────────────────────────────────

test('hybrid: a route is only set when both halves are', () => {
  assert.equal(hasRoute({ provider: 'nvidia', model: 'a' }), true)
  assert.equal(hasRoute({ provider: 'nvidia' }), false)
  assert.equal(hasRoute({ model: 'a' }), false)
  assert.equal(hasRoute(null), false)
  assert.equal(routeLabel({ provider: 'nvidia', model: 'a' }), 'nvidia/a')
  assert.equal(routeLabel({ provider: 'nvidia', model: 'a', reasoningEffort: 'high' }), 'nvidia/a @high')
  assert.equal(routeLabel({ provider: 'nvidia' }), '(未设置)')
  assert.deepEqual(normalizeRoute({ provider: ' nvidia ', model: ' a ' }), { provider: 'nvidia', model: 'a', reasoningEffort: '' })
  assert.deepEqual(normalizeRoute(undefined), { provider: '', model: '', reasoningEffort: '' })
})

test('hybrid: profiles are normalized and deduped, presets fill an empty list', () => {
  const out = normalizeProfiles([
    { name: 'a', mode: 'bogus', planner: { provider: 'p', model: 'm' } },
    { name: 'a' },
    { name: '', planner: { provider: 'p', model: 'm' } },
  ])
  assert.equal(out.length, 1, 'the duplicate and the nameless are dropped')
  assert.equal(out[0].mode, 'plan-then-execute', 'an unknown mode falls back')
  assert.equal(out[0].title, 'a', 'the title defaults to the name')
  assert.equal(normalizeProfiles([]).length, DEFAULT_PROFILES.length, 'an empty list means the presets')
})

test('hybrid: pickActiveName prefers a real profile and never invents one', () => {
  const profiles = normalizeProfiles([{ name: 'a' }, { name: 'b' }])
  assert.equal(pickActiveName(profiles, 'b'), 'b')
  assert.equal(pickActiveName(profiles, 'nope'), 'a', 'an unknown request falls back to the first')
  assert.equal(findProfile(profiles, 'b').name, 'b')
  assert.equal(findProfile(profiles, 'zzz'), null)
})

test('hybrid: the protocol names the routes it will actually use', () => {
  const profiles = normalizeProfiles([{
    name: 'combo',
    mode: 'plan-execute-review',
    planner: { provider: 'nvidia', model: 'plan-v1' },
    executor: { provider: 'opencode-go', model: 'exec-v1' },
    reviewer: { provider: 'deepseek', model: 'rev-v1' },
  }])
  const text = renderProtocol(profiles[0])
  assert.match(text, /Planner route: nvidia\/plan-v1/)
  assert.match(text, /Use executor route provider=opencode-go model=exec-v1/)
  assert.match(text, /Use reviewer route provider=deepseek model=rev-v1/, 'the review step names the reviewer route')
  assert.match(text, /5\. Review pass\./, 'a review profile adds the review step')

  const plain = renderProtocol(normalizeProfiles([{ name: 'c', planner: { provider: 'p', model: 'm' } }])[0])
  assert.doesNotMatch(plain, /Review pass\./, 'without a reviewer there is no review step')
  assert.match(plain, /5\. Final answer\./, 'and the numbering closes at 5')
})

test('hybrid: delegation routes only carry set fields', () => {
  assert.deepEqual(routeForDelegation({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })
  assert.deepEqual(routeForDelegation({ provider: 'p', model: 'm', reasoningEffort: 'low' }), { provider: 'p', model: 'm', reasoning_effort: 'low' })
  assert.equal(routeForDelegation({ provider: 'p' }), null, 'a half-set route is not a delegation target')

  // The panel's route fields are typed, not free text: a typo would silently
  // become a combo whose planner fails on the first call.
  const dup = validateProfile({ name: 'a', planner: { provider: 'p', model: 'm' } }, normalizeProfiles([{ name: 'a' }]))
  assert.equal(dup.ok, false)
  assert.match(dup.error, /组合名已存在：a/)
})

// ── state and validation ─────────────────────────────────────────────────

test('hybrid: sanitizeHybrid fills defaults and never throws on junk', () => {
  const state = sanitizeHybrid(null)
  assert.equal(state.activeProfile, DEFAULT_PROFILES[0].name)
  assert.equal(state.injectPrompt, true)
  assert.equal(state.exposeTool, true)
  assert.equal(state.profiles.length, DEFAULT_PROFILES.length)
  const off = sanitizeHybrid({ injectPrompt: false, exposeTool: false })
  assert.equal(off.injectPrompt, false)
  assert.equal(off.exposeTool, false)
})

test('hybrid: validateProfile refuses a combo that cannot run', () => {
  const nameless = validateProfile({ title: 'A' })
  assert.equal(nameless.ok, false)
  assert.match(nameless.error, /组合名不能为空/)
  assert.equal(validateProfile({ name: 'a', planner: { provider: 'p', model: 'm' } }).ok, true)

  const noPlanner = validateProfile({ name: 'a', title: 'A' })
  assert.equal(noPlanner.ok, false)
  assert.match(noPlanner.error, /planner 必须设置/, 'the conversation runs on the planner, so it is required')

  const reviewNoReviewer = validateProfile({
    name: 'a',
    mode: 'plan-execute-review',
    planner: { provider: 'p', model: 'm' },
  })
  assert.equal(reviewNoReviewer.ok, false)
  assert.match(reviewNoReviewer.error, /reviewer 路由/)
})

test('hybrid: validateProfile rejects a duplicate name but allows an edit in place', () => {
  const existing = normalizeProfiles([{ name: 'a', planner: { provider: 'p', model: 'm' } }])
  assert.equal(validateProfile({ name: 'a', planner: { provider: 'q', model: 'n' } }, existing).ok, false)
  const edited = validateProfile({ name: 'a', __original: 'a', planner: { provider: 'q', model: 'n' } }, existing)
  assert.equal(edited.ok, true, 'editing the row you started from keeps its name')
})

// ── mounted service ──────────────────────────────────────────────────────

/** One scratch state file per test: no test may read another test's combos. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'hybrid-'))
  return { dir, file: join(dir, 'hybrid.json') }
}

test('hybrid: the panel service reports the presets and the catalog', async (t) => {
  const { dir, file } = scratch()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ctx } = fakeCtx()
  const { service } = mountHybrid(ctx, { file })
  const status = service.status()
  assert.equal(status.profiles.length, DEFAULT_PROFILES.length)
  assert.equal(status.active, DEFAULT_PROFILES[0].name)
  assert.equal(status.models[0].provider, HYBRID_ROUTE)
  assert.equal(status.route.modelPrefix, 'hybrid/')

  const routes = await service.routes()
  assert.deepEqual(routes.groups.map((g) => g.provider), ['nvidia', 'opencode-go'], 'groups are sorted and keyed by provider')
  assert.deepEqual(routes.groups[0].models, [{ id: 'nvidia/a', name: 'A' }])
})

test('hybrid: saving a combo writes the state file and re-emits the catalog', (t) => {
  const { dir, file } = scratch()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ctx, calls } = fakeCtx()
  const { service } = mountHybrid(ctx, { file })
    const res = service.save({
      name: 'mine', title: 'Mine', mode: 'plan-then-execute',
      planner: { provider: 'nvidia', model: 'plan-v1' },
      executor: { provider: 'opencode-go', model: 'exec-v1' },
    })
    assert.equal(res.ok, true, res.error)
    const written = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(written.v, 1)
    assert.equal(written.profiles.at(-1).name, 'mine', 'the new combo is appended to the presets')
    assert.equal(written.profiles.length, DEFAULT_PROFILES.length + 1)
    assert.ok(calls.emits.some(([name, arg]) => name === 'llm/models-updated' && arg === HYBRID_ROUTE),
      'the picker is told the virtual provider changed')
    // A failed save leaves the file alone.
    const before = readFileSync(file, 'utf8')
    assert.equal(service.save({ name: 'mine' }).ok, false)
    assert.equal(readFileSync(file, 'utf8'), before, 'nothing is written for a refused combo')
})

test('hybrid: the adapter delegates to the planner and marks the call as inner', async (t) => {
  const { dir, file } = scratch()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seen = []
  const { ctx, calls } = fakeCtx({
    llm: {
      stream: async function* stream(options) {
        seen.push(options)
        yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 7 } }
      },
    },
  })
  const { service } = mountHybrid(ctx, { file })
  service.save({
    name: 'mine',
    planner: { provider: 'nvidia', model: 'plan-v1' },
    executor: { provider: 'opencode-go', model: 'exec-v1' },
  })
  const adapter = calls.adapters[0].adapter
  const models = await adapter.listModels()
  assert.deepEqual(models.map((m) => m.id), [...DEFAULT_PROFILES.map((p) => p.name), 'mine'],
    'the picker lists every combo: the presets plus the saved one')

  const chunks = []
  for await (const chunk of adapter.stream({
    provider: HYBRID_ROUTE, model: 'mine', messages: [{ role: 'user', content: 'hi' }],
  })) chunks.push(chunk)
  assert.equal(chunks.length, 1)
  assert.equal(seen.length, 1, 'exactly one delegated call')
  assert.equal(seen[0].provider, 'nvidia', 'the conversation lands on the planner route')
  assert.equal(seen[0].model, 'plan-v1')
  assert.equal(seen[0][HYBRID_INNER], true, 'and it is marked so the ledger counts the combo once')
  const system = seen[0].messages.find((m) => m.role === 'system')
  assert.match(system.content[0].text, /Active hybrid profile: mine \(mine\)/, 'the planner is told which combo is active')
})

test('hybrid: a combo with no planner fails loudly, not silently', async (t) => {
  const { dir, file } = scratch()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ctx, calls } = fakeCtx()
  const { service } = mountHybrid(ctx, { file })
  const adapter = calls.adapters[0].adapter
  await assert.rejects(
    () => adapter.stream({ provider: HYBRID_ROUTE, model: DEFAULT_PROFILES[0].name, messages: [] }).next(),
    /没有配置 planner 路由/,
  )
})

test('hybrid: remove and setActive keep the active combo valid', (t) => {
  const { dir, file } = scratch()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ctx } = fakeCtx()
    const { service } = mountHybrid(ctx, { file })
    service.save({ name: 'mine', planner: { provider: 'nvidia', model: 'plan-v1' } })
    assert.equal(service.setActive('mine').ok, true)
    assert.equal(service.status().active, 'mine')
    assert.equal(service.setActive('nope').ok, false, 'an unknown name is refused')
    const removed = service.remove('mine')
    assert.equal(removed.ok, true)
    assert.notEqual(service.status().active, 'mine', 'the active row falls back instead of pointing at a ghost')
    assert.equal(service.remove('mine').ok, false, 'removing twice is refused')
})

test('hybrid: flags persist and gate the prompt section and the tool', (t) => {
  const { dir, file } = scratch()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { ctx, calls } = fakeCtx()
    mountHybrid(ctx, { file })
    assert.equal(calls.sections.length, 1, 'the protocol section is registered by default')
    assert.equal(calls.tools.length, 1, 'and so is the profile tool')
    const res = { service: null }
    res.service = calls.provided.service
    assert.equal(res.service.setFlags(false, false).ok, true)
    // A second mount reads the flags the first one wrote.
    const second = fakeCtx()
    mountHybrid(second.ctx, { file })
    assert.equal(second.calls.sections.length, 0, 'the prompt section is not registered when off')
    assert.equal(second.calls.tools.length, 0, 'nor is the tool')
    res.service.setFlags(true, true)
})

test('hybrid: the declared method table is implemented and registered', (t) => {
  const { dir, file } = scratch()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const table = readFileSync(new URL('../hybrid-methods.js', import.meta.url), 'utf8')
  const manifest = readFileSync(new URL('../typert.host.js', import.meta.url), 'utf8')
  const declared = [...table.matchAll(/method: '(\w+)'/g)].map((m) => m[1])
  assert.deepEqual(declared, ['status', 'routes', 'save', 'remove', 'setActive', 'setFlags'])
  assert.match(manifest, /invocationsOf\(\{ table: HYBRID_METHODS, namespace: 'hybpanel', service: 'hybridPanel' \}\)/,
    'the manifest registers the third namespace from the shared table')
  // A method declared but not implemented answers 404 in the browser; index.js
  // guards the same way for opencode-go, so the guard only helps if it is real.
  const { ctx } = fakeCtx()
  const { service } = mountHybrid(ctx, { file })
  for (const name of declared) {
    assert.equal(typeof service[name], 'function', `the service implements ${name}`)
  }
  // The service must be the gateway's receiver, or dispatch cannot find it.
  assert.equal(service.typertRemote.serviceKey, 'hybridPanel')
  assert.equal(service.typertRemote.namespace, 'hybpanel')
})

test('hybrid: an unwritable state file still leaves a working panel', (t) => {
  const { dir } = scratch()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // A path whose parent directory does not exist and cannot be created here.
  const blocked = join(dir, 'no-such-dir', 'hybrid.json')
  const { ctx } = fakeCtx()
  const { service } = mountHybrid(ctx, { file: blocked })
  const res = service.save({ name: 'mine', planner: { provider: 'nvidia', model: 'p' } })
  assert.equal(res.ok, true, 'the save is reported as done: the session uses memory')
  assert.equal(service.status().profiles.at(-1).name, 'mine', 'the panel still lists it')
})