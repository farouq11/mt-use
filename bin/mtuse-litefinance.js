#!/usr/bin/env node
// Isolated LiteFinance native adapter CLI. Read-only discovery/health only:
// no credential is read, no login is attempted, no order can be sent here.
import { LiteFinanceNativeAdapter } from '../src/native/litefinance/adapter.js';

const command = process.argv[2] || 'health';
const adapter = new LiteFinanceNativeAdapter({ enabled: false });

try {
  if (command === 'health') {
    console.log(JSON.stringify(adapter.health(), null, 2));
  } else if (command === 'capabilities') {
    console.log(JSON.stringify(adapter.capabilities(), null, 2));
  } else if (command === 'discover') {
    const probeTcp = process.argv.includes('--probe-tcp');
    const probeHello = process.argv.includes('--probe-hello');
    console.log(JSON.stringify(await adapter.discoverAccessPoints({ probeTcp, probeHello }), null, 2));
  } else if (command === 'endpoints') {
    console.log(JSON.stringify(adapter.corroboratedEndpoints(), null, 2));
  } else {
    console.error(JSON.stringify({
      ok: false,
      code: 'UNSUPPORTED',
      feature: command,
      reason: 'this CLI only supports health, capabilities, endpoints and discover; it never reads credentials or trades',
    }, null, 2));
    process.exitCode = 2;
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error.code || 'ERROR', message: error.message }, null, 2));
  process.exitCode = 1;
}
