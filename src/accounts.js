// Account profile registry ("Add Account").
//
// Profiles contain only non-secret routing metadata plus a credential
// *reference*. A raw password is never accepted, stored, logged, or returned:
//   - { type: 'file',  ref: '/private/path' }  0600 file, read only on demand
//   - { type: 'vault', ref: 'opaque-id' }      resolved by an injected resolver
//   - { type: 'env',   ref: 'MT5_PASSWORD' }   runtime environment variable
//   - { type: 'none',  ref: null }             profile without a credential yet
//
// The registry itself is private (0600), written atomically. Existing
// MT5_LOGIN/MT5_SERVER/MT5_HOST/MT5_ENDPOINT environment configuration keeps
// working unchanged and takes precedence over the selected profile.

import fs from 'node:fs';
import path from 'node:path';
import { deleteSessionState, runDir } from './session-state.js';

export const ACCOUNT_TRANSPORTS = Object.freeze(['web-terminal', 'native']);
export const ACCOUNT_NATIVE_LOGIN_PROTOCOLS = Object.freeze(['auto', 'legacy', 'fb80']);
export const CREDENTIAL_REF_TYPES = Object.freeze(['file', 'vault', 'env', 'none']);

function accountError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function cleanText(value, field, { required = false, max = 128 } = {}) {
  const text = value === undefined || value === null ? '' : String(value).trim();
  if (required && !text) throw accountError('VALIDATION_ERROR', `${field} is required`);
  if (text.length > max) throw accountError('VALIDATION_ERROR', `${field} exceeds ${max} characters`);
  if (/[\0\r\n]/.test(text)) throw accountError('VALIDATION_ERROR', `${field} contains control characters`);
  return text;
}

export function normalizeProfileName(value) {
  const name = cleanText(value, 'name', { required: true, max: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw accountError('VALIDATION_ERROR', 'name must start alphanumeric and contain only letters, digits, dot, underscore or hyphen');
  }
  return name;
}

function normalizeCredentialRef(input) {
  if (input === undefined || input === null) return { type: 'none', ref: null };
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw accountError('VALIDATION_ERROR', 'credentialRef must be an object like {type:"file",ref:"/private/path"}');
  }
  if ('password' in input) {
    throw accountError('SAFETY_BLOCK', 'raw passwords are never accepted; pass a credential reference');
  }
  const type = cleanText(input.type || 'none', 'credentialRef.type', { required: true, max: 16 });
  if (!CREDENTIAL_REF_TYPES.includes(type)) {
    throw accountError('VALIDATION_ERROR', `credentialRef.type must be one of ${CREDENTIAL_REF_TYPES.join(', ')}`);
  }
  if (type === 'none') return { type, ref: null };
  const ref = cleanText(input.ref, 'credentialRef.ref', { required: true, max: 512 });
  if (type === 'env' && !/^[A-Z_][A-Z0-9_]*$/.test(ref)) {
    throw accountError('VALIDATION_ERROR', 'credentialRef.ref for env must be an environment variable name');
  }
  if (type === 'file') assertPrivateCredentialFile(ref, { mustExist: false });
  return { type, ref };
}

export function assertPrivateCredentialFile(filePath, { mustExist = true } = {}) {
  let info;
  try {
    info = fs.statSync(filePath);
  } catch {
    if (mustExist) throw accountError('CREDENTIAL_FILE_MISSING', 'credential file does not exist');
    return false;
  }
  if (!info.isFile()) throw accountError('VALIDATION_ERROR', 'credential reference is not a regular file');
  if ((info.mode & 0o077) !== 0) {
    throw accountError('CREDENTIAL_FILE_PERMISSIONS', 'credential file must be private (0600); group/other access is refused');
  }
  return true;
}

export function validateAccountProfile(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw accountError('VALIDATION_ERROR', 'account profile must be an object');
  }
  if ('password' in input) {
    throw accountError('SAFETY_BLOCK', 'raw passwords are never accepted; pass credentialRef instead');
  }
  const name = normalizeProfileName(input.name);
  const broker = cleanText(input.broker ?? input.company, 'broker/company', { max: 128 });
  const server = cleanText(input.server, 'server', { required: true, max: 128 });
  const login = Number(input.login);
  if (!Number.isSafeInteger(login) || login <= 0) {
    throw accountError('VALIDATION_ERROR', 'login must be a positive integer');
  }
  const transport = cleanText(input.transport || 'web-terminal', 'transport', { required: true, max: 32 });
  if (!ACCOUNT_TRANSPORTS.includes(transport)) {
    throw accountError('VALIDATION_ERROR', `transport must be one of ${ACCOUNT_TRANSPORTS.join(', ')}`);
  }
  const nativeLoginProtocol = cleanText(
    input.nativeLoginProtocol || 'auto', 'nativeLoginProtocol', { required: true, max: 16 },
  ).toLowerCase();
  if (!ACCOUNT_NATIVE_LOGIN_PROTOCOLS.includes(nativeLoginProtocol)) {
    throw accountError('VALIDATION_ERROR', `nativeLoginProtocol must be one of ${ACCOUNT_NATIVE_LOGIN_PROTOCOLS.join(', ')}`);
  }
  if (transport !== 'native' && nativeLoginProtocol !== 'auto') {
    throw accountError('VALIDATION_ERROR', 'nativeLoginProtocol legacy/fb80 requires transport=native');
  }
  const host = cleanText(input.host, 'host', { max: 255 });
  const endpoint = cleanText(input.endpoint, 'endpoint', { max: 512 });
  if (host && /[\s/]/.test(host)) throw accountError('VALIDATION_ERROR', 'host must be a hostname or host:port without a path');
  if (endpoint) {
    let url;
    try { url = new URL(endpoint); } catch { throw accountError('VALIDATION_ERROR', 'endpoint must be a valid URL or host:port'); }
    if (transport === 'web-terminal' && !['wss:', 'https:'].includes(url.protocol)) {
      throw accountError('VALIDATION_ERROR', 'web-terminal endpoint must use wss:// (or https:// discovery)');
    }
    if (url.username || url.password) {
      throw accountError('SAFETY_BLOCK', 'endpoint must not embed credentials');
    }
  }
  return {
    name,
    broker,
    company: broker,
    server,
    login,
    transport,
    nativeLoginProtocol,
    host: host || null,
    endpoint: endpoint || null,
    credentialRef: normalizeCredentialRef(input.credentialRef),
    // Native credential use stays gated even when a profile exists. These
    // flags record corroboration only; they never authorize a login by
    // themselves (allowCredentialUse is a per-call decision, not stored).
    endpointVerified: input.endpointVerified === true,
    createdAt: input.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export function publicAccountProfile(profile, activeName = null) {
  if (!profile) return null;
  return {
    name: profile.name,
    broker: profile.broker || '',
    company: profile.company || profile.broker || '',
    server: profile.server,
    login: profile.login,
    transport: profile.transport,
    nativeLoginProtocol: profile.nativeLoginProtocol || 'auto',
    host: profile.host || null,
    endpoint: profile.endpoint || null,
    credentialRef: { type: profile.credentialRef?.type || 'none', ref: profile.credentialRef?.ref || null },
    endpointVerified: profile.endpointVerified === true,
    allowCredentialUse: false,
    active: profile.name === activeName,
    createdAt: profile.createdAt || null,
    updatedAt: profile.updatedAt || null,
  };
}

export function accountRegistryPath(env = process.env) {
  if (env.MT_USE_ACCOUNTS_FILE) return env.MT_USE_ACCOUNTS_FILE;
  return path.join(runDir(env), 'accounts.json');
}

function writePrivateAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, 0o600);
}

export class AccountRegistry {
  constructor({ env = process.env, filePath = null, vaultResolver = null } = {}) {
    this.env = env;
    this.filePath = filePath || accountRegistryPath(env);
    this.vaultResolver = vaultResolver;
  }

  load() {
    let raw;
    try {
      const info = fs.statSync(this.filePath);
      if (!info.isFile()) throw accountError('VALIDATION_ERROR', 'account registry is not a regular file');
      if ((info.mode & 0o077) !== 0) fs.chmodSync(this.filePath, 0o600);
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, active: null, accounts: [] };
      throw error;
    }
    let data;
    try { data = JSON.parse(raw); } catch {
      throw accountError('ACCOUNT_REGISTRY_CORRUPT', 'account registry is not valid JSON; refusing to overwrite it');
    }
    if (!data || data.version !== 1 || !Array.isArray(data.accounts)) {
      throw accountError('ACCOUNT_REGISTRY_CORRUPT', 'account registry has an unsupported shape; refusing to overwrite it');
    }
    const accounts = data.accounts.map((profile) => validateAccountProfile(profile));
    const active = data.active && accounts.some((p) => p.name === data.active) ? data.active : null;
    return { version: 1, active, accounts };
  }

  save(state) {
    const payload = {
      version: 1,
      active: state.active || null,
      accounts: state.accounts.map((profile) => {
        const { allowCredentialUse, active, ...stored } = publicAccountProfile(profile, state.active);
        return stored;
      }),
    };
    writePrivateAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
    return state;
  }

  list() {
    const state = this.load();
    return {
      active: state.active,
      accounts: state.accounts.map((profile) => publicAccountProfile(profile, state.active)),
    };
  }

  show(name = null) {
    const state = this.load();
    const target = name ? normalizeProfileName(name) : state.active;
    if (!target) throw accountError('ACCOUNT_NOT_SELECTED', 'no account profile is selected');
    const profile = state.accounts.find((p) => p.name === target);
    if (!profile) throw accountError('ACCOUNT_NOT_FOUND', `account profile not found: ${target}`);
    return publicAccountProfile(profile, state.active);
  }

  add(input, { select = false } = {}) {
    const profile = validateAccountProfile(input);
    const state = this.load();
    if (state.accounts.some((p) => p.name.toLowerCase() === profile.name.toLowerCase())) {
      throw accountError('ACCOUNT_DUPLICATE', `account profile already exists: ${profile.name}`);
    }
    const duplicate = state.accounts.find((p) => p.transport === profile.transport
      && p.server === profile.server && p.login === profile.login);
    if (duplicate) {
      throw accountError('ACCOUNT_DUPLICATE', `same transport/server/login already exists as profile: ${duplicate.name}`);
    }
    state.accounts.push(profile);
    if (select || !state.active) state.active = profile.name;
    this.save(state);
    return publicAccountProfile(profile, state.active);
  }

  select(name) {
    const target = normalizeProfileName(name);
    const state = this.load();
    const profile = state.accounts.find((p) => p.name === target);
    if (!profile) throw accountError('ACCOUNT_NOT_FOUND', `account profile not found: ${target}`);
    state.active = profile.name;
    this.save(state);
    return publicAccountProfile(profile, state.active);
  }

  remove(name, { confirm = false, deleteCredential = false, deleteSession = false } = {}) {
    if (confirm !== true) {
      throw accountError('CONFIRM_REQUIRED', 'removing an account profile requires explicit confirm');
    }
    const target = normalizeProfileName(name);
    const state = this.load();
    const index = state.accounts.findIndex((p) => p.name === target);
    if (index < 0) throw accountError('ACCOUNT_NOT_FOUND', `account profile not found: ${target}`);
    const [profile] = state.accounts.splice(index, 1);
    if (state.active === profile.name) state.active = state.accounts[0]?.name || null;
    this.save(state);

    const removed = { profile: true, credential: false, session: false };
    if (deleteSession) {
      deleteSessionState(this.env, profile.server, profile.login);
      removed.session = true;
    }
    if (deleteCredential && profile.credentialRef?.type === 'file') {
      // Only an explicitly requested, separately confirmed deletion touches
      // the credential file; vault/env references are never deleted here.
      try { fs.unlinkSync(profile.credentialRef.ref); removed.credential = true; } catch { /* already gone */ }
    }
    return { removed: publicAccountProfile(profile, null), deleted: removed, active: state.active };
  }

  // Resolve routing config. Environment wins field-by-field so existing
  // MT5_LOGIN/MT5_SERVER/MT5_HOST/MT5_ENDPOINT setups behave exactly as
  // before; the selected (or named) profile only fills gaps.
  resolveConfig(name = null) {
    let profile = null;
    try { profile = this.show(name); } catch (error) {
      if (name || !['ACCOUNT_NOT_SELECTED', 'ACCOUNT_NOT_FOUND'].includes(error.code)) throw error;
    }
    const envLogin = Number(this.env.MT5_LOGIN || 0);
    return {
      profile: profile?.name || null,
      broker: profile?.broker || '',
      company: profile?.company || '',
      transport: profile?.transport || 'web-terminal',
      nativeLoginProtocol: profile?.nativeLoginProtocol || 'auto',
      login: Number.isSafeInteger(envLogin) && envLogin > 0 ? envLogin : profile?.login || 0,
      server: this.env.MT5_SERVER || profile?.server || '',
      host: this.env.MT5_HOST || profile?.host || '',
      endpoint: this.env.MT5_ENDPOINT || profile?.endpoint || '',
      credentialRef: profile?.credentialRef || { type: 'env', ref: 'MT5_PASSWORD' },
      endpointVerified: profile?.endpointVerified === true,
      allowCredentialUse: false,
      source: {
        login: envLogin > 0 ? 'env' : profile ? 'profile' : 'none',
        server: this.env.MT5_SERVER ? 'env' : profile ? 'profile' : 'none',
        host: this.env.MT5_HOST ? 'env' : profile?.host ? 'profile' : 'none',
        endpoint: this.env.MT5_ENDPOINT ? 'env' : profile?.endpoint ? 'profile' : 'none',
      },
    };
  }

  // Read a credential only when a caller explicitly asks. The value is
  // returned to that caller alone and never stored in the registry or logs.
  async resolveCredential(name = null) {
    const config = this.resolveConfig(name);
    const ref = config.credentialRef;
    if (this.env.MT5_PASSWORD) return this.env.MT5_PASSWORD;
    if (ref.type === 'env') {
      const value = this.env[ref.ref];
      if (!value) throw accountError('CREDENTIAL_MISSING', `credential environment variable is not set: ${ref.ref}`);
      return value;
    }
    if (ref.type === 'file') {
      assertPrivateCredentialFile(ref.ref);
      const raw = fs.readFileSync(ref.ref, 'utf8').trim();
      if (!raw) throw accountError('CREDENTIAL_MISSING', 'credential file is empty');
      if (raw.startsWith('{')) {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { throw accountError('CREDENTIAL_INVALID', 'credential file JSON is invalid'); }
        if (!parsed.password) throw accountError('CREDENTIAL_MISSING', 'credential file JSON has no password field');
        return String(parsed.password);
      }
      return raw;
    }
    if (ref.type === 'vault') {
      if (!this.vaultResolver) {
        throw accountError('VAULT_RESOLVER_REQUIRED', 'vault credential references require an injected Secure Vault resolver');
      }
      const value = await this.vaultResolver(ref.ref);
      if (!value) throw accountError('CREDENTIAL_MISSING', 'vault resolver returned no credential');
      return String(value);
    }
    throw accountError('CREDENTIAL_MISSING', 'account profile has no credential reference');
  }
}

export function createAccountRegistry(options = {}) {
  return new AccountRegistry(options);
}
