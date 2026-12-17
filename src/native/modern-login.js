import crypto from 'node:crypto';

/**
 * Modern native-login boundary.
 *
 * Evidence available from public/allowed sources proves that modern MT5
 * servers (build >= 5990 in the MTAPI notes) reject the legacy hello/auth
 * path with status 1035 and require a distinct "FB80" hello. It does not
 * publish the FB80 hello/challenge/auth-proof/config-stream wire format.
 * This module therefore implements the protocol seam, classification,
 * retry policy and fixture gate, but deliberately contains no guessed
 * wire bytes. A byte-exact, lawfully obtained fixture is required before
 * a codec can be implemented or any credential-derived material is sent.
 */
export const MODERN_LOGIN_MIN_SERVER_BUILD = 5990;
export const LEGACY_LOGIN_REJECTED_STATUS = 1035;
export const MODERN_LOGIN_PROTOCOL = 'fb80';
export const NATIVE_LOGIN_PROTOCOLS = Object.freeze(['auto', 'legacy', 'fb80']);
export const FB80_FIXTURE_STAGES = Object.freeze([
  Object.freeze({ name: 'hello', direction: 'client-to-server' }),
  Object.freeze({ name: 'challenge', direction: 'server-to-client' }),
  Object.freeze({ name: 'auth-proof', direction: 'client-to-server' }),
  Object.freeze({ name: 'config-stream', direction: 'server-to-client' }),
]);

const FORBIDDEN_FIXTURE_KEYS = new Set([
  'password', 'passwd', 'secret', 'token', 'credential', 'credentials',
  'sessionkey', 'tradekey', 'privatekey',
]);

function modernLoginError(code, message, details = {}) {
  return Object.assign(new Error(message), {
    code,
    protocol: MODERN_LOGIN_PROTOCOL,
    legacyFallback: false,
    credentialMayBeSent: false,
    ...details,
  });
}

export function normalizeNativeLoginProtocol(value = 'auto') {
  const protocol = String(value || 'auto').trim().toLowerCase();
  if (!NATIVE_LOGIN_PROTOCOLS.includes(protocol)) {
    throw modernLoginError(
      'INVALID_NATIVE_LOGIN_PROTOCOL',
      `native login protocol must be one of: ${NATIVE_LOGIN_PROTOCOLS.join(', ')}`,
      { loginProtocol: protocol },
    );
  }
  return protocol;
}

export function classifyNativeChallenge(challenge = {}) {
  const status = Number(challenge.status);
  const serverBuild = Number(challenge.serverBuild || challenge.builds?.[0] || 0) || null;
  if (status === 0) {
    return {
      kind: 'legacy-challenge-issued',
      protocol: 'legacy',
      status,
      serverBuild,
      legacyAuthAllowed: true,
      credentialMayBeSent: true,
    };
  }
  if (status === LEGACY_LOGIN_REJECTED_STATUS) {
    return {
      kind: 'modern-login-required',
      protocol: MODERN_LOGIN_PROTOCOL,
      status,
      serverBuild,
      legacyAuthAllowed: false,
      credentialMayBeSent: false,
    };
  }
  return {
    kind: 'challenge-rejected',
    protocol: null,
    status: Number.isFinite(status) ? status : null,
    serverBuild,
    legacyAuthAllowed: false,
    credentialMayBeSent: false,
  };
}

export class ModernLoginRequiredError extends Error {
  constructor(challenge = {}) {
    const classification = classifyNativeChallenge(challenge);
    super('modern MT5 server requires FB80 login; legacy credential auth was not sent');
    this.name = 'ModernLoginRequiredError';
    this.code = 'MODERN_LOGIN_REQUIRED';
    this.protocol = MODERN_LOGIN_PROTOCOL;
    this.status = classification.status;
    this.serverBuild = classification.serverBuild;
    this.legacyAuthAllowed = false;
    this.credentialMayBeSent = false;
    this.legacyFallback = false;
    this.fixtureRequired = FB80_FIXTURE_STAGES.map((stage) => stage.name);
    this.details = {
      protocol: this.protocol,
      status: this.status,
      serverBuild: this.serverBuild,
      legacyAuthAllowed: false,
      credentialMayBeSent: false,
      legacyFallback: false,
      fixtureRequired: this.fixtureRequired,
    };
  }
}

export function assertLegacyChallengeUsable(challenge) {
  const classification = classifyNativeChallenge(challenge);
  if (classification.kind === 'modern-login-required') {
    throw new ModernLoginRequiredError(challenge);
  }
  if (!classification.legacyAuthAllowed) {
    throw modernLoginError(
      'CHALLENGE_REJECTED',
      `native challenge rejected with status ${classification.status}`,
      { status: classification.status, serverBuild: classification.serverBuild },
    );
  }
  return classification;
}

function assertNoCredentialFields(value, path = 'fixture') {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
    if (FORBIDDEN_FIXTURE_KEYS.has(normalized)) {
      throw modernLoginError(
        'FB80_FIXTURE_CREDENTIAL_FIELD',
        `FB80 fixture must not contain credential field: ${path}.${key}`,
      );
    }
    assertNoCredentialFields(child, `${path}.${key}`);
  }
}

function fixtureBytes(stage) {
  const hex = String(stage.hex || '').replace(/\s+/g, '').toLowerCase();
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) {
    throw modernLoginError(
      'FB80_FIXTURE_INVALID',
      `FB80 fixture stage ${stage.name || '(unnamed)'} needs non-empty even-length hex bytes`,
    );
  }
  const bytes = Buffer.from(hex, 'hex');
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (stage.sha256 && String(stage.sha256).toLowerCase() !== sha256) {
    throw modernLoginError(
      'FB80_FIXTURE_HASH_MISMATCH',
      `FB80 fixture stage ${stage.name} sha256 does not match its bytes`,
    );
  }
  return { bytes, sha256 };
}

/**
 * Validate the minimum transcript needed to implement FB80 without
 * guessing. The fixture must be synthetic/redacted: a real auth proof,
 * password, session key or reusable token must never be committed.
 */
export function validateModernLoginFixture(fixture) {
  if (!fixture || typeof fixture !== 'object') {
    throw modernLoginError(
      'FB80_FIXTURE_REQUIRED',
      'FB80 login requires a byte-exact fixture: hello, challenge, auth-proof, config-stream',
      { fixtureRequired: FB80_FIXTURE_STAGES.map((stage) => stage.name) },
    );
  }
  assertNoCredentialFields(fixture);
  if (fixture.protocol !== MODERN_LOGIN_PROTOCOL) {
    throw modernLoginError('FB80_FIXTURE_INVALID', 'FB80 fixture protocol must be "fb80"');
  }
  if (!fixture.source || !fixture.license) {
    throw modernLoginError(
      'FB80_FIXTURE_INVALID',
      'FB80 fixture needs source and license/provenance metadata',
    );
  }
  if (fixture.syntheticCredentials !== true || fixture.containsRealCredential !== false) {
    throw modernLoginError(
      'FB80_FIXTURE_UNSAFE',
      'FB80 fixture must attest syntheticCredentials=true and containsRealCredential=false',
    );
  }
  const serverBuild = Number(fixture.serverBuild);
  if (!Number.isSafeInteger(serverBuild) || serverBuild < MODERN_LOGIN_MIN_SERVER_BUILD) {
    throw modernLoginError(
      'FB80_FIXTURE_INVALID',
      `FB80 fixture serverBuild must be >= ${MODERN_LOGIN_MIN_SERVER_BUILD}`,
    );
  }
  if (!Array.isArray(fixture.stages) || fixture.stages.length !== FB80_FIXTURE_STAGES.length) {
    throw modernLoginError(
      'FB80_FIXTURE_INCOMPLETE',
      'FB80 fixture needs exactly hello, challenge, auth-proof and config-stream stages in order',
      { fixtureRequired: FB80_FIXTURE_STAGES.map((stage) => stage.name) },
    );
  }
  const stages = fixture.stages.map((stage, index) => {
    const expected = FB80_FIXTURE_STAGES[index];
    if (stage?.name !== expected.name || stage?.direction !== expected.direction) {
      throw modernLoginError(
        'FB80_FIXTURE_INCOMPLETE',
        `FB80 fixture stage ${index + 1} must be ${expected.name} (${expected.direction})`,
      );
    }
    const { bytes, sha256 } = fixtureBytes(stage);
    return { name: stage.name, direction: stage.direction, length: bytes.length, sha256 };
  });
  return {
    ok: true,
    protocol: MODERN_LOGIN_PROTOCOL,
    serverBuild,
    source: String(fixture.source),
    license: String(fixture.license),
    syntheticCredentials: true,
    containsRealCredential: false,
    stages,
  };
}

export function modernLoginCapability(fixture = null) {
  let fixtureSummary = null;
  let fixtureError = null;
  if (fixture) {
    try { fixtureSummary = validateModernLoginFixture(fixture); }
    catch (error) { fixtureError = error.code || 'FB80_FIXTURE_INVALID'; }
  }
  return {
    protocol: MODERN_LOGIN_PROTOCOL,
    implemented: false,
    status: fixtureSummary ? 'fixture-valid-codec-not-implemented' : 'fixture-required',
    minServerBuild: MODERN_LOGIN_MIN_SERVER_BUILD,
    legacyRejectedStatus: LEGACY_LOGIN_REJECTED_STATUS,
    legacyFallback: false,
    credentialMayBeSent: false,
    fixtureRequired: FB80_FIXTURE_STAGES.map((stage) => ({ ...stage })),
    fixture: fixtureSummary,
    fixtureError,
  };
}

/**
 * Public MTAPI production notes say a modern server may reset the TCP
 * connection during FB80 (anti-flood) and that reset/closed/aborted is a
 * retryable FB80 close, never a reason to fall back to legacy login.
 */
export function classifyModernLoginTransportError(error) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || '').toLowerCase();
  const retryable = [
    'CONNECTION_CLOSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE',
  ].includes(code) || /connection (closed|reset|aborted)|forcibly closed/.test(message);
  return {
    protocol: MODERN_LOGIN_PROTOCOL,
    retryable,
    legacyFallback: false,
    credentialMayBeSent: false,
    reason: retryable ? 'transport-closed-during-fb80' : 'not-a-retryable-fb80-close',
  };
}

export function isDeterministicModernLoginError(error) {
  return [
    'MODERN_LOGIN_REQUIRED',
    'FB80_FIXTURE_REQUIRED',
    'FB80_FIXTURE_INVALID',
    'FB80_FIXTURE_INCOMPLETE',
    'FB80_FIXTURE_UNSAFE',
    'FB80_FIXTURE_CREDENTIAL_FIELD',
    'FB80_FIXTURE_HASH_MISMATCH',
    'FB80_CODEC_NOT_IMPLEMENTED',
    'INVALID_NATIVE_LOGIN_PROTOCOL',
  ].includes(error?.code);
}

/**
 * Fail-closed transport seam. Even with a valid fixture this throws until
 * the codec is implemented and proven against that fixture; it never
 * emits guessed hello/auth bytes and never falls back to legacy.
 */
export function createModernLoginTransport({ fixture = null } = {}) {
  const summary = validateModernLoginFixture(fixture);
  throw modernLoginError(
    'FB80_CODEC_NOT_IMPLEMENTED',
    'FB80 fixture is valid, but the FB80 codec is not implemented/proven yet; no bytes were sent',
    { fixture: summary },
  );
}

export function assertModernLoginAvailable({ fixture = null } = {}) {
  return createModernLoginTransport({ fixture });
}
