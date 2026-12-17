import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAccountRegistry, createClient } from '../src/index.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mt-use-accounts-'));
}

test('account registry: add/list/select/show/remove without storing passwords', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'accounts.json');
  const credentialFile = path.join(dir, '.cred');
  fs.writeFileSync(credentialFile, 'ExamplePassword\n', { mode: 0o600 });
  const registry = createAccountRegistry({ env: {}, filePath });

  const added = registry.add({
    name: 'litefinance-cent',
    broker: 'LiteFinance',
    server: 'LiteFinance-MT5-Live',
    login: 12345678,
    transport: 'native',
    nativeLoginProtocol: 'fb80',
    endpoint: 'tcp://18.198.252.47:1965',
    credentialRef: { type: 'file', ref: credentialFile },
    endpointVerified: true,
  }, { select: true });
  assert.equal(added.active, true);
  assert.equal(added.allowCredentialUse, false);
  assert.equal(added.endpointVerified, true);
  assert.equal(added.nativeLoginProtocol, 'fb80');
  assert.equal(registry.resolveConfig().nativeLoginProtocol, 'fb80');

  registry.add({
    name: 'demo-web', broker: 'Example', server: 'Example-Demo', login: 222,
    transport: 'web-terminal', host: 'terminal.example.com',
    credentialRef: { type: 'vault', ref: 'vault-item-1' },
  });
  assert.equal(registry.list().accounts.length, 2);
  assert.equal(registry.show().name, 'litefinance-cent');
  assert.equal(registry.select('demo-web').active, true);
  assert.equal(registry.show('litefinance-cent').transport, 'native');

  const raw = fs.readFileSync(filePath, 'utf8');
  assert.equal(raw.includes('ExamplePassword'), false);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);

  assert.throws(() => registry.add({
    name: 'litefinance-cent', server: 'Other', login: 999,
  }), /already exists/);
  assert.throws(() => registry.add({
    name: 'dupe', server: 'LiteFinance-MT5-Live', login: 12345678, transport: 'native',
  }), /same transport\/server\/login/);
  assert.throws(() => registry.add({
    name: 'bad', server: 'S', login: 1, password: 'nope',
  }), /raw passwords are never accepted/);

  assert.throws(() => registry.remove('demo-web'), /explicit confirm/);
  const removed = registry.remove('demo-web', { confirm: true });
  assert.equal(removed.deleted.credential, false);
  assert.equal(fs.existsSync(credentialFile), true);

  const removedNative = registry.remove('litefinance-cent', { confirm: true, deleteCredential: true });
  assert.equal(removedNative.deleted.credential, true);
  assert.equal(fs.existsSync(credentialFile), false);
  assert.equal(registry.list().active, null);
});

test('account config: env wins over profile, profile fills gaps', async () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'accounts.json');
  const registry = createAccountRegistry({
    env: { MT5_SERVER: 'Env-Server', MT5_HOST: 'env.example.com' },
    filePath,
  });
  registry.add({
    name: 'web', broker: 'Example', server: 'Profile-Server', login: 4242,
    transport: 'web-terminal', host: 'profile.example.com',
    credentialRef: { type: 'env', ref: 'MT5_PASSWORD' },
  }, { select: true });
  const config = registry.resolveConfig();
  assert.equal(config.server, 'Env-Server');
  assert.equal(config.host, 'env.example.com');
  assert.equal(config.login, 4242);
  assert.equal(config.source.server, 'env');
  assert.equal(config.source.login, 'profile');

  const vaultRegistry = createAccountRegistry({
    env: {}, filePath, vaultResolver: async (ref) => (ref === 'item' ? 'VaultPassword' : null),
  });
  vaultRegistry.add({
    name: 'vaulted', server: 'Vault-Server', login: 777,
    credentialRef: { type: 'vault', ref: 'item' },
  });
  assert.equal(await vaultRegistry.resolveCredential('vaulted'), 'VaultPassword');
});

test('credential file must be private', () => {
  const dir = tempDir();
  const credentialFile = path.join(dir, '.cred');
  fs.writeFileSync(credentialFile, 'ExamplePassword', { mode: 0o644 });
  fs.chmodSync(credentialFile, 0o644);
  const registry = createAccountRegistry({ env: {}, filePath: path.join(dir, 'accounts.json') });
  assert.throws(() => registry.add({
    name: 'x', server: 'S', login: 1, credentialRef: { type: 'file', ref: credentialFile },
  }), /must be private \(0600\)/);
});

test('SDK client exposes account management and fills web routing from profile', async () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'accounts.json');
  const client = createClient({ mock: true, env: {}, accountsFile: filePath });
  client.accountAdd({
    name: 'demo', broker: 'Example', server: 'Example-Demo', login: 1001,
    transport: 'web-terminal', host: 'terminal.example.com',
  }, { select: true });
  assert.equal(client.accountList().active, 'demo');
  assert.equal(client.accountShow().server, 'Example-Demo');
  await client.close();
});

test('CLI account add/list/show/select/remove with JSON and no password output', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'accounts.json');
  const cli = path.join(process.cwd(), 'bin/mtuse.js');
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, '--json', ...args], {
    encoding: 'utf8',
    env: { ...process.env, MT_USE_ACCOUNTS_FILE: filePath },
  }));

  const added = run('account', 'add', '--name', 'lite', '--broker', 'LiteFinance',
    '--server', 'LiteFinance-MT5-Live', '--login', '12345678', '--transport', 'native',
    '--endpoint', 'tcp://18.198.252.47:1965', '--native-login-protocol', 'fb80', '--credential-vault-ref', 'item-1', '--select');
  assert.equal(added.ok, true);
  assert.equal(added.result.active, true);
  assert.equal(added.result.nativeLoginProtocol, 'fb80');
  assert.equal(JSON.stringify(added).includes('password'), false);

  assert.equal(run('account', 'list').result.accounts.length, 1);
  assert.equal(run('account', 'show', 'lite').result.credentialRef.type, 'vault');
  assert.equal(run('account', 'select', 'lite').result.active, true);
  assert.equal(run('account', 'remove', 'lite', '--yes').result.deleted.credential, false);
  assert.equal(run('account', 'list').result.accounts.length, 0);
});
