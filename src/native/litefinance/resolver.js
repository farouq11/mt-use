import { COMPANY_SEARCH_TERM } from './discovery.js';
import { parseNativeAddress } from './native-route.js';

export const SELECTED_SERVER = 'LiteFinance-MT5-Live';
export const MTAPI_SEARCH_URL = 'https://mt5.mtapi.io/Search';

const SERVER_NAME_KEYS = new Set([
  'server', 'servername', 'name', 'server_name',
]);
const ADDRESS_CONTAINER_KEYS = new Set([
  'addresses', 'address', 'accesses', 'access', 'hosts', 'host', 'ips', 'ip',
  'dns', 'dnsnames', 'dnsname', 'endpoints', 'endpoint',
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function recordServerName(record) {
  for (const [key, value] of Object.entries(record)) {
    if (SERVER_NAME_KEYS.has(normalizedKey(key)) && typeof value === 'string') {
      return value.trim();
    }
  }
  return '';
}

function parseAddressValue(value, inheritedPort) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || /\s/.test(text)) return null;
    try {
      const parsed = parseNativeAddress(text);
      return {
        host: parsed.host,
        port: text.includes(':') ? parsed.port : (inheritedPort || parsed.port),
      };
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;

  let host = '';
  let port = inheritedPort;
  for (const [key, entry] of Object.entries(value)) {
    const normalized = normalizedKey(key);
    if (['address', 'host', 'hostname', 'ip', 'dns', 'dnsname', 'endpoint'].includes(normalized)
      && typeof entry === 'string') {
      host = entry.trim();
    }
    if (normalized === 'port' && Number.isInteger(Number(entry))) {
      port = Number(entry);
    }
  }
  if (!host) return null;
  try {
    const parsed = parseNativeAddress(host);
    return {
      host: parsed.host,
      port: host.includes(':') ? parsed.port : (port || parsed.port),
    };
  } catch {
    return null;
  }
}

function collectAddresses(value, inheritedPort, output, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const entry of value) collectAddresses(entry, inheritedPort, output, depth + 1);
    return;
  }
  const direct = parseAddressValue(value, inheritedPort);
  if (direct) {
    output.push(direct);
    return;
  }
  if (!isRecord(value)) return;

  let port = inheritedPort;
  for (const [key, entry] of Object.entries(value)) {
    if (normalizedKey(key) === 'port' && Number.isInteger(Number(entry))) {
      port = Number(entry);
    }
  }
  for (const [key, entry] of Object.entries(value)) {
    if (ADDRESS_CONTAINER_KEYS.has(normalizedKey(key))) {
      collectAddresses(entry, port, output, depth + 1);
    }
  }
}

function findExactServerRecords(value, output, depth = 0) {
  if (depth > 10 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const entry of value) findExactServerRecords(entry, output, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  if (recordServerName(value) === SELECTED_SERVER) output.push(value);
  for (const entry of Object.values(value)) {
    findExactServerRecords(entry, output, depth + 1);
  }
}

export function parseMtapiSearchResponse(payload) {
  const records = [];
  findExactServerRecords(payload, records);
  const byAddress = new Map();
  for (const record of records) {
    const addresses = [];
    collectAddresses(record, undefined, addresses);
    for (const address of addresses) {
      if (address.port < 1 || address.port > 65535) continue;
      byAddress.set(`${address.host}:${address.port}`, address);
    }
  }
  return {
    searchTerm: COMPANY_SEARCH_TERM,
    selectedServer: SELECTED_SERVER,
    addresses: [...byAddress.values()],
    exactServerRecords: records.length,
    loginAttempted: false,
  };
}

export async function resolveLiteFinanceAccessPoints({
  company = COMPANY_SEARCH_TERM,
  selection = 'Live',
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
} = {}) {
  if (company !== COMPANY_SEARCH_TERM) {
    throw new Error(`Search term must be exactly ${COMPANY_SEARCH_TERM}; got ${company || '(empty)'}`);
  }
  if (selection !== 'Live') {
    throw new Error(`Selection must be exactly Live; got ${selection || '(empty)'}`);
  }
  const url = `${MTAPI_SEARCH_URL}?company=${encodeURIComponent(COMPANY_SEARCH_TERM)}`;
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    const error = new Error(`MTAPI resolver returned non-JSON HTTP ${response.status}.`);
    error.code = 'RESOLVER_BAD_RESPONSE';
    error.status = response.status;
    error.bodyPreview = text.slice(0, 300);
    throw error;
  }
  if (!response.ok) {
    const error = new Error(`MTAPI resolver failed with HTTP ${response.status}.`);
    error.code = 'RESOLVER_HTTP_ERROR';
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return {
    source: url,
    status: response.status,
    ...parseMtapiSearchResponse(payload),
  };
}
