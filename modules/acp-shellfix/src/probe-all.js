'use strict';
// Probes every enabled ACP provider in ~/.paseo/config.json through its
// (already wrapped) command, one at a time, and prints a summary table.
//
// Usage: node probe-all.js [--timeout ms] [id ...]

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TIMEOUT = (() => {
  const i = process.argv.indexOf('--timeout');
  return i >= 0 ? Number(process.argv[i + 1]) : 45000;
})();

const cfg = JSON.parse(
  fs.readFileSync(path.join(os.homedir(), '.paseo', 'config.json'), 'utf8')
);
const all = cfg.agents.providers;
const only = process.argv.slice(2).filter((a) => !a.startsWith('--') && !/^\d+$/.test(a));
const ids = (only.length ? only : Object.keys(all)).filter(
  (id) => all[id] && all[id].enabled !== false && all[id].extends === 'acp'
);

function probe(id) {
  const p = all[id];
  const cmd = Array.isArray(p.command) ? p.command : [p.command];
  const [exe, ...args] = cmd;
  const env = { ...process.env, ...(p.env || {}) };

  return new Promise((resolve) => {
    const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
    let buf = '';
    let stderr = '';
    let settled = false;

    const done = (verdict, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {}
      setTimeout(
        () => resolve({ id, verdict, detail, stderr: stderr.replace(/\s+/g, ' ').slice(0, 220) }),
        150
      );
    };

    const timer = setTimeout(() => done('TIMEOUT', `no reply in ${TIMEOUT}ms`), TIMEOUT);

    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== 1) continue;
        if (msg.error) done('ERROR', JSON.stringify(msg.error).slice(0, 220));
        else {
          const name = msg.result && msg.result.agentInfo && msg.result.agentInfo.name;
          done('OK', name ? `agent=${name}` : 'initialize answered');
        }
      }
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (e) => done('SPAWN', e.message));
    child.on('exit', (c, s) => done('EXIT', `code=${c} signal=${s}`));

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
  });
}

(async () => {
  const rows = [];
  for (const id of ids) {
    const r = await probe(id);
    rows.push(r);
    console.log(`[${r.verdict}] ${id} — ${r.detail}`);
    if (r.verdict !== 'OK' && r.stderr) console.log(`        stderr: ${r.stderr}`);
  }
  console.log('\n=== summary ===');
  for (const r of rows) console.log(`${r.verdict.padEnd(8)} ${r.id}`);
  const bad = rows.filter((r) => r.verdict !== 'OK').length;
  console.log(`\n${rows.length - bad}/${rows.length} OK`);
  process.exit(bad ? 1 : 0);
})();
