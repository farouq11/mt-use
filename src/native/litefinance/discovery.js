const SERVER = 'LiteFinance-MT5-Live';
export const COMPANY_SEARCH_TERM = 'LiteFinance';
export const METAQUOTES_DIRECTORY_URL =
  'https://metatraderweb.app/trade/servers?version=5&all=1';

export function normalizeServerName(server) {
  return String(server || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function parseTerminalParams(page) {
  const match = String(page).match(/__terminal_params\s*=\s*(\{.*?\})\s*;?\s*<\/script>/s);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export function candidateAddresses(server = SERVER) {
  if (normalizeServerName(server) !== normalizeServerName(SERVER)) {
    throw new Error(`This isolated prototype only targets ${SERVER}; got ${server || '(empty)'}`);
  }

  // Exact-company search only: do not append suffixes or guess hostnames.
  // Public directories publish the selected server name, not its host/IP.
  return [];
}

export function announcedServers(page) {
  const params = parseTerminalParams(page);
  if (!params || !Array.isArray(params.servers)) return [];
  return params.servers
    .map((entry) => entry?.server)
    .filter((server) => typeof server === 'string' && server.length > 0);
}

export async function probeCandidate(host, {
  server = SERVER,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error(`Invalid host: ${host}`);
  const url = `https://${host}/terminal`;
  const response = await fetchImpl(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'text/html' },
  });
  if (!response.ok) {
    return { host, url, verified: false, status: response.status, announced: [] };
  }
  const page = await response.text();
  const announced = announcedServers(page);
  const verified = announced.some(
    (entry) => normalizeServerName(entry) === normalizeServerName(server),
  );
  return { host, url, verified, status: response.status, announced };
}

export function searchExactCompany(directory, company = COMPANY_SEARCH_TERM) {
  if (company !== COMPANY_SEARCH_TERM) {
    throw new Error(`Search term must be exactly ${COMPANY_SEARCH_TERM}; got ${company || '(empty)'}`);
  }
  const servers = Array.isArray(directory?.mt5) ? directory.mt5 : [];
  return servers.filter(
    (server) => typeof server === 'string' && server.includes(COMPANY_SEARCH_TERM),
  );
}

export function selectLiveServer(results, selection = 'Live') {
  if (selection !== 'Live') {
    throw new Error(`Selection must be exactly Live; got ${selection || '(empty)'}`);
  }
  const selected = results.find((server) => server === SERVER);
  if (!selected) {
    const error = new Error(`${SERVER} was not present in the exact ${COMPANY_SEARCH_TERM} search results.`);
    error.code = 'SERVER_NOT_FOUND';
    error.attempts = [{ searchTerm: COMPANY_SEARCH_TERM, results }];
    throw error;
  }
  return {
    searchTerm: COMPANY_SEARCH_TERM,
    results,
    selectedServer: selected,
    host: null,
    port: null,
    hostStatus: 'HOST_NOT_PUBLISHED',
    loginAttempted: false,
  };
}

export async function searchLiteFinanceAndSelectLive({
  company = COMPANY_SEARCH_TERM,
  selection = 'Live',
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  if (company !== COMPANY_SEARCH_TERM) {
    throw new Error(`Search term must be exactly ${COMPANY_SEARCH_TERM}; got ${company || '(empty)'}`);
  }
  const response = await fetchImpl(METAQUOTES_DIRECTORY_URL, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error(`MetaQuotes directory request failed with HTTP ${response.status}`);
  }
  const directory = await response.json();
  return selectLiveServer(searchExactCompany(directory, company), selection);
}

export async function discoverLiteFinance({
  server = SERVER,
  candidates = candidateAddresses(server),
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const attempts = [];
  for (const host of candidates) {
    try {
      const result = await probeCandidate(host, { server, fetchImpl, timeoutMs });
      attempts.push(result);
      if (result.verified) return { server, endpoint: result, attempts };
    } catch (error) {
      attempts.push({ host, verified: false, error: error.message, announced: [] });
    }
  }
  const error = new Error(
    `No verified LiteFinance web-terminal endpoint found for ${server}. ` +
    'Do not log in; obtain the terminal host or native access-server address from LiteFinance.',
  );
  error.code = 'SERVER_NOT_FOUND';
  error.attempts = attempts;
  throw error;
}
