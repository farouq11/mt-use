#!/usr/bin/env node
import fs from 'node:fs';
import { createAccountRegistry, createClient } from '../src/index.js';

const BOOLEAN_FLAGS = new Set([
  'json', 'mock', 'yes', 'allow-trading', 'allow-live', 'no-sl', 'check-only',
  'remove', 'total', 'help', 'select', 'delete-credential', 'delete-session', 'endpoint-verified',
]);
const VALUE_FLAGS = new Set([
  'login', 'server', 'host', 'endpoint', 'timeout', 'group', 'symbol', 'ticket', 'position',
  'from', 'to', 'start-pos', 'flags', 'sl', 'tp', 'deviation', 'magic', 'comment',
  'idempotency-key', 'expiration', 'stoplimit', 'volume', 'price', 'request-json',
  'request-file', 'params-json', 'params-file', 'filling', 'name', 'broker', 'company',
  'transport', 'native-login-protocol', 'credential-file', 'credential-vault-ref', 'credential-env', 'account', 'accounts-file',
]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (name === 'password') {
      throw Object.assign(new Error('Never pass passwords as CLI arguments. Set MT5_PASSWORD in the environment.'), { exitCode: 2, code: 'SAFETY_BLOCK' });
    }
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = eq >= 0 ? !['0', 'false', 'no'].includes(arg.slice(eq + 1).toLowerCase()) : true;
    } else if (VALUE_FLAGS.has(name)) {
      flags[name] = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (flags[name] === undefined) throw Object.assign(new Error(`Missing value for --${name}`), { exitCode: 2 });
    } else {
      throw Object.assign(new Error(`Unknown flag: --${name}`), { exitCode: 2 });
    }
  }
  return { positional, flags };
}

function numberFlag(flags, name) {
  return flags[name] === undefined ? undefined : Number(flags[name]);
}

function jsonFlag(flags, jsonName, fileName) {
  if (flags[fileName]) return JSON.parse(fs.readFileSync(flags[fileName], 'utf8'));
  if (flags[jsonName]) return JSON.parse(flags[jsonName]);
  return {};
}

function tradeOptions(flags) {
  return {
    confirm: Boolean(flags.yes),
    allowTrading: Boolean(flags['allow-trading']),
    allowLive: Boolean(flags['allow-live']),
    allowNoStopLoss: Boolean(flags['no-sl']),
    checkOnly: Boolean(flags['check-only']),
    sl: numberFlag(flags, 'sl'),
    tp: numberFlag(flags, 'tp'),
    deviation: numberFlag(flags, 'deviation'),
    magic: numberFlag(flags, 'magic'),
    comment: flags.comment,
    idempotencyKey: flags['idempotency-key'],
    expiration: flags.expiration,
    stoplimit: numberFlag(flags, 'stoplimit'),
    filling: numberFlag(flags, 'filling'),
  };
}

function historyParams(flags) {
  if (flags.ticket) return { ticket: Number(flags.ticket) };
  if (flags.position) return { position: Number(flags.position) };
  const to = flags.to || new Date().toISOString();
  const from = flags.from || new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  return { date_from: from, date_to: to, ...(flags.group ? { group: flags.group } : {}) };
}

const HELP = `mt-use — direct-protocol MetaTrader 5 CLI & SDK for AI agents

Zero Windows, zero Wine, zero browser. Node.js speaks the MT5 WSS wire
protocol directly to a verified broker endpoint.

Usage:
  mtuse [--mock] [--json] <command> [args] [--flags]

Accounts (profiles hold routing + credential references only, never passwords):
  account add --name NAME --broker COMPANY --server SERVER --login N \
      [--transport web-terminal|native] [--native-login-protocol auto|legacy|fb80] \
      [--host HOST|--endpoint URL] \
      [--credential-file /private/path|--credential-vault-ref ID|--credential-env MT5_PASSWORD] \
      [--endpoint-verified] [--select]
  account list
  account show [NAME]
  account select NAME
  account remove NAME --yes [--delete-credential] [--delete-session]
  # other commands use the selected profile, or --account NAME; MT5_* env wins

Connection:
  check | status
  discover [--server S --host HOST|--endpoint wss://HOST/terminal]
  initialize [--server S --host HOST|--endpoint wss://HOST/terminal]
  login --yes [--login N --server S --host HOST]  # password only via MT5_PASSWORD env
  shutdown [--yes]  # close terminal only; session stays resumable
  logout --yes      # broker logout; forgets the persisted session
  version | last-error | account (bare: account info) | terminal

Market data:
  symbols [--group "*USD*"] [--total]
  symbol <SYMBOL>
  tick|quote <SYMBOL>
  select <SYMBOL>
  rates|candles <SYMBOL> [M1|M5|M15|H1|H4|D1...] [count] [--from ISO --to ISO]
  ticks <SYMBOL> [count]              # mock only; direct historical ticks unsupported
  book-add|book|book-release <SYMBOL> # mock only; direct market book unsupported

Account state:
  positions [--symbol XAUUSD|--ticket N|--total]
  orders [--symbol XAUUSD|--ticket N|--total]
  history-orders [--from ISO --to ISO|--ticket N|--position N]
  history-deals  [--from ISO --to ISO|--ticket N|--position N]

Calculations / raw API-shaped calls:
  calc-margin <BUY|SELL> <SYMBOL> <volume> <price>       # mock only
  calc-profit <BUY|SELL> <SYMBOL> <volume> <open> <close> # mock only
  order-check --request-json '{...}'                     # mock only
  order-send --yes --allow-trading --request-json '{...}'
  call <method> --params-json '{...}'

Trading (demo-only and disabled by default):
  buy  <SYMBOL> <volume> --sl PRICE [--tp PRICE] --yes --allow-trading
  sell <SYMBOL> <volume> --sl PRICE [--tp PRICE] --yes --allow-trading
  pending <buy-limit|sell-limit|buy-stop|sell-stop|buy-stop-limit|sell-stop-limit> \
          <SYMBOL> <volume> <price> --sl PRICE [--tp PRICE] --yes --allow-trading
  close <position-ticket> [--volume N] --yes --allow-trading
  close-by <position-ticket> <opposite-ticket> --yes --allow-trading # mock only
  modify-position <ticket> --sl PRICE --tp PRICE --yes --allow-trading
  modify-order <ticket> [--price P --sl P --tp P] --yes --allow-trading
  cancel <order-ticket> --yes --allow-trading

Safety:
  limits | breaker
  reset-breaker --yes
  reset-limits --yes

Environment:
  MT5_LOGIN, MT5_PASSWORD, MT5_SERVER, MT5_HOST, MT5_ENDPOINT
  MT_USE_MOCK=1, MT_USE_ALLOW_TRADING=1, MT_USE_ALLOW_LIVE=1
  MT_USE_MAX_VOLUME=1, MT_USE_HOME=~/.mt-use

Examples:
  mtuse --mock --json check
  mtuse --mock --json quote XAUUSD
  MT5_SERVER=Broker-Demo MT5_HOST=host.example.com mtuse --json discover
`;

function runAccountCommand(args, flags) {
  const registry = createAccountRegistry({
    env: process.env,
    filePath: flags['accounts-file'] || null,
  });
  const action = args[0];
  switch (action) {
    case 'add': {
      const credentialRef = flags['credential-file']
        ? { type: 'file', ref: flags['credential-file'] }
        : flags['credential-vault-ref']
          ? { type: 'vault', ref: flags['credential-vault-ref'] }
          : flags['credential-env']
            ? { type: 'env', ref: flags['credential-env'] }
            : { type: 'none', ref: null };
      return registry.add({
        name: flags.name || args[1],
        broker: flags.broker || flags.company,
        server: flags.server,
        login: flags.login ? Number(flags.login) : undefined,
        transport: flags.transport || 'web-terminal',
        nativeLoginProtocol: flags['native-login-protocol'] || 'auto',
        host: flags.host,
        endpoint: flags.endpoint,
        credentialRef,
        endpointVerified: Boolean(flags['endpoint-verified']),
      }, { select: Boolean(flags.select) });
    }
    case 'list': return registry.list();
    case 'show': return registry.show(args[1] || flags.name || null);
    case 'select': return registry.select(args[1] || flags.name);
    case 'remove':
      return registry.remove(args[1] || flags.name, {
        confirm: Boolean(flags.yes),
        deleteCredential: Boolean(flags['delete-credential']),
        deleteSession: Boolean(flags['delete-session']),
      });
    default:
      throw Object.assign(new Error('Usage: mtuse account add|list|select|remove|show'), { exitCode: 2 });
  }
}

async function run(command, args, flags, client) {
  const opts = tradeOptions(flags);
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      return { help: HELP };
    case 'check':
    case 'status':
      return client.status();
    case 'discover':
    case 'initialize':
      return client.initialize({
        server: flags.server,
        host: flags.host,
        endpoint: flags.endpoint,
      });
    case 'login':
      return client.login({
        login: flags.login ? Number(flags.login) : undefined,
        server: flags.server,
        host: flags.host,
        endpoint: flags.endpoint,
      }, { confirm: Boolean(flags.yes) });
    case 'shutdown':
      if (!flags.yes) throw Object.assign(new Error('Shutdown requires --yes.'), { exitCode: 2, code: 'SAFETY_BLOCK' });
      return client.shutdown();
    case 'logout':
      if (!flags.yes) throw Object.assign(new Error('Logout requires --yes.'), { exitCode: 2, code: 'SAFETY_BLOCK' });
      return client.logout();
    case 'version': return client.version();
    case 'last-error': return client.lastError();
    case 'account': return client.accountInfo();
    case 'terminal': return client.terminalInfo();
    case 'symbols': return flags.total ? client.symbolsTotal() : client.symbolsGet(flags.group);
    case 'symbol': return client.symbolInfo(args[0]);
    case 'tick':
    case 'quote': return client.symbolInfoTick(args[0]);
    case 'select': return client.symbolSelect(args[0], !flags.remove);
    case 'book-add': return client.marketBookAdd(args[0]);
    case 'book': return client.marketBookGet(args[0]);
    case 'book-release': return client.marketBookRelease(args[0]);
    case 'rates':
    case 'candles':
      return client.rates(args[0], args[1] || 'M15', Number(args[2] || 100), {
        from: flags.from, to: flags.to, startPos: numberFlag(flags, 'start-pos'),
      });
    case 'ticks':
      return client.ticks(args[0], Number(args[1] || 100), {
        from: flags.from, to: flags.to, flags: numberFlag(flags, 'flags'),
      });
    case 'positions':
      if (flags.total) return client.positionsTotal();
      return client.positionsGet({
        ...(flags.symbol ? { symbol: flags.symbol } : {}),
        ...(flags.ticket ? { ticket: Number(flags.ticket) } : {}),
        ...(flags.group ? { group: flags.group } : {}),
      });
    case 'orders':
      if (flags.total) return client.ordersTotal();
      return client.ordersGet({
        ...(flags.symbol ? { symbol: flags.symbol } : {}),
        ...(flags.ticket ? { ticket: Number(flags.ticket) } : {}),
        ...(flags.group ? { group: flags.group } : {}),
      });
    case 'history-orders': {
      const params = historyParams(flags);
      return flags.total && params.date_from
        ? client.historyOrdersTotal(params.date_from, params.date_to)
        : client.historyOrdersGet(params);
    }
    case 'history-deals': {
      const params = historyParams(flags);
      return flags.total && params.date_from
        ? client.historyDealsTotal(params.date_from, params.date_to)
        : client.historyDealsGet(params);
    }
    case 'calc-margin':
      return client.orderCalcMargin(args[0], args[1], Number(args[2]), Number(args[3]));
    case 'calc-profit':
      return client.orderCalcProfit(args[0], args[1], Number(args[2]), Number(args[3]), Number(args[4]));
    case 'order-check':
      return client.orderCheck(jsonFlag(flags, 'request-json', 'request-file'));
    case 'order-send':
      return client.sendOrder(jsonFlag(flags, 'request-json', 'request-file'), opts);
    case 'call': {
      const method = args[0];
      const params = jsonFlag(flags, 'params-json', 'params-file');
      if (method === 'order_send') return client.sendOrder(params.request || params, opts);
      return client.call(method, params, opts);
    }
    case 'buy': return client.buy(args[0], Number(args[1]), opts);
    case 'sell': return client.sell(args[0], Number(args[1]), opts);
    case 'pending': return client.pending(args[0], args[1], Number(args[2]), Number(args[3]), opts);
    case 'close': return client.closePosition(Number(args[0]), { ...opts, volume: numberFlag(flags, 'volume') });
    case 'close-by': return client.closeBy(Number(args[0]), Number(args[1]), opts);
    case 'modify-position':
      return client.modifyPosition(Number(args[0]), { sl: numberFlag(flags, 'sl'), tp: numberFlag(flags, 'tp') }, opts);
    case 'modify-order':
      return client.modifyOrder(Number(args[0]), {
        price: numberFlag(flags, 'price'),
        sl: numberFlag(flags, 'sl'),
        tp: numberFlag(flags, 'tp'),
        stoplimit: numberFlag(flags, 'stoplimit'),
        expiration: flags.expiration,
      }, opts);
    case 'cancel': return client.cancelOrder(Number(args[0]), opts);
    case 'limits':
    case 'breaker': return client.limits();
    case 'reset-breaker':
      if (!flags.yes) throw Object.assign(new Error('reset-breaker requires --yes after inspecting the failure.'), { exitCode: 2, code: 'SAFETY_BLOCK' });
      return client.resetBreaker();
    case 'reset-limits':
      if (!flags.yes) throw Object.assign(new Error('reset-limits requires --yes.'), { exitCode: 2, code: 'SAFETY_BLOCK' });
      return client.resetLimits();
    default:
      throw Object.assign(new Error(`Unknown command: ${command}. Run mtuse help.`), { exitCode: 2 });
  }
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode || 2;
    return;
  }
  const { positional, flags } = parsed;
  const command = positional[0];
  if (command === 'account' && ['add', 'list', 'select', 'remove', 'show'].includes(positional[1])) {
    try {
      const result = runAccountCommand(positional.slice(1), flags);
      console.log(JSON.stringify(flags.json ? { ok: true, result } : result, null, 2));
    } catch (error) {
      const payload = { ok: false, error: { message: error.message, code: error.code || 'ERROR', details: error.details } };
      if (flags.json) console.log(JSON.stringify(payload, null, 2));
      else console.error(`Error [${payload.error.code}]: ${error.message}`);
      process.exitCode = error.exitCode || 4;
    }
    return;
  }
  const client = createClient({
    mock: Boolean(flags.mock),
    accountProfile: flags.account || null,
    accountsFile: flags['accounts-file'] || null,
  });
  try {
    if (!flags.mock && client.accountConfig?.profile && client.accountConfig.transport === 'native') {
      throw Object.assign(new Error(
        'Selected account profile uses native transport, which is isolated and not wired into the WebTerminal CLI; credential use remains gated by endpointVerified + explicit allowCredentialUse.',
      ), { code: 'UNSUPPORTED', exitCode: 4 });
    }
    const result = await run(command, positional.slice(1), flags, client);
    if (result?.help && !flags.json) {
      process.stdout.write(result.help);
    } else if (flags.json) {
      console.log(JSON.stringify({ ok: true, event: client.lastEvent, result }, null, 2));
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    const payload = {
      ok: false,
      event: client.lastEvent,
      error: {
        message: error.message,
        code: error.code || 'ERROR',
        details: error.details,
      },
    };
    if (flags.json) console.log(JSON.stringify(payload, null, 2));
    else console.error(`Error [${payload.error.code}]: ${error.message}`);
    process.exitCode = error.exitCode || 4;
  } finally {
    await client.close();
  }
}

await main();
