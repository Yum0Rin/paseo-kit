'use strict';
// Wraps every enabled ACP provider in Paseo's config with acp-shellfix.js.
//
// Why: Paseo advertises clientCapabilities.terminal = true to every ACP agent,
// and its Windows terminal resolves to `cmd.exe /c "<command>"`. Any agent that
// honours that capability (CodeBuddy, and any other ACP agent that shells out
// through the client terminal) therefore runs POSIX commands under cmd.exe.
// acp-shellfix.js rewrites initialize to terminal:false, so the agent falls back
// to its own shell detection (Git Bash on this machine).
//
// Idempotent: providers already wrapped are skipped, except that a missing
// env.ACP_SHELLFIX marker is added (Paseo keys its provider snapshot bindings
// on the provider definition, so the marker also forces a fresh validation
// after a failed one has been cached in the running daemon).
// Usage:  node apply-shellfix.js [--dry-run] [--config <path>]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HERE = __dirname;
const PROXY = path.join(HERE, 'acp-shellfix.js');
const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const cfgIdx = argv.indexOf('--config');
const CONFIG =
  (cfgIdx >= 0 && argv[cfgIdx + 1]) ||
  process.env.PASEO_CONFIG ||
  path.join(os.homedir(), '.paseo', 'config.json');

const FIXED_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const NODE = fs.existsSync(FIXED_NODE) ? FIXED_NODE : process.execPath;

function short(list) {
  return list.join(' ');
}

function main() {
  if (!fs.existsSync(CONFIG)) {
    console.error(`config not found: ${CONFIG}`);
    process.exit(1);
  }
  if (!fs.existsSync(PROXY)) {
    console.error(`proxy not found: ${PROXY}`);
    process.exit(1);
  }

  const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  const providers = (cfg.agents && cfg.agents.providers) || {};
  const changed = [];
  const skipped = [];

  for (const [id, p] of Object.entries(providers)) {
    if (!p || typeof p !== 'object') continue;
    if (p.enabled === false) {
      skipped.push(`${id}: disabled`);
      continue;
    }
    if (p.extends !== 'acp') {
      skipped.push(`${id}: not an ACP provider`);
      continue;
    }
    const cmd = Array.isArray(p.command) ? p.command.slice() : null;
    if (!cmd || cmd.length === 0) {
      skipped.push(`${id}: no command`);
      continue;
    }
    if (cmd.some((x) => String(x).includes('acp-shellfix.js'))) {
      if (p.env && p.env.ACP_SHELLFIX === '1') {
        skipped.push(`${id}: already wrapped`);
        continue;
      }
      p.env = { ...(p.env || {}), ACP_SHELLFIX: '1' };
      changed.push({ id, before: '(wrapped, marker missing)', after: 'env.ACP_SHELLFIX=1' });
      continue;
    }
    p.command = [NODE, PROXY, '--', ...cmd];
    p.env = { ...(p.env || {}), ACP_SHELLFIX: '1' };
    changed.push({ id, before: short(cmd), after: short(p.command) });
  }

  console.log(`config: ${CONFIG}`);
  console.log(`mode  : ${DRY ? 'dry-run' : 'write'}`);
  console.log('');
  if (changed.length === 0) {
    console.log('no provider needs wrapping');
  }
  for (const c of changed) {
    console.log(`[wrap] ${c.id}`);
    console.log(`   before: ${c.before}`);
    console.log(`   after : ${c.after}`);
  }
  if (skipped.length) {
    console.log('');
    for (const s of skipped) console.log(`[skip] ${s}`);
  }

  if (!DRY && changed.length > 0) {
    const tmp = CONFIG + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    JSON.parse(fs.readFileSync(tmp, 'utf8')); // read-back sanity check
    fs.renameSync(tmp, CONFIG);
    console.log(`\nwrote ${CONFIG} (${changed.length} provider(s) wrapped)`);
  }
}

main();
