// Independently corroborated LiteFinance-MT5-Live native access points.
//
// Corroboration performed 2026-12-17 without broker support and without
// sending any credential:
// - MTAPI public resolver returned exactly one LiteFinance-MT5-Live record
//   containing these eight addresses (fresh re-query the same day).
// - MetaQuotes' public directory independently lists LiteFinance-MT5-Live.
// - PTR/ASN/RDAP place five points in AWS Frankfurt/London/Sao Paulo/
//   Mumbai/Singapore and three in Iranian datacenters, consistent with
//   independently measured LiteFinance access-point locations.
// - Credential-free native hello (synthetic login 1) through the egress
//   proxy returned a valid command-0, 32-byte startup-cipher challenge
//   reply from all eight points, each with status 1035 and repeated build
//   fields 6230. Sao Paulo timed out once at proxy CONNECT, then answered
//   the same hello in 520 ms on retry.
// Hello alone does not name the broker; identity is finally checked from
// auth-result TLV 0 before synchronization or any trade.

export const LITEFINANCE_CORROBORATED_ENDPOINTS = Object.freeze([
  { host: '18.198.252.47', port: 1965, region: 'AWS eu-central-1 (Frankfurt)', asn: 16509, helloStatus: 1035, serverBuildCandidate: 6230 },
  { host: '18.135.145.110', port: 1955, region: 'AWS eu-west-2 (London)', asn: 16509, helloStatus: 1035, serverBuildCandidate: 6230 },
  { host: '15.229.23.254', port: 1950, region: 'AWS sa-east-1 (Sao Paulo)', asn: 16509, helloStatus: 1035, serverBuildCandidate: 6230 },
  { host: '43.204.209.227', port: 1950, region: 'AWS ap-south-1 (Mumbai)', asn: 16509, helloStatus: 1035, serverBuildCandidate: 6230 },
  { host: '18.141.239.105', port: 1950, region: 'AWS ap-southeast-1 (Singapore)', asn: 16509, helloStatus: 1035, serverBuildCandidate: 6230 },
  { host: '78.157.36.5', port: 443, region: 'Iran (Fanava IDC)', asn: 62442, helloStatus: 1035, serverBuildCandidate: 6230 },
  { host: '94.232.175.35', port: 443, region: 'Iran (Tebyan IDC)', asn: 48434, helloStatus: 1035, serverBuildCandidate: 6230 },
  { host: '94.232.175.106', port: 443, region: 'Iran (Tebyan IDC)', asn: 48434, helloStatus: 1035, serverBuildCandidate: 6230 },
].map((entry) => Object.freeze({ ...entry, endpointVerified: true, corroboratedAt: '2026-12-17' })));

export const LITEFINANCE_UNVERIFIED_ENDPOINTS = Object.freeze([]);

export function corroboratedLiteFinanceEndpoint(address) {
  if (!address) return null;
  const host = String(address.host || '').toLowerCase();
  const port = Number(address.port);
  return LITEFINANCE_CORROBORATED_ENDPOINTS.find(
    (entry) => entry.host === host && entry.port === port,
  ) || null;
}
