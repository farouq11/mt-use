// LiteFinance broker adapter over the native MT5 session.
//
// Isolated and opt-in: constructing it opens no socket, reads no credential
// and changes no existing mt-use behavior. Live credential use requires a
// corroborated endpoint plus explicit authorization flags on every call.
import {
  NativeSession,
  NativeUnsupportedError,
  TcpNativeTransport,
  connectNativeWithReconnect,
  decodeQuotes,
  probeNativeHello,
} from '../session.js';
import { LITEFINANCE_SERVER, routeBroker } from './daemon-route.js';
import { resolveLiteFinanceAccessPoints } from './resolver.js';
import { probeNativeTcp } from './native-route.js';
import {
  assertModernLoginAvailable,
  modernLoginCapability,
  normalizeNativeLoginProtocol,
} from '../modern-login.js';
import {
  LITEFINANCE_CORROBORATED_ENDPOINTS,
  LITEFINANCE_UNVERIFIED_ENDPOINTS,
  corroboratedLiteFinanceEndpoint,
} from './endpoints.js';

export class LiteFinanceNativeAdapter {
  constructor({ enabled = false, login = null, deviceIdentityFile = null, expectedServerBuild = 6230, loginProtocol = 'fb80', modernLoginFixture = null } = {}) {
    this.enabled = enabled === true;
    this.server = LITEFINANCE_SERVER;
    this.login = login;
    this.deviceIdentityFile = deviceIdentityFile;
    this.expectedServerBuild = expectedServerBuild;
    this.loginProtocol = normalizeNativeLoginProtocol(loginProtocol);
    this.modernLoginFixture = modernLoginFixture;
    this.session = null;
  }

  route() {
    return routeBroker({ server: this.server, nativeEnabled: this.enabled });
  }

  capabilities() {
    return {
      broker: 'LiteFinance',
      server: this.server,
      route: this.route().route,
      enabled: this.enabled,
      account: 'implemented',
      symbols: 'implemented',
      positions: 'implemented',
      orders: 'implemented',
      ticksQuotes: 'implemented-decode',
      candlesHistory: 'request-builder-only',
      tradeHistory: 'request-builder-only',
      trading: 'implemented-guarded',
      reconnect: 'implemented-fresh-auth',
      tokenResume: 'unsupported-native-has-no-token-resume',
      certificateAuth: 'unsupported',
      marketBook: 'unsupported',
      orderCheck: 'unsupported',
      closeBy: 'unsupported',
      loginProtocol: this.loginProtocol,
      modernLogin: modernLoginCapability(this.modernLoginFixture),
      liveLogin: this.loginProtocol === 'fb80'
        ? 'blocked-fb80-fixture-required'
        : 'legacy-only-modern-server-will-reject-1035',
    };
  }

  health() {
    return {
      ok: Boolean(this.session?.health().ok),
      adapter: 'litefinance-native',
      enabled: this.enabled,
      loginProtocol: this.loginProtocol,
      modernLogin: modernLoginCapability(this.modernLoginFixture),
      route: this.route(),
      session: this.session ? this.session.health() : null,
    };
  }

  corroboratedEndpoints() {
    return {
      server: this.server,
      verified: LITEFINANCE_CORROBORATED_ENDPOINTS,
      unverified: LITEFINANCE_UNVERIFIED_ENDPOINTS,
      loginAttempted: false,
    };
  }

  async probeHello(address, options = {}) {
    return probeNativeHello({ ...address, ...options });
  }

  async discoverAccessPoints({ probeTcp = false, probeHello = false, fetchImpl, env, timeoutMs } = {}) {
    const resolved = await resolveLiteFinanceAccessPoints({
      company: 'LiteFinance',
      selection: 'Live',
      fetchImpl,
    });
    const addresses = [];
    for (const address of resolved.addresses) {
      const corroborated = corroboratedLiteFinanceEndpoint(address);
      const entry = { ...address, endpointVerified: Boolean(corroborated), corroboration: corroborated };
      if (probeTcp) {
        try {
          entry.tcp = await probeNativeTcp(`${address.host}:${address.port}`);
        } catch (error) {
          entry.tcp = { reachable: false, error: error.message };
        }
      }
      if (probeHello) {
        try {
          entry.hello = await probeNativeHello({ ...address, env, timeoutMs });
        } catch (error) {
          entry.hello = { reachable: false, nativeHello: false, error: error.message, code: error.code || null };
        }
      }
      addresses.push(entry);
    }
    return { ...resolved, addresses, loginAttempted: false };
  }

  async connect({ address, password, allowCredentialUse = false, endpointVerified = undefined, transportFactory, env } = {}) {
    if (!this.enabled) {
      throw new NativeUnsupportedError('litefinance-native', 'adapter is disabled by default; pass enabled: true explicitly');
    }
    if (!this.login) throw new Error('login is required');
    if (this.loginProtocol === 'fb80') {
      assertModernLoginAvailable({ fixture: this.modernLoginFixture });
    }
    const verified = endpointVerified === undefined
      ? Boolean(corroboratedLiteFinanceEndpoint(address))
      : endpointVerified;
    const factory = transportFactory || (async () => TcpNativeTransport.connect({ ...address, env }));
    const { session, state, attempts } = await connectNativeWithReconnect({
      transportFactory: factory,
      password,
      sessionOptions: {
        server: this.server,
        login: this.login,
        deviceIdentityFile: this.deviceIdentityFile || undefined,
        expectedServerBuild: this.expectedServerBuild,
        loginProtocol: this.loginProtocol,
        modernLoginFixture: this.modernLoginFixture,
      },
      authOptions: { allowCredentialUse, endpointVerified: verified },
    });
    this.session = session;
    return { state, attempts, health: this.health() };
  }

  requireSession() {
    if (!this.session || this.session.state !== 'ready') {
      throw new Error('LiteFinance native session is not synchronized');
    }
    return this.session;
  }

  account() { return this.requireSession().account; }
  positions() { return this.requireSession().syncState.positions; }
  orders() { return this.requireSession().syncState.orders; }
  symbols() { return this.requireSession().syncState.symbols; }

  symbol(name) {
    return this.symbols().find((candidate) => candidate.name === name) || null;
  }

  async subscribeQuotes(symbolNames) {
    const session = this.requireSession();
    const ids = symbolNames.map((name) => {
      const symbol = this.symbol(name);
      if (!symbol) throw new Error(`unknown symbol ${name}`);
      return symbol.id;
    });
    return session.subscribeQuotes(ids);
  }

  decodeQuoteMessage(message) {
    if (![50, 51].includes(message.command)) {
      throw new NativeUnsupportedError('quote-decode', `command ${message.command} is not a quote command`);
    }
    return decodeQuotes(message.payload, message.command);
  }

  async trade(request, options) {
    return this.requireSession().trade(request, options);
  }

  candles() {
    throw new NativeUnsupportedError('candles', 'bar-history response parsing is not implemented yet; request builder exists in src/native/history.js');
  }

  tradeHistory() {
    throw new NativeUnsupportedError('trade-history', 'history response parsing is not implemented yet; request builder exists in src/native/history.js');
  }

  marketBook() {
    throw new NativeUnsupportedError('market-book', 'depth subscription exists in the protocol audit but is not wired in this adapter');
  }

  orderCheck() {
    throw new NativeUnsupportedError('order-check', 'server-side order check is not implemented in the native protocol subset');
  }

  closeBy() {
    throw new NativeUnsupportedError('close-by', 'true close-by is not implemented; use guarded close per position');
  }

  close() {
    this.session?.close();
    this.session = null;
  }
}

export { NativeSession };
