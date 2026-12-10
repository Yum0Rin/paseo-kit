#!/usr/bin/env node
'use strict';
// ACP stdio proxy: on `initialize`, forces clientCapabilities.terminal = false.
//
// Why: Paseo advertises terminal:true, so CodeBuddy intercepts its Bash tool and
// routes every command through ACP terminal/create. Paseo's Windows terminal
// resolves to `cmd.exe /c "<command>"` (hardcoded), so POSIX syntax breaks
// (pwd, $VAR, ;, /dev/null). With terminal:false CodeBuddy falls back to its own
// shell detection, which finds Git Bash on this machine.
//
// Usage:  node acp-shellfix.js -- <cmd> [args...]
// Env:    ACP_SHELLFIX_DISABLE=1   pass everything through untouched (kill switch)

const { spawn } = require('node:child_process');

const VERSION = 'v1-2026-11-20';
const DISABLED = process.env.ACP_SHELLFIX_DISABLE === '1';

function note(msg) {
  process.stderr.write(`[acp-shellfix ${VERSION}] ${msg}\n`);
}

// Returns a rewritten copy, or null when the message needs no change.
function rewriteInitialize(msg) {
  if (!msg || msg.method !== 'initialize') return null;
  const caps = msg.params && msg.params.clientCapabilities;
  if (!caps || typeof caps !== 'object') return null;
  if (caps.terminal === false) return null;
  return {
    ...msg,
    params: {
      ...msg.params,
      clientCapabilities: { ...caps, terminal: false },
    },
  };
}

function selftest() {
  const input = {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: true,
        _meta: { 'codebuddy.ai': { mainAgentSupport: false } },
      },
      clientInfo: { name: 'Paseo', version: 'dev' },
    },
  };
  const out = rewriteInitialize(input);
  if (!out) throw new Error('selftest: initialize not rewritten');
  if (out.params.clientCapabilities.terminal !== false) throw new Error('selftest: terminal not cleared');
  if (out.params.clientCapabilities.fs.readTextFile !== false) throw new Error('selftest: fs mutated');
  if (!out.params.clientCapabilities._meta) throw new Error('selftest: _meta dropped');
  if (!out.params.clientInfo) throw new Error('selftest: params dropped');
  if (input.params.clientCapabilities.terminal !== true) throw new Error('selftest: input object mutated');
  if (rewriteInitialize({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: {} }) !== null) {
    throw new Error('selftest: non-initialize rewritten');
  }
  if (rewriteInitialize({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }) !== null) {
    throw new Error('selftest: initialize without capabilities rewritten');
  }
  process.stdout.write('selftest ok\n');
}

function resolveChild(argv) {
  const sep = argv.indexOf('--');
  if (sep < 0 || !argv[sep + 1]) return null;
  return { cmd: argv[sep + 1], args: argv.slice(sep + 2) };
}

// cmd.exe needs the executable quoted when its path contains spaces (npx.cmd
// lives under "C:\Program Files\..."). spawn's own shell:true quoting is not
// reliable, so build the command line ourselves and pass it verbatim.
function quoteWinArg(arg) {
  const s = String(arg);
  if (s === '' || /[\s"&|<>^]/.test(s)) return '"' + s.replace(/"/g, '\\"') + '"';
  return s;
}

function spawnTarget(target, env) {
  const needsShell = /\.(cmd|bat)$/i.test(target.cmd);
  if (!needsShell) {
    return spawn(target.cmd, target.args, { stdio: ['pipe', 'pipe', 'inherit'], env });
  }
  const line = `"${[target.cmd, ...target.args].map(quoteWinArg).join(' ')}"`;
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env,
    windowsVerbatimArguments: true,
  });
}

function sendLine(child, payload) {
  if (!child.stdin.writable) return;
  child.stdin.write(Buffer.concat([payload, Buffer.from('\n')]));
}

function forward(line, child) {
  let payload = line;
  const text = line.toString('utf8');
  if (text.includes('"initialize"')) {
    try {
      const rewritten = rewriteInitialize(JSON.parse(text));
      if (rewritten) {
        payload = Buffer.from(JSON.stringify(rewritten), 'utf8');
        note('initialize: clientCapabilities.terminal -> false');
      }
    } catch {
      /* not a JSON-RPC line we understand; forward untouched */
    }
  }
  sendLine(child, payload);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) return selftest();
  if (argv.includes('--version')) return process.stdout.write(`acp-shellfix ${VERSION}\n`);

  const target = resolveChild(argv);
  if (!target) {
    note('missing child command: expected "-- <cmd> [args...]"');
    process.exit(2);
  }
  const needsShell = /\.(cmd|bat)$/i.test(target.cmd);
  note(
    `child: ${[target.cmd, ...target.args].join(' ')}${needsShell ? ' (shell)' : ''}` +
      (DISABLED ? ' DISABLED' : '')
  );

  const child = spawnTarget(target, { ...process.env, ACP_SHELLFIX_WRAPPED: '1' });
  child.on('error', (error) => {
    note(`spawn failed: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => process.exit(code == null ? (signal ? 1 : 0) : code));
  child.stdout.pipe(process.stdout);

  let acc = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    acc = Buffer.concat([acc, chunk]);
    let nl;
    while ((nl = acc.indexOf(0x0a)) >= 0) {
      const line = acc.subarray(0, nl);
      acc = acc.subarray(nl + 1);
      if (DISABLED) sendLine(child, line);
      else forward(line, child);
    }
  });
  process.stdin.on('end', () => {
    if (acc.length) {
      if (DISABLED) sendLine(child, acc);
      else forward(acc, child);
    }
    child.stdin.end();
  });
  process.stdin.resume();
}

main();
