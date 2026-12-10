'use strict';
// Probes one provider from ~/.paseo/config.json: starts its (already wrapped)
// command and sends a single ACP `initialize`, reporting whether the agent
// answers. This tests the proxy chain without going through Paseo.
//
// Usage: node test-acp-init.js <providerId> [--timeout ms]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const id = process.argv[2];
const tIdx = process.argv.indexOf('--timeout');
const TIMEOUT = tIdx >= 0 ? Number(process.argv[tIdx + 1]) : 20000;

if (!id) {
  console.error('usage: node test-acp-init.js <providerId> [--timeout ms]');
  process.exit(2);
}

const cfgPath = path.join(os.homedir(), '.paseo', 'config.json');
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const provider = cfg.agents.providers[id];
if (!provider) {
  console.error(`provider not found: ${id}`);
  process.exit(2);
}

const cmd = Array.isArray(provider.command) ? provider.command : [provider.command];
const [exe, ...args] = cmd;
const env = { ...process.env, ...(provider.env || {}) };

console.log(`[probe] ${id}`);
console.log(`[probe] cmd: ${cmd.join(' ')}`);

const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
let buf = '';
let done = false;

function finish(code, msg) {
  if (done) return;
  done = true;
  console.log(msg);
  try {
    child.kill();
  } catch {}
  setTimeout(() => process.exit(code), 100);
}

child.stdout.on('data', (d) => {
  buf += d.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        if (msg.error) finish(1, `[probe] initialize ERROR: ${JSON.stringify(msg.error)}`);
        else finish(0, `[probe] initialize OK: ${JSON.stringify(msg.result).slice(0, 300)}`);
      }
    } catch {
      /* ignore non-JSON output */
    }
  }
});

child.stderr.on('data', (d) => {
  const text = d.toString('utf8').trim();
  if (text) console.log('[stderr] ' + text.split('\n').slice(0, 6).join('\n[stderr] '));
});

child.on('error', (e) => finish(1, `[probe] spawn failed: ${e.message}`));
child.on('exit', (code, signal) => finish(1, `[probe] exited before initialize (code=${code} signal=${signal})`));

const init = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true },
    clientInfo: { name: 'probe', version: '0' },
  },
};

child.stdin.write(JSON.stringify(init) + '\n');

setTimeout(() => finish(1, `[probe] timeout after ${TIMEOUT}ms`), TIMEOUT);
