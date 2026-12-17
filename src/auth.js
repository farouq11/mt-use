import fs from 'node:fs';
import { safetyError, validationError } from './errors.js';
import { assertPrivateCredentialFile } from './accounts.js';
import {
  deleteSessionState, loadOrCreateDeviceId, loadSessionState, saveSessionState, usableToken,
} from './session-state.js';

export class AuthState {
  constructor(env = process.env) {
    this.env = env;
    this.loginId = 0;
    this.server = '';
    this.host = '';
    // No random device ID here: identity is loaded from the persisted
    // session/device file for the account (see loadPersisted), exactly
    // like a human terminal keeping one device identity across restarts.
    this.deviceId = null;
    this.token = null;
    this.um = 0n;
    this.cookie = null;
  }

  configuredLogin(params = {}) {
    const login = Number(params.login ?? this.env.MT5_LOGIN ?? 0);
    return Number.isSafeInteger(login) && login > 0 ? login : 0;
  }

  // Load resume state for one account before connecting, so the WSS
  // upgrade carries the stored wt_dtoken cookie and login can resume
  // with the stored token instead of the password.
  loadPersisted(server, login) {
    this.server = server || '';
    if (!login) return null;
    const state = loadSessionState(this.env, server, login);
    if (state) {
      this.loginId = state.login;
      this.host = state.host;
      this.deviceId = state.deviceId;
      this.token = state.token;
      this.um = state.um;
      this.cookie = state.cookie;
      return state;
    }
    this.deviceId = loadOrCreateDeviceId(this.env, server, login);
    return null;
  }

  persist() {
    if (!this.loginId || !this.server || !this.deviceId) return;
    try {
      saveSessionState(this.env, {
        server: this.server,
        login: this.loginId,
        host: this.host,
        deviceId: this.deviceId,
        token: this.token,
        um: this.um,
        cookie: this.cookie,
      });
    } catch {
      // A failed persist must not break the live session; the next start
      // would fall back to one password login and rewrite the state.
    }
  }

  hasPassword() {
    return Boolean(this.env.MT5_PASSWORD || this.env.MT5_PASSWORD_FILE);
  }

  password() {
    let password = this.env.MT5_PASSWORD;
    if (!password && this.env.MT5_PASSWORD_FILE) {
      assertPrivateCredentialFile(this.env.MT5_PASSWORD_FILE);
      const raw = fs.readFileSync(this.env.MT5_PASSWORD_FILE, 'utf8').trim();
      password = raw.startsWith('{') ? String(JSON.parse(raw).password || '') : raw;
    }
    if (!password) {
      throw safetyError('MT5_PASSWORD is not set. Supply it only through the process environment or a private MT5_PASSWORD_FILE, never chat or CLI arguments.');
    }
    if (Buffer.byteLength(password, 'utf16le') > 64) {
      throw validationError('MT5_PASSWORD exceeds the direct protocol login field limit (32 UTF-16 code units).');
    }
    return password;
  }

  acceptLogin(login, server, payload, host = this.host) {
    this.loginId = Number(login);
    this.server = server || '';
    this.host = host || '';
    const token = payload?.length >= 160 ? Buffer.from(payload.subarray(0, 160)) : null;
    if (usableToken(token)) this.token = token;
    if (payload?.length >= 168) this.um = payload.readBigUInt64LE(160);
    // Persist the rotated token immediately: the next process start
    // resumes this session instead of logging in with the password.
    this.persist();
  }

  clearSession() {
    this.token = null;
    this.um = 0n;
    this.cookie = null;
  }

  // Explicit logout only: forget the resume state so the next start is a
  // real password login. Plain close()/shutdown of the process must NOT
  // call this; closing a terminal keeps the session resumable.
  forgetPersisted() {
    if (this.loginId && this.server) deleteSessionState(this.env, this.server, this.loginId);
    this.clearSession();
  }
}

export function assertNoPasswordParams(params = {}) {
  if (params && typeof params === 'object' && 'password' in params) {
    throw safetyError('Passwords are never accepted in SDK/RPC params. Set MT5_PASSWORD in the environment.');
  }
}
