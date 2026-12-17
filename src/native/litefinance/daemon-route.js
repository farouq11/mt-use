// Pure routing decision for the isolated LiteFinance native adapter.
//
// This module is NOT wired into the running daemon. It exists so a future
// daemon integration has one audited decision point: only the exact
// LiteFinance-MT5-Live server with an explicit opt-in routes native; every
// other server keeps the existing WebTerminal WSS path unchanged. There is
// no fallback in either direction.
export const LITEFINANCE_SERVER = 'LiteFinance-MT5-Live';

export function routeBroker({ server, nativeEnabled = false } = {}) {
  if (server === LITEFINANCE_SERVER) {
    return nativeEnabled
      ? { route: 'native', server, reason: 'explicit native opt-in for LiteFinance-MT5-Live' }
      : { route: 'disabled', server, reason: 'LiteFinance native adapter is disabled by default' };
  }
  return { route: 'webterminal-wss', server, reason: 'existing mt-use path, unchanged' };
}
