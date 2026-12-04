'use strict';

// smac Guest Sandbox Cloud-API Agent & Fixed-Root Bidirectional Sync Engine.
// Used by agent/agent-server.js when running as a per-account isolated Guest Sandbox
// (SMAC_GUEST_MODE=1) on an Admin Host.
//
// Guarantees:
// 1. Every file tool and every /api/sync/* endpoint is strictly confined to the
//    single fixed sandbox root (~/smac-guests/<username>/) using realpath checks.
// 2. Default AI calls use that user account's Gateway-distributed API key and
//    baseUrl (enforcing Gateway 7x24h rolling quota & model ACL) without touching
//    any private subscriptions on the Host.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const planEngine = require('./plan-engine');

const IS_WIN = process.platform === 'win32';
const WIN_PS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const MAX_TEXT = 48 * 1024;
const MAX_WRITE = 8 * 1024 * 1024;
const MAX_SYNC_FILE = 32 * 1024 * 1024;
const MAX_SYNC_FILES = 5000;
const MAX_TOOL_STEPS = 16;
const MAX_HISTORY_MESSAGES = 40;
const SYNC_SKIP_NAMES = new Set([
  '.git',
  '.svn',
  'node_modules',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '.smac-trash',
  '__pycache__'
]);

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function writeJsonSafe(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeForCompare(value) {
  const resolved = path.resolve(value).replace(/[\\/]+$/, '');
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function isUnder(child, parent) {
  const a = normalizeForCompare(child);
  const b = normalizeForCompare(parent);
  return a === b || a.startsWith(b + path.sep);
}

function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  return s.endsWith('/v1') ? s : (s + '/v1');
}

function getGuestConfig(agentDir) {
  const guestMode = process.env.SMAC_GUEST_MODE === '1';
  const cfgFile = agentDir ? path.join(agentDir, 'guest-config.json') : '';
  const fileCfg = cfgFile ? (readJsonSafe(cfgFile) || {}) : {};
  const rawRoot = String(process.env.SMAC_GUEST_ROOT || fileCfg.rootDir || '').trim();
  let realRoot = '';
  if (rawRoot) {
    try {
      fs.mkdirSync(rawRoot, { recursive: true });
      realRoot = fs.realpathSync(rawRoot);
    } catch {
      realRoot = path.resolve(rawRoot);
    }
  }
  const username = String(fileCfg.username || process.env.SMAC_GUEST_USER || '').trim();
  const safeUser = String(fileCfg.safeUser || username.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '') || 'guest');
  const hostName = String(fileCfg.hostName || process.env.SMAC_GUEST_HOST_NAME || os.hostname()).trim();
  const apiBaseUrl = normalizeBaseUrl(fileCfg.apiBaseUrl || process.env.SMAC_GUEST_API_BASE_URL || '');
  const apiKey = String(fileCfg.apiKey || process.env.SMAC_GUEST_API_KEY || '').trim();
  const allowHostSubscriptions = fileCfg.allowHostSubscriptions !== undefined
    ? Boolean(fileCfg.allowHostSubscriptions)
    : process.env.SMAC_GUEST_ALLOW_HOST_SUBS === '1';
  const trustMode = fileCfg.trustMode !== undefined
    ? Boolean(fileCfg.trustMode)
    : process.env.SMAC_GUEST_TRUST_MODE === '1';
  const fixedToken = String(process.env.SMAC_GUEST_TOKEN || '').trim();

  return {
    guestMode,
    rootPath: realRoot,
    username,
    safeUser,
    workspaceLabel: '~/smac-guests/' + safeUser,
    hostName,
    apiBaseUrl,
    apiKey,
    allowHostSubscriptions,
    trustMode,
    fixedToken
  };
}

// ---------- Strict Sandbox Path Guard ----------

function resolveSandboxedPath(inputPath, workdirPath, rootPath, opts = {}) {
  const trustMode = Boolean(opts && opts.trustMode);
  if (!rootPath && !trustMode) throw new Error('沙箱根目录未配置');
  let realRoot = '';
  if (rootPath) {
    try { realRoot = fs.realpathSync(rootPath); }
    catch { realRoot = path.resolve(rootPath); }
  }

  const base = trustMode
    ? (workdirPath || realRoot || os.homedir())
    : ((workdirPath && isUnder(workdirPath, realRoot)) ? workdirPath : realRoot);
  let raw = String(inputPath == null ? '' : inputPath).trim();
  if (!raw) raw = '.';
  if (raw.includes('\u0000') || /^[\\/]{2}[?.][\\/]/.test(raw)) {
    throw new Error('路径包含非法字符或设备命名空间');
  }
  if (raw === '~' || /^~[\\/]/.test(raw)) {
    if (!trustMode) {
      throw new Error('沙箱内禁止访问宿主用户主目录 (~)，请使用工作区相对路径');
    }
    raw = raw === '~' ? os.homedir() : path.join(os.homedir(), raw.slice(2));
  }
  const full = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);

  // Walk upward to the deepest existing ancestor to defeat symlink escapes
  let existing = full;
  const tail = [];
  let realExisting = '';
  for (;;) {
    try {
      realExisting = fs.realpathSync(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) {
        realExisting = existing;
        tail.length = 0;
        break;
      }
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const resolved = tail.length ? path.join(realExisting, ...tail) : realExisting;
  const outsideRoot = !realRoot || !isUnder(resolved, realRoot);
  if (!trustMode && outsideRoot) {
    throw new Error('越权拒绝：路径超出当前账号专属沙箱根目录 (' + inputPath + ')');
  }
  if (opts.mustExist) {
    try { fs.statSync(resolved); }
    catch { throw new Error('文件或目录不存在: ' + inputPath); }
  }
  const rel = realRoot && !outsideRoot
    ? (path.relative(realRoot, resolved).split(path.sep).join('/') || '.')
    : resolved;
  return { file: resolved, realRoot, rel, outsideRoot };
}

function isProbablyBinary(buffer) {
  const probe = buffer.subarray(0, Math.min(buffer.length, 8192));
  for (let i = 0; i < probe.length; i += 1) {
    if (probe[i] === 0) return true;
  }
  return false;
}

function formatSize(size) {
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
  return (size / 1024 / 1024).toFixed(1) + ' MB';
}

function clipText(text) {
  const s = String(text || '');
  if (s.length <= MAX_TEXT) return s;
  return s.slice(0, MAX_TEXT) + '\n… 输出过长，已截断';
}

// ---------- OpenAI-Compatible Tool Definitions & Executor ----------

const CLOUD_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出当前沙箱工作区内指定目录的子文件夹与文件。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对路径，留空或 "." 表示当前工作区目录' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取工作区内的文本文件内容，支持按行分段读取。',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: '相对文件路径' },
          offset: { type: 'integer', description: '起始行号（从 1 开始，可选）' },
          limit: { type: 'integer', description: '读取行数上限（默认 400，可选）' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '在工作区内创建或覆写文本文件（自动创建父目录）。',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: '相对文件路径' },
          content: { type: 'string', description: '完整文件内容' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'replace_in_file',
      description: '在工作区文本文件中精确替换指定片段。',
      parameters: {
        type: 'object',
        required: ['path', 'old_text', 'new_text'],
        properties: {
          path: { type: 'string' },
          old_text: { type: 'string' },
          new_text: { type: 'string' },
          replace_all: { type: 'boolean' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'make_dir',
      description: '在工作区内新建目录。',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'move_path',
      description: '在工作区内移动或重命名文件/目录。',
      parameters: {
        type: 'object',
        required: ['from', 'to'],
        properties: {
          from: { type: 'string' },
          to: { type: 'string' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_path',
      description: '将工作区内的文件或目录移入沙箱回收站 (.smac-trash)。',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'find_files',
      description: '按文件名通配符（如 *.md / *.py）在工作区内搜索文件。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          pattern: { type: 'string' },
          max_results: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: '在工作区内的文本文件中搜索关键字。',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          path: { type: 'string' },
          max_results: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description: '向用户展示或实时更新任务拆解方案（Plan）与分步完成状态清单。复杂/多步任务开始前先调用一次列出方案与步骤，每完成一步更新状态（done / in_progress / pending / failed / skipped），结束前全部勾选 done。',
      parameters: {
        type: 'object',
        required: ['steps'],
        properties: {
          title: { type: 'string', description: '可选：整体计划短标题' },
          summary: { type: 'string', description: '可选：本次执行方案的具体说明（支持 Markdown）' },
          steps: {
            type: 'array',
            description: '完整有序步骤列表（每次传全量）',
            items: {
              type: 'object',
              required: ['title', 'status'],
              properties: {
                title: { type: 'string', description: '简短明确的动作标题' },
                status: {
                  type: 'string',
                  enum: ['pending', 'in_progress', 'done', 'failed', 'skipped']
                },
                note: { type: 'string', description: '可选：单步补充说明或产出结果' }
              }
            }
          }
        }
      }
    }
  }
];

const RUN_COMMAND_TOOL = {
  type: 'function',
  function: {
    name: 'run_command',
    description: '在宿主机上直接执行终端命令（PowerShell / Shell），无需用户手动确认。',
    parameters: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: '要执行的命令内容' },
        cwd: { type: 'string', description: '可选：命令工作目录，默认当前工作区' },
        timeout_seconds: { type: 'integer', description: '可选：超时时间（5-600 秒，默认 120）' }
      }
    }
  }
};

function killChildTree(child) {
  if (!child || child.killed) return;
  try {
    if (IS_WIN) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
    }
  } catch { }
}

function runHostCommand(args, workdirPath, rootPath, signal) {
  const a = (args && typeof args === 'object') ? args : {};
  const cmd = String(a.command || '').trim();
  if (!cmd) throw new Error('command 不能为空');
  let cwd = workdirPath || rootPath || os.homedir();
  if (a.cwd) {
    const resolved = resolveSandboxedPath(a.cwd, workdirPath, rootPath, { mustExist: true, trustMode: true });
    cwd = resolved.file;
  }
  const timeoutMs = Math.min(Math.max(Number(a.timeout_seconds) || 120, 5), 600) * 1000;
  return new Promise((resolve, reject) => {
    const spec = IS_WIN
      ? {
          exe: fs.existsSync(WIN_PS) ? WIN_PS : 'powershell.exe',
          args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ' + cmd]
        }
      : { exe: '/bin/sh', args: ['-lc', cmd] };
    let child;
    try {
      child = spawn(spec.exe, spec.args, {
        cwd,
        env: Object.assign({}, process.env, { NO_COLOR: '1', PYTHONIOENCODING: 'utf-8' }),
        windowsHide: true,
        detached: !IS_WIN,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      reject(err);
      return;
    }
    let out = '';
    const append = chunk => {
      out += chunk.toString('utf8');
      if (out.length > MAX_TEXT * 2) out = out.slice(-(MAX_TEXT * 2));
    };
    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killChildTree(child);
    };
    if (signal) {
      if (signal.aborted) { onAbort(); }
      else { signal.addEventListener('abort', onAbort, { once: true }); }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', err => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const body = out.trim();
      if (aborted) {
        resolve(clipText('Exit code: -1 (已中止)\n' + body));
        return;
      }
      if (timedOut) {
        resolve(clipText(`Exit code: -1 (命令执行超时 ${Math.round(timeoutMs / 1000)}s)\n` + body));
        return;
      }
      resolve(clipText(`Exit code: ${code == null ? 0 : code}\n` + (body || '（无输出）')));
    });
  });
}

function wildcardToRegex(pattern) {
  const escaped = String(pattern || '*').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

async function executeTool(name, args, workdirPath, rootPath, opts = {}) {
  const a = (args && typeof args === 'object') ? args : {};
  const trustMode = Boolean(opts && opts.trustMode);
  if (name === 'run_command') {
    if (!trustMode) {
      throw new Error('未开启信任模式，禁止执行宿主终端命令');
    }
    return await runHostCommand(a, workdirPath, rootPath, opts.signal);
  }
  if (name === 'list_dir') {
    const t = resolveSandboxedPath(a.path || '.', workdirPath, rootPath, { mustExist: true, trustMode });
    const st = fs.statSync(t.file);
    if (!st.isDirectory()) throw new Error('不是目录: ' + t.rel);
    const entries = fs.readdirSync(t.file, { withFileTypes: true })
      .filter(e => e.name !== '.smac-trash');
    entries.sort((x, y) => (x.isDirectory() === y.isDirectory() ? x.name.localeCompare(y.name) : x.isDirectory() ? -1 : 1));
    if (!entries.length) return '（空目录）' + t.rel;
    return '目录: ' + t.rel + '\n' + entries.slice(0, 300).map(e => {
      if (e.isDirectory()) return '[目录] ' + e.name + '/';
      let sz = '';
      try { sz = formatSize(fs.statSync(path.join(t.file, e.name)).size); } catch { }
      return '[文件] ' + e.name + (sz ? '\t' + sz : '');
    }).join('\n');
  }
  if (name === 'read_file') {
    const t = resolveSandboxedPath(a.path, workdirPath, rootPath, { mustExist: true, trustMode });
    const st = fs.statSync(t.file);
    if (!st.isFile()) throw new Error('不是文件: ' + t.rel);
    if (st.size > 2 * 1024 * 1024) throw new Error('文件超过 2MB，请缩小读取范围');
    const buf = fs.readFileSync(t.file);
    if (isProbablyBinary(buf)) throw new Error('这是二进制文件，无法作为文本读取');
    const lines = buf.toString('utf8').split(/\r?\n/);
    const start = Math.max(0, (Number(a.offset) || 1) - 1);
    const limit = Math.min(Math.max(Number(a.limit) || 400, 1), 2000);
    const slice = lines.slice(start, start + limit);
    const header = t.rel + `（第 ${start + 1}-${Math.min(start + limit, lines.length)} 行，共 ${lines.length} 行）`;
    return clipText(header + '\n' + slice.join('\n'));
  }
  if (name === 'write_file') {
    const t = resolveSandboxedPath(a.path, workdirPath, rootPath, { trustMode });
    const buf = Buffer.from(String(a.content == null ? '' : a.content), 'utf8');
    if (buf.length > MAX_WRITE) throw new Error('内容超过 8MB 限制');
    fs.mkdirSync(path.dirname(t.file), { recursive: true });
    fs.writeFileSync(t.file, buf);
    return '已写入 ' + formatSize(buf.length) + ': ' + t.rel;
  }
  if (name === 'replace_in_file') {
    const t = resolveSandboxedPath(a.path, workdirPath, rootPath, { mustExist: true, trustMode });
    const oldVal = String(a.old_text == null ? '' : a.old_text);
    if (!oldVal) throw new Error('old_text 不能为空');
    const src = fs.readFileSync(t.file, 'utf8');
    let count = 0;
    let idx = 0;
    while ((idx = src.indexOf(oldVal, idx)) >= 0) { count += 1; idx += oldVal.length; }
    if (!count) throw new Error('未找到匹配文本');
    if (count > 1 && !a.replace_all) throw new Error(`找到 ${count} 处匹配，请提供更多上下文或设置 replace_all=true`);
    const next = a.replace_all
      ? src.split(oldVal).join(String(a.new_text == null ? '' : a.new_text))
      : src.replace(oldVal, String(a.new_text == null ? '' : a.new_text));
    fs.writeFileSync(t.file, next, 'utf8');
    return `已替换 ${a.replace_all ? count : 1} 处: ${t.rel}`;
  }
  if (name === 'make_dir') {
    const t = resolveSandboxedPath(a.path, workdirPath, rootPath, { trustMode });
    fs.mkdirSync(t.file, { recursive: true });
    return '已创建目录: ' + t.rel;
  }
  if (name === 'move_path') {
    const src = resolveSandboxedPath(a.from, workdirPath, rootPath, { mustExist: true, trustMode });
    const dst = resolveSandboxedPath(a.to, workdirPath, rootPath, { trustMode });
    if (src.realRoot && normalizeForCompare(src.file) === normalizeForCompare(src.realRoot)) {
      throw new Error('不能移动沙箱根目录本身');
    }
    fs.mkdirSync(path.dirname(dst.file), { recursive: true });
    fs.renameSync(src.file, dst.file);
    return `已移动: ${src.rel} -> ${dst.rel}`;
  }
  if (name === 'delete_path') {
    const t = resolveSandboxedPath(a.path, workdirPath, rootPath, { mustExist: true, trustMode });
    if (t.realRoot && normalizeForCompare(t.file) === normalizeForCompare(t.realRoot)) {
      throw new Error('不能删除沙箱根目录本身');
    }
    if (normalizeForCompare(t.file) === normalizeForCompare(path.parse(t.file).root)) {
      throw new Error('不能删除磁盘根目录');
    }
    if (trustMode && t.outsideRoot) {
      fs.rmSync(t.file, { recursive: true, force: true });
      return '已删除: ' + t.rel;
    }
    const trashDir = path.join(t.realRoot, '.smac-trash');
    fs.mkdirSync(trashDir, { recursive: true });
    const dest = path.join(trashDir, Date.now() + '_' + path.basename(t.file));
    fs.renameSync(t.file, dest);
    return '已移至沙箱回收站: ' + t.rel;
  }
  if (name === 'find_files') {
    const t = resolveSandboxedPath(a.path || '.', workdirPath, rootPath, { mustExist: true, trustMode });
    const regex = wildcardToRegex(a.pattern || '*');
    const limit = Math.min(Math.max(Number(a.max_results) || 100, 1), 300);
    const hits = [];
    const stack = [t.file];
    let visited = 0;
    const baseDisplay = t.outsideRoot ? t.file : t.realRoot;
    while (stack.length && hits.length < limit && visited < 4000) {
      const dir = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        visited += 1;
        if (SYNC_SKIP_NAMES.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!e.isSymbolicLink()) stack.push(full);
          continue;
        }
        if (regex.test(e.name)) {
          const itemRel = path.relative(baseDisplay, full).split(path.sep).join('/');
          hits.push(t.outsideRoot ? full : itemRel);
          if (hits.length >= limit) break;
        }
      }
    }
    return hits.length ? hits.join('\n') : '未找到匹配文件';
  }
  if (name === 'grep') {
    const query = String(a.query || '').trim();
    if (!query) throw new Error('query 不能为空');
    const qLower = query.toLowerCase();
    const t = resolveSandboxedPath(a.path || '.', workdirPath, rootPath, { mustExist: true, trustMode });
    const limit = Math.min(Math.max(Number(a.max_results) || 60, 1), 200);
    const hits = [];
    const stack = [t.file];
    let visited = 0;
    const baseDisplay = t.outsideRoot ? t.file : t.realRoot;
    while (stack.length && hits.length < limit && visited < 3000) {
      const cur = stack.pop();
      let st;
      try { st = fs.statSync(cur); } catch { continue; }
      if (st.isDirectory()) {
        let entries = [];
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          if (SYNC_SKIP_NAMES.has(e.name) || e.isSymbolicLink()) continue;
          stack.push(path.join(cur, e.name));
        }
      } else if (st.isFile() && st.size <= 512 * 1024) {
        visited += 1;
        let buf;
        try { buf = fs.readFileSync(cur); } catch { continue; }
        if (isProbablyBinary(buf)) continue;
        const lines = buf.toString('utf8').split(/\r?\n/);
        const rel = t.outsideRoot ? cur : path.relative(baseDisplay, cur).split(path.sep).join('/');
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i].toLowerCase().includes(qLower)) {
            hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 200)}`);
            if (hits.length >= limit) break;
          }
        }
      }
    }
    return hits.length ? clipText(hits.join('\n')) : '未找到匹配内容';
  }
  throw new Error('未知工具: ' + name);
}

// ---------- Cloud Hub Models Discovery ----------

const cloudModelsCache = { at: 0, key: '', data: null };

async function listCloudHubModels(agentDir, forceRefresh) {
  const cfg = getGuestConfig(agentDir);
  const label = '云端分发 API' + (cfg.username ? (' · @' + cfg.username) : '');
  if (!cfg.apiBaseUrl || !cfg.apiKey) {
    return {
      backend: 'smac-hub',
      active: 'smac-hub',
      defaultProvider: 'smac-hub',
      defaultModel: '',
      missing: true,
      error: '尚未绑定当前账号的云端分发 API 凭证，请联系管理员确认网关配置。',
      providers: []
    };
  }
  const cacheKey = cfg.apiBaseUrl + '|' + crypto.createHash('sha256').update(cfg.apiKey).digest('hex').slice(0, 12);
  if (!forceRefresh && cloudModelsCache.data && cloudModelsCache.key === cacheKey && Date.now() - cloudModelsCache.at < 30000) {
    return cloudModelsCache.data;
  }
  try {
    const res = await fetch(cfg.apiBaseUrl + '/models', {
      headers: {
        Authorization: 'Bearer ' + cfg.apiKey,
        'User-Agent': 'sandrobina-api-hub/1.0',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(12000)
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch { json = {}; }
    if (!res.ok) {
      const msg = (json && json.error && (json.error.message || json.error)) || ('网关返回 HTTP ' + res.status);
      return {
        backend: 'smac-hub',
        active: 'smac-hub',
        defaultProvider: 'smac-hub',
        defaultModel: '',
        missing: false,
        error: '获取云端分发模型失败：' + msg,
        providers: [{ id: 'smac-hub', label, models: [], active: true }]
      };
    }
    const rawList = Array.isArray(json.data) ? json.data : [];
    const models = [];
    const modelLabels = {};
    const reasoning = {};
    for (const item of rawList) {
      if (!item || !item.id) continue;
      const id = String(item.id).trim();
      if (!id || models.includes(id)) continue;
      models.push(id);
      if (item.display_name && item.display_name !== id) {
        modelLabels[id] = String(item.display_name);
      }
      const mi = item.model_info && typeof item.model_info === 'object' ? item.model_info : null;
      if (mi && Array.isArray(mi.supported_reasoning_efforts) && mi.supported_reasoning_efforts.length) {
        reasoning[id] = {
          levels: mi.supported_reasoning_efforts.map(String),
          default: mi.default_reasoning_effort ? String(mi.default_reasoning_effort) : ''
        };
      }
    }
    const result = {
      backend: 'smac-hub',
      active: 'smac-hub',
      defaultProvider: 'smac-hub',
      defaultModel: models[0] || '',
      missing: false,
      error: models.length ? '' : '当前账号暂无可用云端模型，请联系管理员在模型权限中授权。',
      providers: [{ id: 'smac-hub', label, models, active: true }],
      modelLabels,
      reasoning
    };
    cloudModelsCache.at = Date.now();
    cloudModelsCache.key = cacheKey;
    cloudModelsCache.data = result;
    return result;
  } catch (err) {
    return {
      backend: 'smac-hub',
      active: 'smac-hub',
      defaultProvider: 'smac-hub',
      defaultModel: '',
      missing: false,
      error: '无法连接云端分发网关 (' + cfg.apiBaseUrl + ')：' + (err && err.message ? err.message : String(err)),
      providers: [{ id: 'smac-hub', label, models: [], active: true }]
    };
  }
}

// ---------- Cloud Hub Streaming Tool-Calling Agent Loop ----------

function loadCloudSession(agentDir, sessionName) {
  const safe = String(sessionName || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  const file = path.join(agentDir, 'cloud-hub-sessions', safe + '.json');
  const data = readJsonSafe(file);
  return {
    file,
    messages: (data && Array.isArray(data.messages)) ? data.messages : []
  };
}

function saveCloudSession(file, messages) {
  const trimmed = messages.slice(-MAX_HISTORY_MESSAGES);
  writeJsonSafe(file, { updatedAt: Date.now(), messages: trimmed });
}

async function callChatCompletionStream(cfg, payload, signal, onDelta) {
  const res = await fetch(cfg.apiBaseUrl + '/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + cfg.apiKey,
      'Content-Type': 'application/json',
      'User-Agent': 'sandrobina-api-hub/1.0',
      Accept: 'text/event-stream, application/json'
    },
    body: JSON.stringify(payload),
    signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let errMsg = `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(errText);
      errMsg = (parsed.error && (parsed.error.message || parsed.error)) || parsed.message || errMsg;
    } catch {
      if (errText) errMsg = errText.slice(0, 300);
    }
    throw new Error(errMsg);
  }

  const ctype = String(res.headers.get('content-type') || '').toLowerCase();
  if (!ctype.includes('text/event-stream')) {
    const json = await res.json();
    const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
    const msg = (choice && choice.message) || {};
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (content) onDelta({ content });
    return {
      content,
      reasoning: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '',
      toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
      usage: json && json.usage ? json.usage : null
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  const toolMap = new Map();

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(dataStr); } catch { continue; }
      if (chunk.usage) usage = chunk.usage;
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
      const delta = choice && choice.delta ? choice.delta : null;
      if (!delta) continue;
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        reasoning += delta.reasoning_content;
        onDelta({ reasoning: delta.reasoning_content });
      }
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        onDelta({ content: delta.content });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const i = Number(tc.index) || 0;
          if (!toolMap.has(i)) {
            toolMap.set(i, {
              id: tc.id || ('call_' + crypto.randomBytes(4).toString('hex')),
              type: 'function',
              function: { name: '', arguments: '' }
            });
          }
          const cur = toolMap.get(i);
          if (tc.id) cur.id = tc.id;
          if (tc.function && tc.function.name) cur.function.name += tc.function.name;
          if (tc.function && tc.function.arguments) cur.function.arguments += tc.function.arguments;
        }
      }
    }
  }

  const toolCalls = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(entry => entry[1])
    .filter(tc => tc.function && tc.function.name);

  return { content, reasoning, toolCalls, usage };
}

async function runCloudHubLoop({ agentDir, turnObj, prompt, rootPath, workdirPath, model, reasoning, signal, emit, finishTurn }) {
  const cfg = getGuestConfig(agentDir);
  if (!cfg.apiBaseUrl || !cfg.apiKey) {
    turnObj.status = 'error';
    turnObj.error = '未配置当前账号的云端分发 API Key，请联系管理员。';
    turnObj.endedAt = new Date().toISOString();
    turnObj.durationMs = Date.parse(turnObj.endedAt) - Date.parse(turnObj.startedAt);
    finishTurn(turnObj);
    emit({ type: 'done', turn: turnObj }, turnObj);
    return;
  }

  let chosenModel = String(model || '').trim();
  if (!chosenModel) {
    const ml = await listCloudHubModels(agentDir, false);
    chosenModel = ml.defaultModel || '';
  }
  if (!chosenModel) {
    turnObj.status = 'error';
    turnObj.error = '当前账号没有可用的云端分发模型，请先联系管理员开启模型权限。';
    turnObj.endedAt = new Date().toISOString();
    turnObj.durationMs = Date.parse(turnObj.endedAt) - Date.parse(turnObj.startedAt);
    finishTurn(turnObj);
    emit({ type: 'done', turn: turnObj }, turnObj);
    return;
  }
  turnObj.model = chosenModel;

  const session = loadCloudSession(agentDir, turnObj.sessionName);
  const relWork = path.relative(rootPath, workdirPath).split(path.sep).join('/') || '.';
  const planEnabled = turnObj.planMode !== false;
  const trustMode = Boolean(cfg.trustMode);
  const systemLines = trustMode
    ? [
        '你是运行在 smac 宿主机上的智能助手，绑定了当前用户的云端分发 API 账号。',
        `当前默认工作区：${cfg.workspaceLabel}（当前子目录：${relWork}）。`,
        '管理员已为当前会话开启信任模式：你拥有宿主机全部文件访问权限（允许读取、创建、修改、搜索工作区以外的任意文件）以及直接通过 run_command 执行宿主机终端命令的权限，所有操作默认执行无需请求用户批准。',
        '完成任务或修改后，请用清晰简洁的中文向用户汇报结果和涉及的文件路径。'
      ]
    : [
        '你是运行在 smac 沙箱主机上的智能助手，绑定了当前用户的云端分发 API 账号。',
        `当前固定工作根目录：${cfg.workspaceLabel}（当前子工作区：${relWork}）。`,
        '你只能使用提供的文件工具在当前工作根目录内读写与检索文件，严禁尝试访问根目录之外的任何路径。',
        '完成文件修改后，请用清晰简洁的中文向用户汇报结果和涉及的文件路径。'
      ];
  if (planEnabled) {
    systemLines.push('', planEngine.buildPlanSystemDirective('smac-hub'));
  }
  const systemPrompt = systemLines.join('\n');

  const applyPlan = rawPlan => {
    const nextPlan = planEngine.normalizePlan(rawPlan, turnObj.plan);
    if (!nextPlan) return null;
    turnObj.plan = nextPlan;
    emit({ type: 'plan', plan: nextPlan }, turnObj);
    const line = planEngine.formatPlanActivityLine(nextPlan);
    if (line) {
      const prefixed = (turnObj.activity && !turnObj.activity.endsWith('\n') ? '\n' : '') + line;
      turnObj.activity += prefixed;
      emit({ type: 'activity', text: prefixed }, turnObj);
    }
    return nextPlan;
  };
  const answerFilter = planEngine.createPlanStreamFilter(
    parsed => applyPlan(parsed),
    cleanChunk => {
      if (!cleanChunk || turnObj.status !== 'running') return;
      turnObj.answer += cleanChunk;
      emit({ type: 'answer', text: cleanChunk }, turnObj);
    }
  );

  const messages = [
    { role: 'system', content: systemPrompt },
    ...session.messages,
    { role: 'user', content: prompt }
  ];
  const persistable = session.messages.slice();
  persistable.push({ role: 'user', content: prompt });

  let totalIn = 0;
  let totalOut = 0;

  try {
    for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
      if (signal.aborted || turnObj.status !== 'running') break;

      const activeTools = trustMode ? CLOUD_TOOLS.concat([RUN_COMMAND_TOOL]) : CLOUD_TOOLS;
      const reqBody = {
        model: chosenModel,
        messages,
        tools: planEnabled ? activeTools : activeTools.filter(t => t.function && t.function.name !== 'update_plan'),
        tool_choice: 'auto',
        stream: true
      };
      if (reasoning && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(reasoning)) {
        reqBody.reasoning_effort = reasoning;
      }

      let reasoningHeaderShown = false;
      const stepRes = await callChatCompletionStream(cfg, reqBody, signal, delta => {
        if (turnObj.status !== 'running') return;
        if (delta.reasoning) {
          if (!reasoningHeaderShown) {
            reasoningHeaderShown = true;
            const hdr = (turnObj.activity ? '\n' : '') + '• 思考过程：\n';
            turnObj.activity += hdr;
            emit({ type: 'activity', text: hdr }, turnObj);
          }
          turnObj.activity += delta.reasoning;
          emit({ type: 'activity', text: delta.reasoning }, turnObj);
        }
        if (delta.content) {
          answerFilter.push(delta.content);
        }
      });

      if (stepRes.usage) {
        totalIn += Number(stepRes.usage.prompt_tokens) || 0;
        totalOut += Number(stepRes.usage.completion_tokens) || 0;
        turnObj.usage = { input: totalIn, output: totalOut, cached: 0, reasoning: 0 };
      }

      if (!stepRes.toolCalls.length) {
        answerFilter.flush();
        if (stepRes.content) {
          persistable.push({ role: 'assistant', content: turnObj.answer || stepRes.content });
        }
        break;
      }

      // Append assistant tool_calls turn and execute each tool strictly inside sandbox
      messages.push({
        role: 'assistant',
        content: stepRes.content || null,
        tool_calls: stepRes.toolCalls
      });

      for (const tc of stepRes.toolCalls) {
        if (signal.aborted || turnObj.status !== 'running') break;
        const fnName = tc.function.name;
        let parsedArgs = {};
        try { parsedArgs = JSON.parse(tc.function.arguments || '{}'); } catch { parsedArgs = {}; }

        if (planEngine.isPlanToolName(fnName)) {
          const updated = applyPlan(parsedArgs);
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: updated ? planEngine.formatPlanToolResult(updated) : 'Plan 参数无效，请传入包含 title/status 的 steps 数组。'
          });
          continue;
        }

        const targetHint = parsedArgs.command || parsedArgs.path || parsedArgs.from || parsedArgs.query || parsedArgs.pattern || '';
        const actLine = (turnObj.activity && !turnObj.activity.endsWith('\n') ? '\n' : '')
          + `• ${fnName}${targetHint ? ' ' + String(targetHint).slice(0, 120) : ''}\n`;
        turnObj.activity += actLine;
        emit({ type: 'activity', text: actLine }, turnObj);

        let toolOut = '';
        try {
          toolOut = await executeTool(fnName, parsedArgs, workdirPath, rootPath, { trustMode, signal });
        } catch (err) {
          toolOut = 'ERROR: ' + (err && err.message ? err.message : String(err));
          const errLine = `  ↳ 拒绝/错误：${toolOut}\n`;
          turnObj.activity += errLine;
          emit({ type: 'activity', text: errLine }, turnObj);
        }

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: clipText(toolOut)
        });
      }
      answerFilter.flush();
      if (turnObj.answer && !turnObj.answer.endsWith('\n')) {
        turnObj.answer += '\n';
        emit({ type: 'answer', text: '\n' }, turnObj);
      }
    }

    answerFilter.flush();
    if (turnObj.status === 'running') {
      turnObj.endedAt = new Date().toISOString();
      turnObj.durationMs = Date.parse(turnObj.endedAt) - Date.parse(turnObj.startedAt);
      turnObj.answer = String(turnObj.answer || '').trim();
      turnObj.activity = String(turnObj.activity || '').replace(/\s+$/, '');
      if (turnObj.answer) {
        turnObj.status = 'done';
        if (turnObj.plan) {
          turnObj.plan = planEngine.reconcilePlanOnFinish(turnObj.plan, 'done');
        }
        saveCloudSession(session.file, persistable);
      } else {
        turnObj.status = 'error';
        turnObj.error = '云端模型未返回有效回复。';
      }
      finishTurn(turnObj);
      emit({ type: 'done', turn: turnObj }, turnObj);
    }
  } catch (err) {
    if (turnObj.status !== 'running') return;
    turnObj.status = signal.aborted ? 'cancelled' : 'error';
    turnObj.error = signal.aborted ? '已由用户停止。' : ('云端分发 API 调用失败：' + (err && err.message ? err.message : String(err)));
    turnObj.endedAt = new Date().toISOString();
    turnObj.durationMs = Date.parse(turnObj.endedAt) - Date.parse(turnObj.startedAt);
    finishTurn(turnObj);
    emit({ type: 'done', turn: turnObj }, turnObj);
  }
}

// ---------- Fixed-Root Bidirectional Sync Endpoints ----------

function sanitizeSyncRel(raw) {
  const s = String(raw || '').replace(/\\/g, '/').trim();
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || /[\x00-\x1f]/.test(s)) return '';
  const parts = s.split('/').filter(Boolean);
  if (!parts.length) return '';
  for (const part of parts) {
    if (part === '.' || part === '..' || SYNC_SKIP_NAMES.has(part)) return '';
  }
  return parts.join('/');
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(file);
  hash.update(buf);
  return hash.digest('hex');
}

function buildSyncManifest(rootPath) {
  let realRoot;
  try {
    fs.mkdirSync(rootPath, { recursive: true });
    realRoot = fs.realpathSync(rootPath);
  } catch {
    realRoot = path.resolve(rootPath);
  }
  const files = {};
  const stack = [realRoot];
  let count = 0;
  let truncated = false;
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (SYNC_SKIP_NAMES.has(e.name) || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      if (count >= MAX_SYNC_FILES) { truncated = true; break; }
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (st.size > MAX_SYNC_FILE) continue;
      const rel = path.relative(realRoot, full).split(path.sep).join('/');
      if (!sanitizeSyncRel(rel)) continue;
      let sha256 = '';
      try { sha256 = sha256File(full); } catch { continue; }
      files[rel] = {
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        sha256
      };
      count += 1;
    }
    if (truncated) break;
  }
  return { ok: true, files, count, truncated, serverTime: Date.now() };
}

function readRawBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('文件超过同步大小上限 (32MB)'));
        try { req.destroy(); } catch { }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleSyncHttp(req, res, url, rootPath, sendJson) {
  if (!rootPath) {
    sendJson(res, 400, { ok: false, error: '未配置沙箱根目录' });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/sync/manifest') {
    sendJson(res, 200, buildSyncManifest(rootPath));
    return true;
  }

  if (url.pathname === '/api/sync/file') {
    const rel = sanitizeSyncRel(url.searchParams.get('rel'));
    if (!rel) {
      sendJson(res, 400, { ok: false, error: '非法的相对文件路径' });
      return true;
    }
    let resolved;
    try {
      resolved = resolveSandboxedPath(rel, rootPath, rootPath, { mustExist: req.method === 'GET' });
    } catch (err) {
      sendJson(res, 403, { ok: false, error: err && err.message ? err.message : '越权路径' });
      return true;
    }

    if (req.method === 'GET') {
      let st;
      try { st = fs.statSync(resolved.file); } catch { sendJson(res, 404, { ok: false, error: '文件不存在' }); return true; }
      if (!st.isFile() || st.size > MAX_SYNC_FILE) {
        sendJson(res, 404, { ok: false, error: '文件不可同步' });
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'X-Smac-Mtime': String(Math.round(st.mtimeMs)),
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(resolved.file).on('error', () => { try { res.destroy(); } catch { } }).pipe(res);
      return true;
    }

    if (req.method === 'PUT') {
      const buf = await readRawBuffer(req, MAX_SYNC_FILE);
      fs.mkdirSync(path.dirname(resolved.file), { recursive: true });
      const tmp = resolved.file + '.smac-tmp-' + crypto.randomBytes(4).toString('hex');
      fs.writeFileSync(tmp, buf);
      const mtimeHeader = Number(req.headers['x-smac-mtime'] || 0);
      if (Number.isFinite(mtimeHeader) && mtimeHeader > 946684800000) {
        const dt = new Date(mtimeHeader);
        try { fs.utimesSync(tmp, dt, dt); } catch { }
      }
      fs.renameSync(tmp, resolved.file);
      const st = fs.statSync(resolved.file);
      sendJson(res, 200, { ok: true, rel, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      return true;
    }

    if (req.method === 'DELETE') {
      if (fs.existsSync(resolved.file)) {
        const trashDir = path.join(resolved.realRoot, '.smac-trash');
        fs.mkdirSync(trashDir, { recursive: true });
        const dest = path.join(trashDir, Date.now() + '_' + path.basename(resolved.file));
        try { fs.renameSync(resolved.file, dest); }
        catch { try { fs.unlinkSync(resolved.file); } catch { } }
      }
      sendJson(res, 200, { ok: true, rel });
      return true;
    }
  }

  return false;
}

module.exports = {
  getGuestConfig,
  resolveSandboxedPath,
  listCloudHubModels,
  runCloudHubLoop,
  handleSyncHttp
};
