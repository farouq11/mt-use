import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Persisted MT5 resume state, shared byte-for-byte with the Go daemon
// (go/internal/broker/session_state.go). A human terminal logs in with a
// password once and resumes the same session from its stored
// token/cookie/device identity on every restart. The Node client used to
// generate a random device ID and keep the token only in memory, so every
// CLI run was a fresh password login on a fresh "device". The token is a
// credential: the file is private (0600), written atomically, never logged.

export function safeServerName(server) {
  return String(server || '').replace(/[^A-Za-z0-9-]/g, '-');
}

// The resume state must live in ONE place per account. It used to be
// resolved relative to the process working directory ("run/..."), so a
// CLI run or daemon started outside the repo root silently created a
// fresh run/ directory, a fresh device ID, and a fresh password login —
// exactly the multi-device pattern prop analytics reject. Anchor the
// default to the package root (the parent of src/), honor MT_USE_RUN_DIR
// (the supervisors already export it), and keep the explicit per-file
// overrides winning.
export function runDir(env = process.env) {
  if (env.MT_USE_RUN_DIR) return env.MT_USE_RUN_DIR;
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'run');
}

export function sessionStatePath(env, server, login) {
  if (env.MT5_SESSION_FILE) return env.MT5_SESSION_FILE;
  return path.join(runDir(env), `.session-${safeServerName(server)}-${login}.json`);
}

export function deviceIdPath(env, server, login) {
  if (env.MT5_DEVICE_ID_FILE) return env.MT5_DEVICE_ID_FILE;
  return path.join(runDir(env), `.device-id-${safeServerName(server)}-${login}`);
}

function writePrivateAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

export function usableToken(token) {
  return Buffer.isBuffer(token) && token.length === 160 && token.some((b) => b !== 0);
}

// Returns null when no usable resume state exists (missing, corrupt, or a
// different account). A corrupt file is left for inspection; the caller
// falls back to one password login and overwrites it with fresh state.
export function loadSessionState(env, server, login) {
  const filePath = sessionStatePath(env, server, login);
  let raw;
  try {
    const info = fs.statSync(filePath);
    if (!info.isFile()) return null;
    if ((info.mode & 0o077) !== 0) fs.chmodSync(filePath, 0o600);
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    return null;
  }
  if (Number(state.login) !== Number(login) || state.server !== server) return null;
  const deviceId = Buffer.from(String(state.device_id || ''), 'hex');
  if (deviceId.length !== 16) return null;
  const token = Buffer.from(String(state.token || ''), 'hex');
  return {
    server: state.server,
    login: Number(state.login),
    host: state.host || '',
    deviceId,
    token: usableToken(token) ? token : null,
    um: BigInt(state.um || 0),
    cookie: state.cookie || null,
  };
}

export function saveSessionState(env, { server, login, host, deviceId, token, um, cookie }) {
  const state = {
    version: 1,
    server,
    login: Number(login),
    host: host || '',
    device_id: Buffer.from(deviceId).toString('hex'),
    token: usableToken(token) ? Buffer.from(token).toString('hex') : '',
    um: Number(um || 0),
    cookie: cookie || '',
    saved_at: new Date().toISOString(),
  };
  writePrivateAtomic(sessionStatePath(env, server, login), `${JSON.stringify(state)}\n`);
  ensureDeviceIdFile(env, server, login, deviceId);
}

export function deleteSessionState(env, server, login) {
  try {
    fs.unlinkSync(sessionStatePath(env, server, login));
  } catch {
    // Already gone: explicit logout stays a no-op.
  }
}

export function ensureDeviceIdFile(env, server, login, deviceId) {
  const filePath = deviceIdPath(env, server, login);
  try {
    const existing = Buffer.from(fs.readFileSync(filePath, 'utf8').trim(), 'hex');
    if (existing.length === 16 && existing.equals(deviceId)) return;
  } catch {
    // Missing/corrupt: write the session identity below.
  }
  writePrivateAtomic(filePath, `${Buffer.from(deviceId).toString('hex')}\n`);
}

// Stable per-account device identity: session state wins, then the
// standalone device-ID file, and a new identity is created only once.
export function loadOrCreateDeviceId(env, server, login) {
  const filePath = deviceIdPath(env, server, login);
  try {
    const existing = Buffer.from(fs.readFileSync(filePath, 'utf8').trim(), 'hex');
    if (existing.length === 16) return existing;
  } catch {
    // Missing/corrupt: create once below.
  }
  const id = crypto.randomBytes(16);
  writePrivateAtomic(filePath, `${id.toString('hex')}\n`);
  return id;
}
