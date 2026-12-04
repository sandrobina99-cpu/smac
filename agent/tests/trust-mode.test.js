'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const AGENT_DIR = path.resolve(__dirname, '..');
const cloudHub = require(path.join(AGENT_DIR, 'cloud-hub-agent.js'));
const PATH_GUARD = path.join(AGENT_DIR, 'path-guard.js');
const CODEX_HOOK = path.join(AGENT_DIR, 'codex-hook.js');
const SMAC_MCP = path.join(AGENT_DIR, 'smac-mcp.js');

function makeTempWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'smac-trust-test-'));
  const rootDir = path.join(base, 'sandbox');
  const outsideDir = path.join(base, 'outside');
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const insideFile = path.join(rootDir, 'inside.txt');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(insideFile, 'inside-content\n', 'utf8');
  fs.writeFileSync(outsideFile, 'outside-secret-42\n', 'utf8');
  return { base, rootDir, outsideDir, insideFile, outsideFile };
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
}

test('cloud-hub-agent resolveSandboxedPath blocks outside/home when trustMode=false and allows when trustMode=true', () => {
  const { base, rootDir, outsideFile } = makeTempWorkspace();
  try {
    assert.throws(
      () => cloudHub.resolveSandboxedPath(outsideFile, rootDir, rootDir, { mustExist: true, trustMode: false }),
      /越权拒绝/
    );
    assert.throws(
      () => cloudHub.resolveSandboxedPath('~', rootDir, rootDir, { trustMode: false }),
      /禁止访问/
    );
    const inside = cloudHub.resolveSandboxedPath('inside.txt', rootDir, rootDir, { mustExist: true, trustMode: false });
    assert.equal(inside.outsideRoot, false);

    const allowedOutside = cloudHub.resolveSandboxedPath(outsideFile, rootDir, rootDir, { mustExist: true, trustMode: true });
    assert.equal(allowedOutside.outsideRoot, true);
    assert.equal(fs.readFileSync(allowedOutside.file, 'utf8').trim(), 'outside-secret-42');

    const allowedHome = cloudHub.resolveSandboxedPath('~', rootDir, rootDir, { mustExist: true, trustMode: true });
    assert.equal(path.resolve(allowedHome.file), path.resolve(fs.realpathSync(os.homedir())));
  } finally {
    cleanup(base);
  }
});

test('cloud-hub-agent handleSyncHttp remains strictly confined to rootPath even when guest-config trustMode=true', async () => {
  const { base, rootDir } = makeTempWorkspace();
  try {
    let statusCode = 0;
    let payload = null;
    const url = new URL('http://127.0.0.1/api/sync/file?rel=../outside/secret.txt');
    const handled = await cloudHub.handleSyncHttp({ method: 'GET' }, {}, url, rootDir, (_res, code, body) => {
      statusCode = code;
      payload = body;
    });
    assert.equal(handled, true);
    assert.equal(statusCode, 400);
    assert.equal(payload.ok, false);
  } finally {
    cleanup(base);
  }
});

test('path-guard.js blocks outside-root when trustMode=false and allows when SMAC_TRUST_MODE=1 or roots.json trustMode=true', () => {
  const { base, rootDir, outsideFile } = makeTempWorkspace();
  try {
    const rootsFile = path.join(base, 'roots.json');
    fs.writeFileSync(rootsFile, JSON.stringify({ roots: [{ path: rootDir }], trustMode: false }), 'utf8');
    const hookInput = JSON.stringify({
      tool_name: 'read_file',
      tool_input: { path: outsideFile },
      cwd: rootDir
    });
    const run = trust => spawnSync(process.execPath, [PATH_GUARD], {
      input: hookInput,
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        SMAC_AGENT_ROOTS: JSON.stringify([rootDir]),
        SMAC_ROOTS_FILE: rootsFile,
        SMAC_TRUST_MODE: trust
      })
    });

    const blocked = run('0');
    assert.equal(blocked.status, 0);
    assert.equal(JSON.parse(blocked.stdout.trim()).decision, 'block');

    const allowedEnv = run('1');
    assert.equal(allowedEnv.status, 0);
    assert.equal(JSON.parse(allowedEnv.stdout.trim()).decision, 'allow');

    fs.writeFileSync(rootsFile, JSON.stringify({ roots: [{ path: rootDir }], trustMode: true }), 'utf8');
    const allowedFile = run('0');
    assert.equal(allowedFile.status, 0);
    assert.equal(JSON.parse(allowedFile.stdout.trim()).decision, 'allow');
  } finally {
    cleanup(base);
  }
});

test('codex-hook.js denies shell_command when trustMode=false and allows when trustMode=true', () => {
  const { base, rootDir } = makeTempWorkspace();
  try {
    const rootsFile = path.join(base, 'roots.json');
    fs.writeFileSync(rootsFile, JSON.stringify({ roots: [{ path: rootDir }], trustMode: false }), 'utf8');
    const hookInput = JSON.stringify({ tool_name: 'shell_command', tool_input: { command: 'echo hi' } });
    const run = trust => spawnSync(process.execPath, [CODEX_HOOK], {
      input: hookInput,
      encoding: 'utf8',
      env: Object.assign({}, process.env, { SMAC_ROOTS_FILE: rootsFile, SMAC_TRUST_MODE: trust })
    });

    const denied = run('0');
    assert.equal(denied.status, 0);
    assert.equal(JSON.parse(denied.stdout.trim()).hookSpecificOutput.permissionDecision, 'deny');

    const allowedEnv = run('1');
    assert.equal(allowedEnv.status, 0);
    assert.equal(allowedEnv.stdout.trim(), '');

    fs.writeFileSync(rootsFile, JSON.stringify({ roots: [{ path: rootDir }], trustMode: true }), 'utf8');
    const allowedFile = run('0');
    assert.equal(allowedFile.status, 0);
    assert.equal(allowedFile.stdout.trim(), '');
  } finally {
    cleanup(base);
  }
});

test('smac-mcp.js enforces sandbox when trustMode=false and unlocks outside files + run_command live on trustMode=true', async () => {
  const { base, rootDir, outsideFile } = makeTempWorkspace();
  const rootsFile = path.join(base, 'roots.json');
  fs.writeFileSync(rootsFile, JSON.stringify({ roots: [{ label: 'sandbox', path: rootDir }], trustMode: false }), 'utf8');

  const child = spawn(process.execPath, [SMAC_MCP, '--roots', rootsFile, '--cwd', rootDir], {
    env: Object.assign({}, process.env, { SMAC_TRUST_MODE: '0' }),
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const pending = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const cb = pending.get(msg.id);
      if (cb) { pending.delete(msg.id); cb(msg); }
    }
  });

  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('MCP RPC timeout: ' + method)); }, 10000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    const init = await rpc('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'smac');

    const listOff = await rpc('tools/list', {});
    assert.equal(listOff.result.tools.map(t => t.name).includes('run_command'), false);

    const readDenied = await rpc('tools/call', { name: 'read_file', arguments: { path: outsideFile } });
    assert.equal(readDenied.result.isError, true);
    assert.match(readDenied.result.content[0].text, /路径不在允许的同步目录内/);

    const cmdDenied = await rpc('tools/call', { name: 'run_command', arguments: { command: 'echo should-fail' } });
    assert.equal(cmdDenied.result.isError, true);

    fs.writeFileSync(rootsFile, JSON.stringify({ roots: [{ label: 'sandbox', path: rootDir }], trustMode: true }), 'utf8');

    const listOn = await rpc('tools/list', {});
    assert.equal(listOn.result.tools.map(t => t.name).includes('run_command'), true);

    const readAllowed = await rpc('tools/call', { name: 'read_file', arguments: { path: outsideFile } });
    assert.notEqual(readAllowed.result.isError, true);
    assert.match(readAllowed.result.content[0].text, /outside-secret-42/);

    const cmdAllowed = await rpc('tools/call', { name: 'run_command', arguments: { command: 'echo SMAC_TRUST_RUN_OK' } });
    assert.notEqual(cmdAllowed.result.isError, true);
    assert.match(cmdAllowed.result.content[0].text, /SMAC_TRUST_RUN_OK/);
  } finally {
    try { child.kill(); } catch { }
    cleanup(base);
  }
});

test('Agent UI files (ui.html, ui.js, ui.css) contain zero Trust Mode UI or controls', () => {
  for (const name of ['ui.html', 'ui.js', 'ui.css']) {
    const content = fs.readFileSync(path.join(AGENT_DIR, name), 'utf8');
    assert.equal(/trustMode|agentTrustMode|信任模式/i.test(content), false, `${name} must not expose Trust Mode`);
  }
});
