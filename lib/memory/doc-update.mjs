// Retired: Stop/SessionEnd no longer ask agents to update internal docs.
// Returns { ask: false, why } unconditionally.
export function planDocUpdate(_options = {}) {
  return { ask: false, why: 'retired: memory is SSOT; update internal docs only on explicit user request' };
}
