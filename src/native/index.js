// Isolated native MT5 adapter surface. Importing this module does not change
// the existing WebTerminal WSS client, daemon, sessions, or accounts.
export * from './codec.js';
export * from './session.js';
export { LiteFinanceNativeAdapter } from './litefinance/adapter.js';
export { LITEFINANCE_SERVER, routeBroker } from './litefinance/daemon-route.js';
export {
  COMPANY_SEARCH_TERM,
  candidateAddresses,
  discoverLiteFinance,
  parseTerminalParams,
  searchExactCompany,
  searchLiteFinanceAndSelectLive,
  selectLiveServer,
} from './litefinance/discovery.js';
export {
  MTAPI_SEARCH_URL,
  SELECTED_SERVER,
  parseMtapiSearchResponse,
  resolveLiteFinanceAccessPoints,
} from './litefinance/resolver.js';
export { parseNativeAddress, probeNativeTcp } from './litefinance/native-route.js';
export {
  LITEFINANCE_CORROBORATED_ENDPOINTS,
  LITEFINANCE_UNVERIFIED_ENDPOINTS,
  corroboratedLiteFinanceEndpoint,
} from './litefinance/endpoints.js';
export * from './modern-login.js';
