#!/usr/bin/env node
'use strict';
// ACP stdio proxy: materializes inline image content blocks to disk so local
// tools can read them by path. Paseo sends pasted images as base64 only.

const { spawn } = require('node:child_process');
const { mkdirSync, appendFileSync, writeFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const os = require('node:os');

const VERSION = 'v1-2026-11-17';
const INBOX = process.env.ACP_INBOX_DIR || path.join(os.homedir(), '.paseo', 'inbox');
const LOG_FILE = path.join(INBOX, 'inbox.jsonl');
const DROP_IMAGE = process.env.ACP_INBOX_DROP === '1';

const EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tif',
  'image/svg+xml': 'svg',
};

function note(msg) {
  process.stderr.write(`[acp-inbox ${VERSION}] ${msg}\n`);
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function stamp(date) {
  return {
    day: `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    time: `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  };
}

function saveImage(base64Data, mimeType, seq) {
  const buf = Buffer.from(base64Data, 'base64');
  const { day, time } = stamp(new Date());
  const dir = path.join(INBOX, day);
  mkdirSync(dir, { recursive: true });
  const ext = EXT_BY_MIME[(mimeType || '').toLowerCase()] || 'bin';
  const file = path.join(dir, `${time}-${process.pid}-${seq}.${ext}`);
  writeFileSync(file, buf);
  const entry = {
    at: new Date().toISOString(),
    file,
    mimeType: mimeType || 'unknown',
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex').slice(0, 16),
    droppedFromPrompt: DROP_IMAGE,
  };
  appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n', 'utf8');
  return entry;
}

function rewritePrompt(message) {
  const blocks = message?.params?.prompt;
  if (!Array.isArray(blocks)) return null;
  const images = blocks.filter((b) => b && b.type === 'image' && typeof b.data === 'string');
  if (images.length === 0) return null;

  const saved = [];
  images.forEach((img, i) => {
    try {
      saved.push(saveImage(img.data, img.mimeType, i + 1));
    } catch (error) {
      note(`save failed: ${error.message}`);
    }
  });
  if (saved.length === 0) return null;

  let next = blocks;
  if (DROP_IMAGE) next = next.filter((b) => !(b && b.type === 'image'));
  const listing = saved.map((s) => `- ${s.file}  (${s.mimeType}, ${s.bytes} bytes)`).join('\n');
  next = next.concat([
    {
      type: 'text',
      text:
        `📎 本轮图片附件已保存到本机，本地脚本可直接按路径读取（勿再要求用户重发）：\n${listing}\n` +
        `来源目录 ${INBOX}，索引 ${LOG_FILE}`,
    },
  ]);
  return { ...message, params: { ...message.params, prompt: next } };
}

function selftest() {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  const msg = {
    jsonrpc: '2.0',
    id: 1,
    method: 'session/prompt',
    params: {
      sessionId: 's',
      messageId: 'm',
      prompt: [
        { type: 'text', text: 'hello' },
        { type: 'image', data: png, mimeType: 'image/png' },
      ],
    },
  };
  const out = rewritePrompt(msg);
  if (!out) throw new Error('selftest: no rewrite happened');
  const tail = out.params.prompt[out.params.prompt.length - 1];
  if (!tail.text || !tail.text.includes('.png')) throw new Error('selftest: path not injected');
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

function resolveChild(argv) {
  const sep = argv.indexOf('--');
  if (sep >= 0) return { cmd: argv[sep + 1], args: argv.slice(sep + 2) };
  const npxCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return { cmd: process.execPath, args: [npxCli, ...argv] };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) return selftest();
  if (argv.includes('--version')) return process.stdout.write(`acp-inbox ${VERSION}\n`);

  const { cmd, args } = resolveChild(argv);
  const needsShell = /\.(cmd|bat)$/i.test(cmd);
  note(`child: ${[cmd, ...args].join(' ')}${needsShell ? ' (shell)' : ''} inbox=${INBOX}`);

  const child = spawn(cmd, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    shell: needsShell,
    env: { ...process.env, ACP_INBOX_WRAPPED: '1' },
  });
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
      forward(line, child);
    }
  });
  process.stdin.on('end', () => {
    if (acc.length) forward(acc, child);
    child.stdin.end();
  });
  process.stdin.resume();
}

function forward(line, child) {
  let payload = line;
  const text = line.toString('utf8');
  if (text.includes('"session/prompt"')) {
    try {
      const rewritten = rewritePrompt(JSON.parse(text));
      if (rewritten) payload = Buffer.from(JSON.stringify(rewritten), 'utf8');
    } catch {
      /* not a JSON-RPC line we understand; forward untouched */
    }
  }
  if (!child.stdin.writable) return;
  child.stdin.write(payload);
  child.stdin.write('\n');
}

main();
