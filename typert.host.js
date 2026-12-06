/**
 * Hand-written Typert manifest for the model-catalog panel's host half.
 *
 * DSH's `@deepseek-ai/dsh-typert-loader` discovers this file through the
 * package's `./typert` export and registers each invocation as a callable
 * Remote endpoint (the `/api/<namespace>/<method>` route the browser uses).
 * Without this manifest the client's `ctx.remote.ogrefresh` and
 * `ctx.remote.nvprobe` calls 404.
 *
 * One package may register several namespaces: each invocation names its own
 * `namespace` and `service`, and the gateway resolves a request by matching the
 * service's `typertRemote` binding, so `ogrefresh` and `nvprobe` dispatch to
 * two different services without ambiguity.
 *
 * The method tables live in `methods.js` (opencode-go) and `nv-methods.js`
 * (NVIDIA) and are shared with `index.js`, so a method can never be declared
 * here without the matching service implementing it.
 */
import { METHODS } from './methods.js'
import { NV_METHODS } from './nv-methods.js'
import { HYBRID_METHODS } from './hybrid-methods.js'

const PACKAGE = 'opencodego-buddy'
const TYPE_BASE = `${PACKAGE}/types`

function record(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function parseSchedule(v) {
  if (!record(v)) throw new TypeError('schedule must be an object')
  return v
}

function parseNumber(v) {
  if (v === undefined || v === null) return v
  const n = Number(v)
  if (!Number.isFinite(n)) throw new TypeError('expected a finite number')
  return n
}

function parseString(v) {
  if (v === undefined || v === null) return v
  if (typeof v !== 'string') throw new TypeError('expected a string')
  return v
}

function parseBoolean(v) {
  return v === true
}

const pass = () => ({ parse: (v) => v })

const factories = {
  Schedule: () => ({ parse: parseSchedule }),
  HybridProfile: () => ({ parse: (v) => v }),
  HybridStatus: () => ({ parse: (v) => v }),
  HybridRoutes: () => ({ parse: (v) => v }),
  HybridSave: () => ({ parse: (v) => v }),
  HybridResult: () => ({ parse: (v) => v }),
  number: () => ({ parse: parseNumber }),
  string: () => ({ parse: parseString }),
  boolean: () => ({ parse: parseBoolean }),
}

const codec = (typeSymbol, type) => ({
  mode: 'strict',
  typeSymbol,
  create: factories[type] ?? pass,
})

/** Build the invocations of one namespace from its method table. */
function invocationsOf({ table, namespace, service }) {
  return table.map((m) => ({
    id: `${PACKAGE}#${namespace}/${m.method}`,
    service,
    namespace,
    method: m.method,
    invocation: { kind: 'direct' },
    parameters: m.params.map((p) => ({
      name: p.name,
      wire: p.name,
      source: 'json',
      codec: codec(`${TYPE_BASE}#${p.type}`, p.type),
    })),
    result: codec(`${TYPE_BASE}#${m.result}`),
  }))
}
export const TYPERT = {
  package: PACKAGE,
  face: 'host',
  schemas: [],
  invocations: [
    ...invocationsOf({ table: METHODS, namespace: 'ogrefresh', service: 'ogRefreshPanel' }),
    ...invocationsOf({ table: NV_METHODS, namespace: 'nvprobe', service: 'nvProbePanel' }),
    ...invocationsOf({ table: HYBRID_METHODS, namespace: 'hybpanel', service: 'hybridPanel' }),
  ],
  model: { services: [], events: [], objects: [] },
}

export default TYPERT
