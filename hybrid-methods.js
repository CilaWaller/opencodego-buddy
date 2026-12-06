/**
 * Remote method table for the 混合 page: read the combos, write them, and read
 * the catalog the route fields pick from.
 *
 * Positional arguments only — the gateway maps them by index, so a wrapped
 * object is rejected at the host boundary after passing every client check.
 */
export const HYBRID_METHODS = [
  { method: 'status', params: [], result: 'HybridStatus' },
  { method: 'routes', params: [], result: 'HybridRoutes' },
  { method: 'save', params: [{ name: 'profile', type: 'HybridProfile' }], result: 'HybridSave' },
  { method: 'remove', params: [{ name: 'name', type: 'string' }], result: 'HybridResult' },
  { method: 'setActive', params: [{ name: 'name', type: 'string' }], result: 'HybridResult' },
  {
    method: 'setFlags', params: [
      { name: 'injectPrompt', type: 'boolean' },
      { name: 'exposeTool', type: 'boolean' },
    ], result: 'HybridResult'
  },
]

export const HYBRID_METHOD_NAMES = HYBRID_METHODS.map((m) => m.method)