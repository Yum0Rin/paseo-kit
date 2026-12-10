'use strict';
// End-to-end check for acp-shellfix.js: spawns the proxy with an echo child,
// sends an initialize + a normal request, and verifies only terminal is cleared.
const { spawn } = require('node:child_process');
const path = require('node:path');

const proxy = path.join(__dirname, 'acp-shellfix.js');
const echo = `
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (l) => process.stdout.write(l + '\\n'));
`;

const child = spawn(process.execPath, [proxy, '--', process.execPath, '-e', echo], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let out = '';
child.stdout.on('data', (d) => (out += d.toString()));
child.stderr.on('data', (d) => process.stderr.write('[proxy] ' + d.toString()));

const init = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: true },
    clientInfo: { name: 'Paseo', version: 'dev' },
  },
};
const other = { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: 'C:/' } };

child.stdin.write(JSON.stringify(init) + '\n');
child.stdin.write(JSON.stringify(other) + '\n');

setTimeout(() => {
  child.stdin.end();
  setTimeout(() => {
    let ok = false;
    let detail = '';
    try {
      const lines = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const a = lines.find((x) => x.id === 1);
      const b = lines.find((x) => x.id === 2);
      ok =
        !!a &&
        a.params.clientCapabilities.terminal === false &&
        a.params.clientCapabilities.fs.readTextFile === false &&
        a.params.clientInfo.name === 'Paseo' &&
        !!b &&
        JSON.stringify(b) === JSON.stringify(other);
      detail = JSON.stringify(lines);
    } catch (e) {
      detail = 'parse error: ' + e.message + ' raw=' + out;
    }
    console.log(ok ? 'e2e ok' : 'e2e FAIL\n' + detail);
    child.kill();
    process.exit(ok ? 0 : 1);
  }, 400);
}, 600);
