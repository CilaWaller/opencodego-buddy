/**
 * Remote method table for the NVIDIA probe half: one action and a read.
 *
 * The panel is deliberately this small — probe everything, show verdicts and
 * latency, refresh the list. A schedule, per-model actions, and negative
 * caches belong to a maintenance panel, not to what this page is for.
 */

export const NV_METHODS = [
  { method: 'refresh', params: [], result: 'ProbeSummary' },
  { method: 'status', params: [], result: 'ProbeStatus' },
]

export const NV_METHOD_NAMES = NV_METHODS.map((m) => m.method)

export default NV_METHODS
