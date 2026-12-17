import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts', 'supervise-fenefx.sh');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('supervisor is single-instance: a second start exits without a duplicate daemon', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mt-use-sup-'));
  const countFile = join(dir, 'starts');
  const stub = join(dir, 'stub-daemon.sh');
  writeFileSync(stub, `#!/usr/bin/env bash\necho start >> "${countFile}"\nsleep 30\n`, { mode: 0o755 });
  const env = {
    ...process.env,
    MT_USE_RUN_DIR: dir,
    MTUSED_GO_BIN: stub,
    MT5_PASSWORD_FILE: join(dir, 'cred'),
    MT5_LOGIN: 'test-login',
  };

  const first = spawn('bash', [script], { env, detached: true });
  try {
    for (let i = 0; i < 50 && !existsSync(countFile); i++) await sleep(100);
    assert.ok(existsSync(countFile), 'first supervisor started the stub daemon');

    const second = spawn('bash', [script], { env });
    const code = await new Promise((resolve) => second.on('exit', resolve));
    assert.equal(code, 0, 'second supervisor exits cleanly');
    await sleep(300);
    assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1,
      'stub daemon was started exactly once');
  } finally {
    try { process.kill(-first.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
});
