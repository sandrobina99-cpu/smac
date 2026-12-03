'use strict';

// Unified Antigravity-style Plan & Step-by-Step engine shared across all smac Agent
// backends (smac-hub, Claude Code, Codex, Antigravity CLI, WorkBuddy, Qoder, Hermes,
// DeepSeek Harness, OpenCode).

const VALID_STATUSES = new Set(['pending', 'in_progress', 'done', 'failed', 'skipped']);

function normalizeStepStatus(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (VALID_STATUSES.has(s)) return s;
  if (['completed', 'complete', 'finished', 'finish', 'ok', 'success', 'succeeded', 'passed', 'checked'].includes(s)) return 'done';
  if (['running', 'active', 'doing', 'working', 'current', 'executing', 'started', 'ongoing'].includes(s)) return 'in_progress';
  if (['error', 'errored', 'fail', 'blocked', 'aborted'].includes(s)) return 'failed';
  if (['skip', 'omitted', 'canceled', 'cancelled', 'ignored', 'na', 'n_a'].includes(s)) return 'skipped';
  return 'pending';
}

function cleanText(raw, maxLen) {
  const s = String(raw == null ? '' : raw).replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  return maxLen && s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normalizeStep(item) {
  if (typeof item === 'string') {
    const title = cleanText(item, 140);
    if (!title) return null;
    return { title, status: 'pending', note: '' };
  }
  if (!item || typeof item !== 'object') return null;
  const title = cleanText(item.title || item.step || item.task || item.content || item.text || item.name || '', 140);
  if (!title) return null;
  let status = normalizeStepStatus(item.status || item.state || '');
  if (!item.status && !item.state && typeof item.done === 'boolean') {
    status = item.done ? 'done' : 'pending';
  }
  const note = cleanText(item.note || item.detail || item.details || item.description || item.result || '', 240);
  return { title, status, note };
}

function normalizePlan(input, prevPlan) {
  let obj = input;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;

  const rawSteps = Array.isArray(obj)
    ? obj
    : (Array.isArray(obj.steps) ? obj.steps
      : (Array.isArray(obj.todos) ? obj.todos
        : (Array.isArray(obj.tasks) ? obj.tasks
          : (Array.isArray(obj.items) ? obj.items
            : (Array.isArray(obj.plan) ? obj.plan : null)))));

  const steps = Array.isArray(rawSteps)
    ? rawSteps.map(normalizeStep).filter(Boolean).slice(0, 16)
    : (prevPlan && Array.isArray(prevPlan.steps) ? prevPlan.steps.map(s => Object.assign({}, s)) : []);

  const title = cleanText(
    !Array.isArray(obj) ? (obj.title || obj.goal || obj.heading || '') : '',
    100
  ) || (prevPlan && prevPlan.title ? String(prevPlan.title) : '');

  const summary = cleanText(
    !Array.isArray(obj)
      ? (obj.summary || obj.planSummary || obj.overview || obj.details || obj.description || (typeof obj.plan === 'string' ? obj.plan : ''))
      : '',
    2000
  ) || (prevPlan && prevPlan.summary ? String(prevPlan.summary) : '');

  if (!steps.length && !summary) return null;

  return {
    title,
    summary,
    steps,
    updatedAt: Date.now()
  };
}

function planStats(plan) {
  const steps = (plan && Array.isArray(plan.steps)) ? plan.steps : [];
  let done = 0;
  let inProgress = 0;
  let failed = 0;
  let skipped = 0;
  for (const s of steps) {
    if (s.status === 'done') done += 1;
    else if (s.status === 'in_progress') inProgress += 1;
    else if (s.status === 'failed') failed += 1;
    else if (s.status === 'skipped') skipped += 1;
  }
  return { total: steps.length, done, inProgress, failed, skipped };
}

function formatPlanToolResult(plan) {
  if (!plan) return 'Plan 未包含有效步骤或方案内容。';
  const st = planStats(plan);
  const active = (plan.steps || []).find(s => s.status === 'in_progress');
  const parts = [`已同步执行计划（${st.done}/${st.total} 已完成`];
  if (st.failed) parts.push(`${st.failed} 失败`);
  parts[0] += '）';
  if (active) parts.push('当前进行中：' + active.title);
  return parts.join(' · ');
}

function formatPlanActivityLine(plan) {
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return '';
  const st = planStats(plan);
  const active = plan.steps.find(s => s.status === 'in_progress');
  if (active) {
    return `· 计划进度 ${st.done}/${st.total}：${active.title}\n`;
  }
  if (st.done === st.total && st.total > 0) {
    return `· 计划已完成 (${st.done}/${st.total})\n`;
  }
  return `· 计划已更新 (${st.done}/${st.total})\n`;
}

function reconcilePlanOnFinish(plan, turnStatus) {
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return plan || null;
  const steps = plan.steps.map(s => Object.assign({}, s));
  if (turnStatus === 'done') {
    const inProgIndices = [];
    let hasPendingAfter = false;
    steps.forEach((s, idx) => {
      if (s.status === 'in_progress') inProgIndices.push(idx);
    });
    if (inProgIndices.length === 1) {
      const idx = inProgIndices[0];
      hasPendingAfter = steps.slice(idx + 1).some(s => s.status === 'pending');
      if (!hasPendingAfter) {
        steps[idx].status = 'done';
      }
    }
  }
  return Object.assign({}, plan, { steps, updatedAt: Date.now() });
}

const MCP_BACKENDS = new Set(['smac-hub', 'codex', 'claude', 'agy', 'workbuddy', 'qoder']);

function usesMcpPlanTool(backend) {
  return MCP_BACKENDS.has(String(backend || '').toLowerCase());
}

function buildPlanSystemDirective(backend) {
  if (usesMcpPlanTool(backend)) {
    const toolName = backend === 'smac-hub' ? 'update_plan' : 'update_plan（smac MCP 工具）';
    return [
      '[自动任务规划模式 · Auto Plan]',
      '1. 如果用户的问题非常简单（单步问答、闲聊或 1-2 个快速查询即可完成），直接回答，不要强行拆解无意义的步骤。',
      `2. 如果任务涉及多步调研、方案设计、多文件修改、排错分析或较复杂创作，请按以下节奏执行：`,
      `   - 动工前先思考并调用 ${toolName}，给出简明清晰的方案说明（summary）和 3–8 个有序步骤（steps），将第 1 步标记为 "in_progress"，其余为 "pending"；`,
      `   - 严格 Step by Step 推进：每完成一步立刻再次调用 ${toolName}（始终传完整 steps 列表），把已完成步骤更新为 "done"、下一步更新为 "in_progress"；`,
      `   - 全部完成后调用一次 ${toolName} 将所有完成步骤标记为 "done"，再输出清晰的最终总结。`
    ].join('\n');
  }
  return [
    '[自动任务规划模式 · Auto Plan]',
    '1. 如果用户的问题非常简单（单步问答或 1-2 步即可直接回答），直接作答，不要强行拆解。',
    '2. 如果任务较复杂（需要多步分析、设计、文件读写或排错），请在开始和每完成一步时输出一个独立代码块更新实时进度卡片（前端会自动渲染成清单卡片并隐藏原始 JSON）：',
    '```smac-plan',
    '{"title":"任务标题","summary":"简明执行方案与关键检查点","steps":[{"title":"步骤一","status":"in_progress"},{"title":"步骤二","status":"pending"}]}',
    '```',
    '状态可选：pending / in_progress / done / failed / skipped。每完成一步重新输出完整 steps 更新状态，最后把完成步骤都标为 done 再写总结。'
  ].join('\n');
}

function wrapPromptWithPlanDirective(prompt, backend, planMode) {
  if (planMode === false) return prompt;
  if (backend === 'smac-hub') return prompt; // smac-hub injects cleanly into systemPrompt
  const directive = buildPlanSystemDirective(backend);
  return directive + '\n\n[用户请求]\n' + prompt;
}

function couldStartPlanFence(partial) {
  const s = String(partial || '').trimStart();
  if (!s) return true;
  if (s[0] !== '`') return false;
  const m = /^(`{1,4})(.*)$/.exec(s);
  if (!m) return false;
  const rest = m[2].trimEnd().toLowerCase();
  if (!rest) return true;
  return m[1].length >= 3 && 'smac-plan'.startsWith(rest);
}

// Streaming answer filter: extracts ```smac-plan\n{...}\n``` blocks in real time,
// invokes onPlan(parsedObj), and forwards all non-plan text to onText(chunk) without
// leaking the raw JSON fence into the user-visible answer.
function createPlanStreamFilter(onPlan, onText) {
  let lineBuf = '';
  let inFence = false;
  let fenceBody = '';
  let fenceRaw = '';
  let pendingNewlineTrim = false;

  function emitClean(text) {
    if (!text) return;
    let out = text;
    if (pendingNewlineTrim) {
      out = out.replace(/^\r?\n/, '');
      if (out) pendingNewlineTrim = false;
    }
    if (out) onText(out);
  }

  function processLine(line, hasNewline) {
    const rawLine = line + (hasNewline ? '\n' : '');
    const trimmed = line.trim();
    if (!inFence) {
      if (/^`{3,4}smac-plan\s*$/i.test(trimmed)) {
        inFence = true;
        fenceBody = '';
        fenceRaw = rawLine;
        return;
      }
      emitClean(rawLine);
      return;
    }

    fenceRaw += rawLine;
    if (/^`{3,4}\s*$/.test(trimmed)) {
      inFence = false;
      const body = fenceBody.trim();
      let parsed = null;
      if (body) {
        try { parsed = JSON.parse(body); } catch { parsed = null; }
      }
      if (parsed && typeof parsed === 'object') {
        try { onPlan(parsed); } catch { }
        pendingNewlineTrim = true;
      } else {
        // Not valid JSON -> pass through unchanged so we never swallow real content
        emitClean(fenceRaw);
      }
      fenceBody = '';
      fenceRaw = '';
      return;
    }
    fenceBody += rawLine;
  }

  return {
    push(chunk) {
      const text = String(chunk || '');
      if (!text) return;
      lineBuf += text;
      let idx;
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 1);
        processLine(line, true);
      }
      // Stream normal non-fence partial lines immediately unless they could be opening a fence
      if (!inFence && lineBuf && !couldStartPlanFence(lineBuf)) {
        emitClean(lineBuf);
        lineBuf = '';
      }
    },
    flush() {
      if (lineBuf) {
        const rest = lineBuf;
        lineBuf = '';
        processLine(rest, false);
      }
      if (inFence) {
        inFence = false;
        const body = fenceBody.trim();
        let parsed = null;
        if (body) {
          try { parsed = JSON.parse(body); } catch { parsed = null; }
        }
        if (parsed && typeof parsed === 'object') {
          try { onPlan(parsed); } catch { }
        } else if (fenceRaw) {
          emitClean(fenceRaw);
        }
        fenceBody = '';
        fenceRaw = '';
      }
    }
  };
}

function isPlanToolName(rawName) {
  const clean = String(rawName || '').trim().toLowerCase()
    .replace(/^mcp__[^_]+__/, '')
    .replace(/^smac[.:/]/, '');
  return clean === 'update_plan' || clean === 'update_steps' || clean === 'todowrite' || clean === 'todo_write';
}

module.exports = {
  normalizeStepStatus,
  normalizePlan,
  planStats,
  formatPlanToolResult,
  formatPlanActivityLine,
  reconcilePlanOnFinish,
  usesMcpPlanTool,
  buildPlanSystemDirective,
  wrapPromptWithPlanDirective,
  createPlanStreamFilter,
  isPlanToolName
};
