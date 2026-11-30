const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
const storedToken = sessionStorage.getItem('fusionToken') || '';
const TOKEN = hashParams.get('token') || storedToken;
if (TOKEN) sessionStorage.setItem('fusionToken', TOKEN);
if (hashParams.get('token')) {
  history.replaceState(null, '', location.pathname + location.search);
}

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));

let app = { omp: null, models: [], connectors: null };
let catalog = { fusion: null, connectors: null };
let memoryState = { thresholdBytes: 0, resetBytes: 0, samples: [] };
let currentAgent = '';
let draft = null;
let baseline = '';
let draftTouched = false;
let ompPrefetch = null;
let activeSnip = 'mcpServers';
let lastSavedAt = '';
let reviewCwd = localStorage.getItem('fusionReviewCwd') || '';
const pickers = new Map();
const roleNodes = new Map();

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const open = document.querySelector('.mp.open');
  if (!open) return;
  event.preventDefault();
  open.classList.remove('open');
  open.querySelector('.mp-trigger')?.focus({ preventScroll: true });
});

let oc = { status: null, draft: null, baseline: '', session: null, models: [] };
let ocCwd = localStorage.getItem('fusionOcCwd') || '';
let ocBusy = false;
const ocPickers = new Map();
const ocRoleNodes = new Map();

function showToast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = isError ? 'toast err' : 'toast';
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.className = 'toast hidden';
  }, 3600);
}

async function api(path, body = null) {
  const options = {
    method: body === null ? 'GET' : 'POST',
    headers: {
      'X-Orzic-Token': TOKEN,
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  };
  const response = await fetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function modelBySelector(selector) {
  if (!selector) return null;
  return app.models.find((model) => model.selector === selector) || null;
}

function updateModelsCount() {
  $('models-count').textContent = `模型目录 · ${app.models.length}`;
}

function formatTokens(value) {
  if (!value) return '';
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

function formatCost(value) {
  const number = Number(value || 0);
  if (!number) return '0';
  return number < 1 ? number.toFixed(3) : number.toFixed(2);
}

function costLabel(model) {
  if (!model || (!model.costInput && !model.costOutput)) return '成本未知';
  return `输入 $${formatCost(model.costInput)} / 输出 $${formatCost(model.costOutput)} / 1M`;
}

// ── Navigation ─────────────────────────────────────────────────────────────

const DETAIL_PANELS = { omp: 'tab-omp', opencode: 'tab-opencode', codex: 'tab-codex' };
const DETAIL_SLOTS = { omp: 'omp-mcp', opencode: 'oc-mcp', codex: 'cx-mcp' };
const MEMORY_SLOTS = { omp: 'omp-memory', opencode: 'oc-memory', codex: 'cx-memory' };

function setNav(tabName) {
  document.querySelectorAll('#tabs .tab').forEach((el) => {
    const active = el.dataset.tab === tabName;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
}

function showPanel(id) {
  document.querySelectorAll('.panel').forEach((el) => {
    el.classList.toggle('active', el.id === id);
  });
  document.querySelector('.app-scroll').scrollTop = 0;
}

function showAgentsList(focusId = currentAgent) {
  currentAgent = '';
  setNav('agents');
  showPanel('tab-agents');
  const row = focusId ? document.querySelector(`[data-agent-view="${focusId}"]`) : null;
  if (row) row.focus();
  else $('agents-title').focus({ preventScroll: true });
}

function openAgent(id) {
  const target = catalog.connectors?.targets?.find((item) => item.id === id);
  if (!target) return;
  currentAgent = id;
  setNav('agents');
  const panelId = DETAIL_PANELS[id] || 'tab-agent';
  showPanel(panelId);
  if (panelId === 'tab-agent') {
    $('agent-title').textContent = target.label;
    const caps = target.capabilities || [];
    $('agent-subtitle').textContent = caps.length
      ? `${target.kind} · ${caps.join(' / ')}`
      : `${target.kind} · 仅支持 MCP 注册；Fusion 不管理它的角色模型或受控会话。`;
    const rolesSlot = $('agent-roles');
    if (rolesSlot) rolesSlot.innerHTML = '';
    if (id === 'zed') loadZed(false);
    renderMcp('agent-mcp', id);
    renderMemory('agent-memory', id);
    loadMemory();
    $('agent-title').focus({ preventScroll: true });
    return;
  }
  renderMcp(DETAIL_SLOTS[id], id);
  renderMemory(MEMORY_SLOTS[id], id);
  loadMemory();
  $(`${id === 'omp' ? 'omp' : id === 'opencode' ? 'oc' : 'cx'}-title`).focus({ preventScroll: true });
  if (id === 'omp' && !app.omp) loadState();
  if (id === 'opencode' && !oc.status) loadOpenCode(false);
  if (id === 'codex' && !cx.status) loadCodex(false);
}

$('tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (!tab) return;
  currentAgent = '';
  setNav(tab.dataset.tab);
  showPanel(`tab-${tab.dataset.tab}`);
});

document.querySelectorAll('.detail-nav').forEach((nav) => {
  nav.addEventListener('click', (event) => {
    const selected = event.target.closest('button[aria-controls]');
    if (!selected) return;
    for (const button of nav.querySelectorAll('button[aria-controls]')) {
      const active = button === selected;
      button.setAttribute('aria-pressed', String(active));
      $(button.getAttribute('aria-controls')).hidden = !active;
    }
  });
});

document.addEventListener('click', (event) => {
  const windowButton = event.target.closest('[data-window]');
  if (windowButton) {
    api('/api/window', { action: windowButton.dataset.window }).catch(() => {});
    return;
  }
  const handoff = event.target.closest('[data-handoff]');
  if (handoff) {
    copyHandoff(handoff.dataset.handoff);
    return;
  }
  const view = event.target.closest('[data-agent-view]');
  if (view) {
    openAgent(view.dataset.agentView);
    return;
  }
  if (event.target.closest('[data-back]')) {
    showAgentsList();
    return;
  }
  const toggle = event.target.closest('[data-toggle]');
  if (toggle) {
    toggleTarget(toggle.dataset.toggle, toggle.dataset.enable === '1');
    return;
  }
  if (event.target.closest('[data-zed-refresh]')) {
    loadZed(true);
    return;
  }
  const zedSave = event.target.closest('[data-zed-save]');
  if (zedSave) {
    saveZedRole(zedSave);
    return;
  }
  const remove = event.target.closest('[data-remove]');
  if (remove) removeCustom(remove.dataset.remove);
});

// ── Native window chrome ───────────────────────────────────────────────────

if (new URLSearchParams(location.search).get('frame') === 'native') {
  document.querySelector('.win-controls').classList.remove('hidden');
  const topbar = document.querySelector('.topbar');
  const interactive = (target) =>
    target.closest('button, a, input, textarea, select, .pill');
  topbar.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || interactive(event.target)) return;
    api('/api/window', { action: 'drag' }).catch(() => {});
  });
  topbar.addEventListener('dblclick', (event) => {
    if (interactive(event.target)) return;
    api('/api/window', { action: 'maximize' }).catch(() => {});
  });
}

// ── Model picker ────────────────────────────────────────────────────────────

const appScroll = document.querySelector('.app-scroll');
const pickerGap = 6;

function positionModelPicker(host) {
  const panel = host.querySelector('.mp-pop');
  const list = panel.querySelector('.mp-list');
  const bounds = appScroll.getBoundingClientRect();
  const anchor = host.getBoundingClientRect();
  if (anchor.bottom <= bounds.top || anchor.top >= bounds.bottom) {
    host.classList.remove('open');
    return;
  }
  const above = anchor.top - bounds.top - pickerGap;
  const below = bounds.bottom - anchor.bottom - pickerGap;
  const chrome = panel.offsetHeight - list.offsetHeight;
  const height = chrome + Math.min(300, list.scrollHeight);
  const opensAbove = below < height && above > below;
  host.classList.toggle('opens-above', opensAbove);
  panel.style.setProperty('--mp-list-limit', `${Math.max(0, Math.floor((opensAbove ? above : below) - chrome))}px`);
}

function focusModelSearch(host, search) {
  const bounds = appScroll.getBoundingClientRect();
  const anchor = host.getBoundingClientRect();
  if (Math.max(anchor.top - bounds.top, bounds.bottom - anchor.bottom) < 120) {
    host.scrollIntoView({ block: 'center' });
  }
  positionModelPicker(host);
  search.focus({ preventScroll: true });
}

function repositionOpenModelPicker() {
  const host = document.querySelector('.panel.active .mp.open');
  if (host) positionModelPicker(host);
}

appScroll.addEventListener('scroll', repositionOpenModelPicker, { passive: true });
window.addEventListener('resize', repositionOpenModelPicker);

document.addEventListener('click', () => {
  for (const picker of pickers.values()) picker.close();
});

document.addEventListener('change', (event) => {
  const modelSelect = event.target.closest('[data-zed-model]');
  if (modelSelect) fillZedEfforts(modelSelect.closest('[data-zed-role]'));
});

function setRoleModel(role, selector) {
  const entry = draft.roles[role] || (draft.roles[role] = { model: '', thinking: '' });
  draftTouched = true;
  entry.model = selector;
  if (!selector) {
    entry.thinking = '';
  } else {
    const model = modelBySelector(selector);
    if (model && model.reasoning === false) entry.thinking = '';
  }
  const picker = pickers.get(role);
  if (picker) picker.renderValue();
  renderThinking(role);
  renderCost(role);
  updateDirty();
}

function mountPicker(host, role) {
  host.innerHTML = `
    <button type="button" class="mp-trigger">
      <span class="mp-val placeholder"></span>
      <span class="mp-caret" aria-hidden="true"></span>
    </button>
    <div class="mp-pop">
      <div class="mp-search-row">
        <input class="mp-search" type="search" placeholder="搜索模型 / 名称 / provider（空格分词）" />
        <span class="mp-count"></span>
      </div>
      <div class="mp-list"></div>
    </div>`;

  const trigger = host.querySelector('.mp-trigger');
  const valueEl = host.querySelector('.mp-val');
  const searchEl = host.querySelector('.mp-search');
  const countEl = host.querySelector('.mp-count');
  const listEl = host.querySelector('.mp-list');

  const picker = {
    role,
    host,
    renderValue() {
      const selector = draft.roles[role]?.model || '';
      if (!selector) {
        valueEl.className = 'mp-val placeholder';
        valueEl.textContent = '（未设置 / 跟随 OMP 默认）';
        return;
      }
      const model = modelBySelector(selector);
      valueEl.className = 'mp-val';
      valueEl.innerHTML = model
        ? `<span class="mp-name">${esc(model.name)}</span><span class="mp-sel">${esc(model.selector)}</span>`
        : `<span class="mp-name">${esc(selector)}</span>`;
    },
    renderList(query) {
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const filtered = terms.length
        ? app.models.filter((model) => {
            const haystack = `${model.selector} ${model.name} ${model.provider}`.toLowerCase();
            return terms.every((term) => haystack.includes(term));
          })
        : app.models;
      countEl.textContent = `${filtered.length} / ${app.models.length}`;
      if (!filtered.length) {
        listEl.innerHTML = '<div class="mp-empty">没有匹配的模型</div>';
        return;
      }
      const shown = filtered.slice(0, 300);
      listEl.innerHTML =
        `<button class="mp-item clear" data-sel=""><span class="mi-name">（未设置 / 跟随 OMP 默认）</span></button>` +
        shown
          .map((model) => {
            const cost =
              model.costInput || model.costOutput
                ? `$${formatCost(model.costInput)}/$${formatCost(model.costOutput)}`
                : '';
            return `
          <button class="mp-item" data-sel="${esc(model.selector)}">
            <span class="mi-left">
              <span class="mi-name">${esc(model.name)}</span>
              <span class="mi-sel">${esc(model.selector)}</span>
            </span>
            <span class="mi-tag">${esc(model.provider)}${cost ? ` · ${esc(cost)}` : ''}</span>
          </button>`;
          })
          .join('');
      listEl.querySelectorAll('.mp-item').forEach((item) => {
        item.addEventListener('click', () => {
          setRoleModel(role, item.dataset.sel || '');
          picker.close();
        });
      });
    },
    open() {
      for (const other of pickers.values()) {
        if (other !== picker) other.close();
      }
      host.classList.add('open');
      searchEl.value = '';
      picker.renderList('');
      focusModelSearch(host, searchEl);
    },
    close() {
      host.classList.remove('open');
    },
  };

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (host.classList.contains('open')) picker.close();
    else picker.open();
  });
  searchEl.addEventListener('input', () => {
    picker.renderList(searchEl.value);
    positionModelPicker(host);
  });
  host.addEventListener('click', (event) => event.stopPropagation());

  pickers.set(role, picker);
  picker.renderValue();
}

function renderThinking(role) {
  const node = roleNodes.get(role);
  if (!node) return;
  const entry = draft.roles[role] || { model: '', thinking: '' };
  const model = entry.model ? modelBySelector(entry.model) : null;

  if (!entry.model) {
    node.thinkRow.innerHTML = '<span class="think-note">未选择模型时无需设置思考强度。</span>';
    return;
  }
  if (model && model.reasoning === false) {
    node.thinkRow.innerHTML = '<span class="think-note">该模型不支持思考强度。</span>';
    return;
  }

  const declared = !!(model && model.thinking && model.thinking.length);
  const levels = declared ? model.thinking : app.omp.thinkingLevels || [];
  const current = entry.thinking || '';
  const pill = (value, label) =>
    `<button class="pill-btn${current === value ? ' active' : ''}" data-level="${esc(value)}">${esc(label)}</button>`;

  let html =
    '<span class="think-label">思考强度</span>' +
    pill('', `跟随全局 · ${app.omp.defaultThinkingLevel || '默认'}`);
  for (const level of levels) html += pill(level, level);
  if (current && !levels.includes(current)) html += pill(current, current);
  if (model && !declared) {
    html += '<span class="think-note">模型未声明档位，按 OMP 全局档位</span>';
  } else if (!model) {
    html += '<span class="think-note">模型不在目录中，按全局档位</span>';
  }

  node.thinkRow.innerHTML = html;
  node.thinkRow.querySelectorAll('.pill-btn').forEach((button) => {
    button.addEventListener('click', () => {
      entry.thinking = button.dataset.level || '';
      draftTouched = true;
      renderThinking(role);
      updateDirty();
    });
  });
}

function renderCost(role) {
  const node = roleNodes.get(role);
  if (!node) return;
  const model = modelBySelector(draft.roles[role]?.model);
  if (!model) {
    node.costLine.textContent = draft.roles[role]?.model
      ? '模型不在目录中，成本未知'
      : '未选择模型';
    return;
  }
  const context = model.contextWindow ? `上下文 ${formatTokens(model.contextWindow)}` : '';
  node.costLine.textContent = [context, costLabel(model)].filter(Boolean).join(' · ');
}

const DEPARTMENTS = [
  {
    id: 'plan',
    step: '01',
    title: '规划部',
    subtitle: '新愿望先到这里：只读调研、复述目标、产出 PLAN.md',
    roles: ['plan', 'slow'],
  },
  {
    id: 'execute',
    step: '02',
    title: '执行部',
    subtitle: 'PLAN.md 写入后按计划改代码',
    roles: ['default', 'smol', 'autosave'],
  },
  {
    id: 'review',
    step: '03',
    title: '验收部',
    subtitle: 'review / advisor 角色独立配置；自动验收可按工作区开启',
    roles: ['review', 'advisor'],
  },
];

function buildRoleCard(role) {
  const card = document.createElement('div');
  card.className = 'role-card';
  card.dataset.role = role.role;
  card.innerHTML = `
    <div class="role-head">
      <div>
        <div class="role-name">${esc(role.label)}<span class="role-key">${esc(role.role)}</span></div>
        <div class="role-desc">${esc(role.description)}</div>
      </div>
      <div class="role-raw${role.raw ? '' : ' unset'}" title="OMP modelRoles.${esc(role.role)}">${esc(role.raw || '未设置')}</div>
    </div>
    <div class="mp"></div>
    <div class="think-row"></div>
    <div class="cost-line"></div>`;
  const thinkRow = card.querySelector('.think-row');
  const costLine = card.querySelector('.cost-line');
  roleNodes.set(role.role, { card, thinkRow, costLine });
  mountPicker(card.querySelector('.mp'), role.role);
  renderThinking(role.role);
  renderCost(role.role);
  return card;
}

function buildDepartment(dept, roles, open) {
  const section = document.createElement('details');
  section.className = 'department';
  section.dataset.dept = dept.id;
  section.open = open;
  section.innerHTML = `
    <summary class="dept-head" title="${esc(dept.subtitle)}">
      <span class="dept-title"><span class="dept-step" aria-hidden="true">${esc(dept.step)}</span>${esc(dept.title)}</span>
    </summary>
    <div class="dept-roles"></div>`;
  const grid = section.querySelector('.dept-roles');
  for (const role of roles) grid.appendChild(buildRoleCard(role));
  if (dept.id === 'review') section.appendChild(buildReviewBox());
  return section;
}

function buildReviewBox() {
  const box = document.createElement('div');
  box.className = 'review-box';
  box.innerHTML = `
    <div class="review-head">
      <div>
        <div class="review-title">验收</div>
        <div class="muted">收集工作区 diff + PLAN.md；手动运行，或按工作区自动验收</div>
      </div>
      <button id="btn-review" class="btn primary small">运行验收</button>
    </div>
    <label class="review-cwd">
      <span>工作区路径</span>
      <input id="review-cwd" type="text" placeholder="C:\\path\\to\\repo" />
    </label>
    <div class="review-auto">
      <label class="chk"><input type="checkbox" id="auto-enabled" /> 自动验收此工作区</label>
      <label class="chk"><input type="checkbox" id="auto-rework" /> REWORK 自动回喂（最多 2 轮）</label>
    </div>
    <div class="muted hint" id="auto-hint"></div>
    <div id="review-result" class="review-result"></div>`;
  const input = box.querySelector('#review-cwd');
  input.value = reviewCwd;
  input.addEventListener('input', () => {
    reviewCwd = input.value;
    localStorage.setItem('fusionReviewCwd', reviewCwd);
    syncReviewAuto(box);
  });
  const autoEnabled = box.querySelector('#auto-enabled');
  const autoRework = box.querySelector('#auto-rework');
  autoEnabled.addEventListener('change', () => {
    if (!autoEnabled.checked) autoRework.checked = false;
    saveAuto(autoEnabled.checked, autoRework.checked);
  });
  autoRework.addEventListener('change', () => {
    if (autoRework.checked) autoEnabled.checked = true;
    saveAuto(autoEnabled.checked, autoRework.checked);
  });
  box.querySelector('#btn-review').addEventListener('click', runAcceptance);
  renderReviewResult(box);
  syncReviewAuto(box);
  return box;
}

function normalizeCwd(value) {
  let text = String(value || '').trim().replace(/\//g, '\\');
  while (text.length > 3 && text.endsWith('\\')) text = text.slice(0, -1);
  return text.toLowerCase();
}

function autoFor(cwd) {
  const map = app.acceptance?.auto?.workspaces || {};
  return map[normalizeCwd(cwd)] || { enabled: false, rework: false };
}

function syncReviewAuto(root = document) {
  const enabled = root.querySelector('#auto-enabled');
  const rework = root.querySelector('#auto-rework');
  const hint = root.querySelector('#auto-hint');
  if (!enabled || !rework) return;
  const cwd = (root.querySelector('#review-cwd')?.value || reviewCwd).trim();
  const settings = autoFor(cwd);
  enabled.checked = !!settings.enabled;
  rework.checked = !!settings.rework && !!settings.enabled;
  enabled.disabled = !cwd;
  rework.disabled = !cwd || !enabled.checked;
  if (hint) {
    hint.textContent = !cwd
      ? '先填写工作区路径，再开启自动验收。'
      : settings.enabled
        ? settings.rework
          ? '已开启：执行回合结束后自动验收；REWORK 自动回喂原会话，最多 2 轮。'
          : '已开启：执行回合结束后自动验收；REWORK 只显示，不回喂。'
        : '自动验收默认关闭；只在主执行回合结束且工作区有可归属改动时运行。';
  }
}

async function saveAuto(enabled, rework) {
  const cwd = ($('review-cwd')?.value || reviewCwd).trim();
  if (!cwd) {
    showToast('请先填写工作区路径', true);
    syncReviewAuto();
    return;
  }
  try {
    const data = await api('/api/acceptance/auto', {
      cwd,
      enabled,
      rework: enabled && rework,
    });
    app.acceptance = app.acceptance || {};
    app.acceptance.auto = data.auto;
    showToast(
      enabled
        ? rework
          ? '自动验收与回喂已开启'
          : '自动验收已开启'
        : '自动验收已关闭'
    );
  } catch (error) {
    showToast(error.message, true);
  }
  syncReviewAuto();
}

function renderReviewResult(root = document) {
  const host = root.querySelector('#review-result');
  if (!host) return;
  const result = app.acceptance?.last;
  if (!result || !result.verdict) {
    host.innerHTML = '<span class="muted">尚未运行</span>';
    return;
  }
  const verdict = String(result.verdict).toLowerCase();
  const label = verdict === 'pass' ? 'PASS' : verdict === 'rework' ? 'REWORK' : verdict === 'skip' ? 'SKIP' : verdict === 'stale' ? 'STALE' : 'FAILED';
  const meta = [];
  if (result.mode === 'auto') meta.push('自动');
  else if (result.mode === 'manual') meta.push('手动');
  if (result.model) meta.push(result.model);
  if (result.thinking) meta.push(`thinking ${result.thinking}`);
  if (result.files) meta.push(`${result.files} 个文件`);
  if (result.diffChars) meta.push(`${result.diffChars} 字符`);
  if (result.durationMs) meta.push(`${(result.durationMs / 1000).toFixed(1)}s`);
  if (result.at) meta.push(new Date(result.at).toLocaleString('zh-CN', { hour12: false }));
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const summary = result.reason || result.summary || '';
  host.innerHTML = `
    <div><span class="verdict ${verdict}">${label}</span> <span class="review-meta">${esc(meta.join(' · '))}</span></div>
    ${summary ? `<div class="review-summary">${esc(summary)}</div>` : ''}
    ${findings.length ? `<ul class="review-findings">${findings.slice(0, 20).map((finding) => `<li><b>${esc(finding.severity || 'info')}</b> ${esc(finding.file || '')}${finding.line ? `:${finding.line}` : ''} — ${esc(finding.message || '')}</li>`).join('')}</ul>` : ''}`;
}

async function runAcceptance() {
  const input = $('review-cwd');
  const cwd = (input?.value || reviewCwd).trim();
  if (!cwd) {
    showToast('请填写工作区路径', true);
    return;
  }
  reviewCwd = cwd;
  localStorage.setItem('fusionReviewCwd', cwd);
  const button = $('btn-review');
  button.disabled = true;
  button.textContent = '验收中…';
  const host = $('review-result');
  if (host) host.innerHTML = '<span class="muted">正在收集 diff 并调用 review 模型…</span>';
  try {
    const result = await api('/api/acceptance/run', { cwd });
    app.acceptance = app.acceptance || {};
    app.acceptance.last = result;
    app.acceptance.cwd = result.cwd || cwd;
    renderReviewResult();
    showToast(
      result.verdict === 'pass'
        ? '验收通过'
        : result.verdict === 'rework'
          ? '验收需要返工'
          : result.verdict === 'skip'
            ? '没有可验收的改动'
            : '验收完成'
    );
  } catch (error) {
    if (host) host.innerHTML = `<span class="verdict failed">FAILED</span> <span class="review-meta">${esc(error.message)}</span>`;
    showToast(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = '运行验收';
  }
}

function renderRoles() {
  const host = $('departments');
  const expanded = new Set([...host.querySelectorAll('.department[open]')].map((section) => section.dataset.dept));
  host.innerHTML = '';
  pickers.clear();
  roleNodes.clear();

  const byRole = new Map(app.omp.roles.map((role) => [role.role, role]));
  const used = new Set();
  for (const dept of DEPARTMENTS) {
    const roles = dept.roles.map((name) => byRole.get(name)).filter(Boolean);
    for (const role of roles) used.add(role.role);
    if (roles.length) host.appendChild(buildDepartment(dept, roles, expanded.has(dept.id)));
  }

  const extras = app.omp.roles.filter((role) => !used.has(role.role));
  if (extras.length) {
    host.appendChild(
      buildDepartment(
        {
          id: 'custom',
          step: '＋',
          title: '自定义角色',
          subtitle: 'OMP 中已有的其他模型角色，原样保留',
        },
        extras,
        expanded.has('custom')
      )
    );
  }
}

// ── Flags ───────────────────────────────────────────────────────────────────

function renderFlags() {
  $('flag-plan').checked = !!draft.flags.planEnabled;
  $('flag-advisor').checked = !!draft.flags.advisorEnabled;
  $('flag-prewalk').checked = !!draft.flags.taskPrewalk;

  const select = $('default-thinking');
  select.innerHTML = (app.omp.thinkingLevels || [])
    .map((level) => `<option value="${esc(level)}">${esc(level)}</option>`)
    .join('');
  select.value = draft.defaultThinkingLevel || 'high';
}

$('flag-plan').addEventListener('change', () => {
  draft.flags.planEnabled = $('flag-plan').checked;
  draftTouched = true;
  updateDirty();
});
$('flag-advisor').addEventListener('change', () => {
  draft.flags.advisorEnabled = $('flag-advisor').checked;
  draftTouched = true;
  updateDirty();
});
$('flag-prewalk').addEventListener('change', () => {
  draft.flags.taskPrewalk = $('flag-prewalk').checked;
  draftTouched = true;
  updateDirty();
});
$('default-thinking').addEventListener('change', () => {
  draft.defaultThinkingLevel = $('default-thinking').value;
  draftTouched = true;
  updateDirty();
});

function updateDirty() {
  const dirty = JSON.stringify(draft) !== baseline;
  const hint = $('dirty-hint');
  if (dirty) {
    hint.textContent = '有未保存修改';
    hint.classList.add('dirty');
    hint.classList.remove('saved');
  } else if (lastSavedAt) {
    hint.textContent = `已保存到 OMP · ${lastSavedAt}`;
    hint.classList.add('saved');
    hint.classList.remove('dirty');
  } else {
    hint.textContent = '已同步';
    hint.classList.remove('dirty', 'saved');
  }
  $('btn-save').disabled = !dirty;
  $('btn-save').textContent = dirty ? '保存到 OMP' : lastSavedAt ? '已保存' : '已同步';
}

// ── Connectors ──────────────────────────────────────────────────────────────

function statusPill(target) {
  if (target.error) return '<span class="pill err">配置错误</span>';
  if (target.connected) return '<span class="pill ok">已注册</span>';
  if (target.detected) return '<span class="pill warn">未注册</span>';
  return '<span class="pill">未检测</span>';
}

function capabilityLabel(target) {
  const caps = target.capabilities || [];
  return caps.length ? caps.join(' · ') : '仅 MCP 注册';
}

function renderAgents() {
  const connectors = catalog.connectors;
  if (!connectors) return;
  $('conn-server').textContent = `服务名 · ${connectors.serverName}`;
  const list = $('agents-list');
  list.innerHTML = connectors.targets
    .map(
      (target) => `
        <div class="target agent-row">
          <div class="target-top">
            <div>
              <div class="target-name">${esc(target.label)}</div>
              <div class="target-kind">${esc(target.kind)}</div>
              <div class="agent-caps">${esc(capabilityLabel(target))}</div>
            </div>
          </div>
          <div class="target-actions">
            ${statusPill(target)}
            <button class="btn small" data-agent-view="${esc(target.id)}">查看配置</button>
          </div>
        </div>`
    )
    .join('');
}

function renderMcp(slotId, targetId) {
  const slot = $(slotId);
  if (!slot) return;
  const target = catalog.connectors?.targets?.find((item) => item.id === targetId);
  if (!target) {
    slot.innerHTML = '<div class="card"><div class="muted">未找到该目标，返回列表重新选择。</div></div>';
    return;
  }
  const disabled = !target.detected && !target.custom ? 'disabled' : '';
  const showConfig = slot.querySelector('details')?.open && slot.querySelector('[data-toggle]')?.dataset.toggle === targetId;
  slot.innerHTML = `
    <div class="card mcp-card">
      <div class="card-head">
        <div>
          <div class="card-title">MCP 注册</div>
          <div class="muted">写入前自动备份原配置，只合并 <code>mcpServers</code> 条目；已注册不代表当前会话已加载。</div>
        </div>
        ${statusPill(target)}
      </div>
      ${target.error ? `<div class="kv">${kvRow('错误', target.error, 'err')}</div>` : ''}
      <details class="disclosure"${showConfig ? ' open' : ''}>
        <summary>配置文件与格式</summary>
        <div class="kv">
          ${kvRow('配置文件', target.configPath || '')}
          ${kvRow('配置格式', target.format || '')}
        </div>
      </details>
      <div class="row-end">
        ${target.custom ? `<button class="btn ghost small" data-remove="${esc(target.id)}">移除记录</button>` : ''}
        <button class="btn small ${target.connected ? 'danger' : 'primary'}"
          data-toggle="${esc(target.id)}" data-enable="${target.connected ? '0' : '1'}" ${disabled}>
          ${target.connected ? '取消注册 MCP' : '注册 MCP'}
        </button>
      </div>
    </div>`;
}

// ── Zed role cards ───────────────────────────────────────────────────────────

const zedState = { data: null, busy: false };
const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function zedEfforts(provider, model) {
  const entry = (zedState.data?.models || []).find(
    (item) => item.provider === provider && item.model === model,
  );
  return entry && entry.efforts && entry.efforts.length ? entry.efforts : DEFAULT_EFFORTS;
}

function fillZedEfforts(node) {
  if (!node) return;
  const raw = node.querySelector('[data-zed-model]')?.value || '';
  const [provider, model] = raw ? raw.split('|') : ['', ''];
  const select = node.querySelector('[data-zed-effort]');
  if (!select) return;
  const levels = raw ? zedEfforts(provider, model) : DEFAULT_EFFORTS;
  const previous = select.value;
  select.innerHTML = ['auto', ...levels]
    .map((level) => `<option value="${esc(level)}">${level === 'auto' ? '跟随模型默认' : esc(level)}</option>`)
    .join('');
  select.value = levels.includes(previous) || previous === 'auto' ? previous : 'auto';
}

async function loadZed(force = false) {
  const slot = $('agent-roles');
  if (!slot) return;
  if (!zedState.data) slot.innerHTML = '<div class="card"><div class="muted">正在读取 Zed 角色卡…</div></div>';
  try {
    zedState.data = await api(`/api/zed/status${force ? '?force=1' : ''}`);
  } catch (err) {
    slot.innerHTML = `<div class="card"><div class="muted">读取 Zed 配置失败：${esc(err.message || err)}</div></div>`;
    return;
  }
  renderZedRoles();
}

function renderZedRoles() {
  const slot = $('agent-roles');
  if (!slot || !zedState.data) return;
  const data = zedState.data;
  const modelOptions = (data.models || [])
    .map((item) => `<option value="${esc(`${item.provider}|${item.model}`)}">${esc(`${item.provider} / ${item.model}`)}</option>`)
    .join('');

  const rows = (data.roles || [])
    .map((role) => {
      const model = role.model || {};
      const selected = model.provider && model.model ? `${model.provider}|${model.model}` : '';
      const levels = selected ? zedEfforts(model.provider, model.model) : DEFAULT_EFFORTS;
      const effort = model.effort || 'auto';
      const effortOptions = ['auto', ...levels]
        .map((level) => `<option value="${esc(level)}" ${level === effort ? 'selected' : ''}>${level === 'auto' ? '跟随模型默认' : esc(level)}</option>`)
        .join('');
      const state = selected
        ? ''
        : '<span class="pill warn">未设模型</span>';
      return `
        <div class="zed-role" data-zed-role="${esc(role.role)}">
          <div class="zed-role-head">
            <strong>${esc(role.label)}</strong>
            ${role.readOnly ? '<span class="pill muted-pill">只读</span>' : ''}
            ${state}
            <span class="zed-role-id">${esc(role.profileId)}</span>
          </div>
          <div class="muted zed-role-omp">OMP：${esc(role.ompSelector || '未配置')}</div>
          <div class="zed-role-controls">
            <label class="field-inline"><span>模型</span>
              <select data-zed-model>
                <option value="">（跟随线程默认）</option>
                ${modelOptions}
              </select>
            </label>
            <label class="field-inline"><span>思考强度</span>
              <select data-zed-effort>${effortOptions}</select>
            </label>
            <button class="btn small primary" data-zed-save>保存</button>
          </div>
        </div>`;
    })
    .join('');

  slot.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div>
          <div class="card-title">角色卡</div>
          <div class="muted">写入 <code>${esc(data.settingsPath)}</code> 的 <code>agent.profiles.fusion-*</code>；只读卡片在 Zed 里禁用写工具。模型列表来自 Zed 已配置的 provider。</div>
        </div>
        <button class="btn ghost small" data-zed-refresh>刷新</button>
      </div>
      <div class="zed-roles">${rows}</div>
    </div>`;

  slot.querySelectorAll('[data-zed-role]').forEach((node) => {
    const role = (data.roles || []).find((item) => item.role === node.dataset.zedRole);
    const model = role?.model || {};
    const select = node.querySelector('[data-zed-model]');
    if (select && model.provider && model.model) select.value = `${model.provider}|${model.model}`;
  });
}

async function saveZedRole(button) {
  const node = button.closest('[data-zed-role]');
  if (!node) return;
  const role = node.dataset.zedRole;
  const raw = node.querySelector('[data-zed-model]')?.value || '';
  const effort = node.querySelector('[data-zed-effort]')?.value || 'auto';
  const [provider, model] = raw ? raw.split('|') : ['', ''];
  button.disabled = true;
  try {
    zedState.data = await api('/api/zed/role', {
      role,
      provider,
      model,
      effort: effort === 'auto' ? '' : effort,
    });
    renderZedRoles();
    showToast(model ? '已写入 Zed 角色卡' : '已清空该卡片的模型');
  } catch (err) {
    showToast(`保存失败：${err.message || err}`, true);
  } finally {
    button.disabled = false;
  }
}

function renderActiveMcp() {
  if (!currentAgent) return;
  renderMcp(DETAIL_SLOTS[currentAgent] || 'agent-mcp', currentAgent);
}

function formatBytes(value) {
  const bytes = Number(value || 0);
  if (!bytes) return '0 MB';
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

function memoryTarget(agentId) {
  return catalog.connectors?.targets?.find((target) => target.id === agentId) || null;
}

function agentSamples(agentId) {
  return (memoryState.samples || []).filter((sample) => sample.agent === agentId);
}

function renderMemory(slotId, agentId) {
  const slot = $(slotId);
  if (!slot) return;
  const target = memoryTarget(agentId);
  const samples = agentSamples(agentId);
  const warned = samples.some((sample) => sample.alerted);
  const status = $(`${slotId}-state`);
  status.textContent = warned ? '超过预警' : samples.length ? '正常' : '未观测';
  status.className = warned ? 'pill err' : samples.length ? 'pill ok' : 'pill';
  const threshold = memoryState.thresholdBytes
    ? formatBytes(memoryState.thresholdBytes)
    : '1.75 GB';
  const blocks = samples
    .map(
      (sample) => `
        <div class="memory-sample">
          <div class="memory-sample-title">${esc(sample.sessionId || '未命名')} · ${esc(sample.phase || '阶段未上报')}</div>
          <div class="kv">
            ${kvRow('工作区', sample.cwd || '—')}
            ${kvRow('内存', formatBytes(sample.rssBytes), sample.alerted ? 'err' : '')}
            ${kvRow(
              '采样',
              `${new Date(sample.sampledAt).toLocaleTimeString('zh-CN', { hour12: false })} · ${sample.scope === 'process' ? '进程级' : '本次运行'}`
            )}
            ${sample.note ? kvRow('说明', sample.note) : ''}
          </div>
        </div>`
    )
    .join('');
  const empty = target?.capabilities?.length
    ? '未观测到该 Agent 的会话。OMP 由扩展上报；OpenCode / Codex 只在 Fusion 启动的运行期间显示。'
    : '该客户端未提供会话归属，只能管理 MCP 注册。';
  slot.innerHTML = `
    <div class="card memory-card">
      <div class="card-head">
        <div>
          <div class="card-title">会话资源</div>
          <div class="muted">本机进程常驻内存（RSS / Windows Working Set）· 预警 ${threshold} · 每 5 秒刷新</div>
        </div>
      </div>
      ${samples.length ? `<div class="memory-samples">${blocks}</div>` : `<div class="muted">${empty}</div>`}
      ${warned ? '<div class="memory-alert">已超过预警线：先整理进度再开新对话（/new，旧会话保留）；新对话不保证释放进程内存，也不会上报服务器端模型的上下文用量。</div>' : ''}
      ${samples.length ? '<div class="row-end"><button class="btn small" data-handoff="' + esc(agentId) + '">复制交接提纲</button></div>' : ''}
    </div>`;
}

async function loadMemory() {
  try {
    memoryState = await api('/api/session-memory');
  } catch {
    return;
  }
  if (!currentAgent) return;
  const slot = MEMORY_SLOTS[currentAgent] || 'agent-memory';
  renderMemory(slot, currentAgent);
}

async function copyHandoff(agentId) {
  const target = memoryTarget(agentId);
  const sample = agentSamples(agentId)[0];
  if (!sample) return;
  const text = [
    'Orzic Fusion 交接提纲',
    `Agent：${target?.label || agentId}`,
    `会话：${sample.sessionId || '未命名'}`,
    `工作区：${sample.cwd || '（未上报）'}`,
    `阶段：${sample.phase || '（未上报）'}`,
    `内存：${formatBytes(sample.rssBytes)}（进程常驻）· ${new Date(sample.sampledAt).toLocaleString('zh-CN')}`,
    '',
    '目标：',
    '已完成：',
    '未完成：',
    '关键决策：',
    '关键文件：',
    '下一步：',
    '',
    '说明：由 Fusion 生成；粘贴到新对话后补全空白。旧会话保留，不会被自动删除。',
  ].join('\n');
  try {
    await navigator.clipboard.writeText(text);
    showToast('交接提纲已复制');
  } catch {
    showToast('复制失败，请手动选择文本', true);
  }
}

function renderSnippet() {
  const snippets = catalog.connectors?.snippets || {};
  $('snippet-code').textContent = snippets[activeSnip] || '';
  document.querySelectorAll('#snippet-tabs .chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.snip === activeSnip);
  });
}

$('snippet-tabs').addEventListener('click', (event) => {
  const chip = event.target.closest('.chip');
  if (!chip) return;
  activeSnip = chip.dataset.snip;
  renderSnippet();
});

function applyCatalog(data) {
  catalog = data;
  const fusion = catalog.fusion || {};
  const pill = $('pill-fusion');
  pill.textContent = `Fusion · ${fusion.version || '未检测到'}`;
  pill.className = `pill ${fusion.version ? 'ok' : 'err'}`;
  $('conn-server').textContent = `服务名 · ${catalog.connectors?.serverName || 'fusion'}`;
  renderAgents();
  renderActiveMcp();
  renderSnippet();
  renderOverview();
}

async function loadCatalog() {
  try {
    applyCatalog(await api('/api/agents'));
  } catch (error) {
    showToast(`Agent 目录加载失败：${error.message}`, true);
  }
}

async function toggleTarget(id, enable) {
  try {
    applyCatalog(await api('/api/connectors/toggle', { id, enable }));
    showToast(enable ? '已注册 fusion MCP' : '已取消注册 fusion MCP');
  } catch (error) {
    showToast(error.message, true);
  }
}

async function removeCustom(id) {
  try {
    applyCatalog(await api('/api/connectors/remove-custom', { id }));
    showToast('已移除记录（未改动原配置文件）');
    if (currentAgent === id) showAgentsList();
  } catch (error) {
    showToast(error.message, true);
  }
}

$('btn-connect-custom').addEventListener('click', async () => {
  const path = $('custom-path').value.trim();
  const label = $('custom-label').value.trim();
  if (!path) {
    showToast('请输入配置文件路径', true);
    return;
  }
  try {
    applyCatalog(await api('/api/connectors/custom', { customPath: path, label, enable: true }));
    $('custom-path').value = '';
    $('custom-label').value = '';
    showToast('已接入自定义配置');
  } catch (error) {
    showToast(error.message, true);
  }
});

$('btn-copy-snippet').addEventListener('click', async () => {
  const text = $('snippet-code').textContent;
  try {
    await navigator.clipboard.writeText(text);
    showToast('片段已复制');
  } catch {
    showToast('复制失败，请手动选择文本', true);
  }
});

// ── OpenCode ────────────────────────────────────────────────────────────────

function ocModelBySelector(selector) {
  if (!selector) return null;
  return (oc.models || []).find((model) => model.selector === selector) || null;
}

function ocRoleRaw(role) {
  const entry = oc.draft?.roles?.[role];
  if (!entry || !entry.model) return '';
  return entry.variant ? `${entry.model}#${entry.variant}` : entry.model;
}

function ocUpdateDirty() {
  if (!oc.draft) return;
  const dirty = JSON.stringify(oc.draft) !== oc.baseline;
  const hint = $('oc-dirty-hint');
  if (dirty) {
    hint.textContent = '有未保存修改';
    hint.classList.add('dirty');
    hint.classList.remove('saved');
  } else {
    hint.textContent = '已同步';
    hint.classList.remove('dirty', 'saved');
  }
  $('oc-save').disabled = !dirty || ocBusy;
  $('oc-save').textContent = dirty ? '保存到 Fusion' : '已同步';
}

function renderOcEnv() {
  const status = oc.status;
  if (!status) return;
  const connector = status.connector || {};
  $('oc-version').textContent = `OpenCode · ${(status.version || '未检测到').replace(/^opencode\s+/i, '')}`;
  $('oc-version').className = `pill ${status.version ? 'ok' : 'err'}`;
  $('oc-env').innerHTML = [
    kvRow('可执行文件', status.executable || '未检测到', status.executable ? 'ok' : 'err'),
    kvRow('版本', status.version || '未检测到', status.version ? 'ok' : 'err'),
    kvRow('配置文件', status.configPath || ''),
    ...(status.jsoncExists ? [kvRow('配置提示', '存在 JSONC，只读', 'warn')] : []),
    kvRow('验收 agent', status.reviewAgentReady ? '就绪' : '首次验收时创建'),
    kvRow('模型目录', `${(oc.models || []).length} 个`),
  ].join('');
  $('oc-models-count').textContent = `模型目录 · ${(oc.models || []).length}`;
  const errorCard = $('oc-error');
  const message = status.modelError || connector.error || '';
  if (message) {
    errorCard.textContent = message;
    errorCard.classList.remove('hidden');
  } else {
    errorCard.classList.add('hidden');
  }
}

function renderOcRaw(role) {
  const node = ocRoleNodes.get(role);
  if (!node) return;
  const raw = ocRoleRaw(role);
  node.raw.textContent = raw || '未设置';
  node.raw.className = `role-raw${raw ? '' : ' unset'}`;
}

function renderOcVariants(role) {
  const node = ocRoleNodes.get(role);
  if (!node) return;
  const entry = oc.draft?.roles?.[role] || { model: '', variant: '' };
  const model = ocModelBySelector(entry.model);
  if (!entry.model) {
    node.thinkRow.innerHTML = '<span class="think-note">未选择模型时使用 OpenCode 默认档位。</span>';
    return;
  }
  if (!model) {
    node.thinkRow.innerHTML = '<span class="think-note">模型不在当前目录中，保存前请重新选择。</span>';
    return;
  }
  if (!model.variants.length) {
    node.thinkRow.innerHTML = '<span class="think-note">该模型未声明 variant，使用模型默认档。</span>';
    return;
  }
  const current = entry.variant || '';
  const pill = (value, label) =>
    `<button class="pill-btn${current === value ? ' active' : ''}" data-variant="${esc(value)}">${esc(label)}</button>`;
  node.thinkRow.innerHTML =
    '<span class="think-label">Variant</span>' +
    pill('', '默认') +
    model.variants.map((variant) => pill(variant, variant)).join('');
  node.thinkRow.querySelectorAll('.pill-btn').forEach((button) => {
    button.addEventListener('click', () => {
      entry.variant = button.dataset.variant || '';
      renderOcVariants(role);
      renderOcRaw(role);
      renderOcCost(role);
      ocUpdateDirty();
    });
  });
}

function renderOcCost(role) {
  const node = ocRoleNodes.get(role);
  if (!node) return;
  const entry = oc.draft?.roles?.[role];
  const model = ocModelBySelector(entry?.model);
  if (!model) {
    node.costLine.textContent = entry?.model ? '模型不在目录中，成本未知' : '未选择模型';
    return;
  }
  const context = model.contextWindow ? `上下文 ${formatTokens(model.contextWindow)}` : '';
  const cost =
    model.costInput || model.costOutput
      ? `输入 $${formatCost(model.costInput)} / 输出 $${formatCost(model.costOutput)} / 1M`
      : '成本未知';
  node.costLine.textContent = [context, cost].filter(Boolean).join(' · ');
}

function setOcRoleModel(role, selector) {
  const entry = oc.draft.roles[role] || (oc.draft.roles[role] = { model: '', variant: '' });
  entry.model = selector;
  if (!selector) {
    entry.variant = '';
  } else {
    const model = ocModelBySelector(selector);
    if (!model || !model.variants.includes(entry.variant)) entry.variant = '';
  }
  const picker = ocPickers.get(role);
  if (picker) picker.renderValue();
  renderOcRaw(role);
  renderOcVariants(role);
  renderOcCost(role);
  ocUpdateDirty();
}

function mountOcPicker(host, role) {
  host.innerHTML = `
    <button type="button" class="mp-trigger">
      <span class="mp-val placeholder"></span>
      <span class="mp-caret" aria-hidden="true"></span>
    </button>
    <div class="mp-pop">
      <div class="mp-search-row">
        <input class="mp-search" type="search" placeholder="搜索模型 / 名称 / provider（空格分词）" />
        <span class="mp-count"></span>
      </div>
      <div class="mp-list"></div>
    </div>`;

  const trigger = host.querySelector('.mp-trigger');
  const valueEl = host.querySelector('.mp-val');
  const searchEl = host.querySelector('.mp-search');
  const countEl = host.querySelector('.mp-count');
  const listEl = host.querySelector('.mp-list');

  const picker = {
    role,
    host,
    renderValue() {
      const selector = oc.draft.roles[role]?.model || '';
      if (!selector) {
        valueEl.className = 'mp-val placeholder';
        valueEl.textContent = '（未设置 / 使用 OpenCode 默认）';
        return;
      }
      const model = ocModelBySelector(selector);
      valueEl.className = 'mp-val';
      valueEl.innerHTML = model
        ? `<span class="mp-name">${esc(model.name)}</span><span class="mp-sel">${esc(model.selector)}</span>`
        : `<span class="mp-name">${esc(selector)}</span>`;
    },
    renderList(query) {
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const models = oc.models || [];
      const filtered = terms.length
        ? models.filter((model) => {
            const haystack = `${model.selector} ${model.name} ${model.provider}`.toLowerCase();
            return terms.every((term) => haystack.includes(term));
          })
        : models;
      countEl.textContent = `${filtered.length} / ${models.length}`;
      if (!filtered.length) {
        listEl.innerHTML = '<div class="mp-empty">没有匹配的模型</div>';
        return;
      }
      const shown = filtered.slice(0, 300);
      listEl.innerHTML =
        '<button class="mp-item clear" data-sel=""><span class="mi-name">（未设置 / 使用 OpenCode 默认）</span></button>' +
        shown
          .map(
            (model) => `
          <button class="mp-item" data-sel="${esc(model.selector)}">
            <span class="mi-left">
              <span class="mi-name">${esc(model.name)}</span>
              <span class="mi-sel">${esc(model.selector)}</span>
            </span>
            <span class="mi-tag">${esc(model.provider)}${model.variants.length ? ` · ${model.variants.length} 档` : ''}</span>
          </button>`
          )
          .join('');
      listEl.querySelectorAll('.mp-item').forEach((item) => {
        item.addEventListener('click', () => {
          setOcRoleModel(role, item.dataset.sel || '');
          picker.close();
        });
      });
    },
    open() {
      for (const other of ocPickers.values()) {
        if (other !== picker) other.close();
      }
      host.classList.add('open');
      searchEl.value = '';
      picker.renderList('');
      focusModelSearch(host, searchEl);
    },
    close() {
      host.classList.remove('open');
    },
  };

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (host.classList.contains('open')) picker.close();
    else picker.open();
  });
  searchEl.addEventListener('input', () => {
    picker.renderList(searchEl.value);
    positionModelPicker(host);
  });
  host.addEventListener('click', (event) => event.stopPropagation());
  ocPickers.set(role, picker);
  picker.renderValue();
}

function renderOcRoles() {
  const host = $('oc-roles');
  if (!host) return;
  host.innerHTML = '';
  ocPickers.clear();
  ocRoleNodes.clear();
  if (!oc.draft) return;
  for (const role of oc.status?.roles || []) {
    const card = document.createElement('div');
    card.className = 'role-card';
    card.dataset.role = role.role;
    card.innerHTML = `
      <div class="role-head">
        <div>
          <div class="role-name">${esc(role.label)}<span class="role-key">${esc(role.role)}</span></div>
          <div class="role-desc">${esc(role.description)}</div>
        </div>
        <div class="role-raw unset" title="OpenCode ${esc(role.role)}">未设置</div>
      </div>
      <div class="mp"></div>
      <div class="think-row"></div>
      <div class="cost-line"></div>`;
    ocRoleNodes.set(role.role, {
      card,
      raw: card.querySelector('.role-raw'),
      thinkRow: card.querySelector('.think-row'),
      costLine: card.querySelector('.cost-line'),
    });
    mountOcPicker(card.querySelector('.mp'), role.role);
    renderOcRaw(role.role);
    renderOcVariants(role.role);
    renderOcCost(role.role);
    host.appendChild(card);
  }
}

function renderOcReview() {
  const host = $('oc-review-result');
  if (!host) return;
  const result = oc.status?.review;
  if (!result || !result.verdict) {
    host.innerHTML = '<span class="muted">尚未运行</span>';
    return;
  }
  const verdict = String(result.verdict).toLowerCase();
  const label =
    verdict === 'pass'
      ? 'PASS'
      : verdict === 'rework'
        ? 'REWORK'
        : verdict === 'skip'
          ? 'SKIP'
          : 'FAILED';
  const meta = [];
  if (result.host) meta.push(result.host);
  if (result.model) meta.push(result.model);
  if (result.variant) meta.push(`variant ${result.variant}`);
  if (result.files) meta.push(`${result.files} 个文件`);
  if (result.diffChars) meta.push(`${result.diffChars} 字符`);
  if (result.durationMs) meta.push(`${(result.durationMs / 1000).toFixed(1)}s`);
  if (result.at) meta.push(new Date(result.at).toLocaleString('zh-CN', { hour12: false }));
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const summary = result.summary || '';
  host.innerHTML = `
    <div><span class="verdict ${verdict}">${label}</span> <span class="review-meta">${esc(meta.join(' · '))}</span></div>
    ${summary ? `<div class="review-summary">${esc(summary)}</div>` : ''}
    ${findings.length ? `<ul class="review-findings">${findings.slice(0, 20).map((finding) => `<li><b>${esc(finding.severity || 'info')}</b> ${esc(finding.file || '')}${finding.line ? `:${finding.line}` : ''} — ${esc(finding.message || '')}</li>`).join('')}</ul>` : ''}`;
}

function renderSessionOutput(id, text, empty) {
  const output = $(id);
  const value = text || empty;
  if (output.textContent === value) return;
  output.textContent = value;
  output.parentElement.open = Boolean(text);
}

function setSessionError(id, message = '') {
  const error = $(id);
  error.textContent = message;
  error.hidden = !message;
}

function updateRoleDraft(state, roles, option, previousBaseline) {
  const previous = state.draft?.roles;
  const saved = previousBaseline ? JSON.parse(previousBaseline).roles : {};
  const next = { roles: {} };
  for (const role of roles) {
    next.roles[role.role] = { model: role.model || '', [option]: role[option] || '' };
  }
  state.baseline = JSON.stringify(next);
  for (const [role, values] of Object.entries(next.roles)) {
    if (!previous?.[role] || !saved[role]) continue;
    for (const field of ['model', option]) {
      if (previous[role][field] !== saved[role][field]) values[field] = previous[role][field];
    }
  }
  state.draft = next;
}

function renderOcSession() {
  const session = oc.session;
  const phase = session?.phase || '';
  const pill = $('oc-session-pill');
  if (pill) {
    pill.textContent = phase === 'planned' ? '待确认' : phase === 'executed' ? '已执行' : '未开始';
    pill.className = `pill ${phase === 'planned' ? 'warn' : phase === 'executed' ? 'ok' : ''}`;
  }
  renderSessionOutput('oc-plan-output', session?.plan, '尚未开始');
  renderSessionOutput('oc-exec-output', session?.execution, '尚未执行');
  if (session?.task && !$('oc-task').value) $('oc-task').value = session.task;
  const cwd = ($('oc-cwd').value || ocCwd).trim();
  const task = $('oc-task').value.trim();
  $('oc-plan').disabled = ocBusy || !cwd || !task;
  $('oc-execute').disabled = ocBusy || !session || session.phase !== 'planned';
  $('oc-review').disabled = ocBusy || !session || session.phase !== 'executed';
  $('oc-reset-session').disabled = ocBusy || !session;
  if (!ocBusy) {
    $('oc-session-status').textContent = session
      ? `会话 ${session.id} · 规划 ${session.planModel || '—'}${session.planVariant ? `#${session.planVariant}` : ''}${session.executionModel ? ` · 执行 ${session.executionModel}${session.executionVariant ? `#${session.executionVariant}` : ''}` : ''}`
      : '填写工作区与任务后开始规划；规划确认前不会进入执行。';
  }
  renderOcReview();
}

function applyOcStatus(status, previousBaseline = oc.baseline) {
  oc.status = status;
  oc.models = status.models || [];
  oc.session = status.session || null;
  if (status.cwd) {
    ocCwd = status.cwd;
    localStorage.setItem('fusionOcCwd', ocCwd);
  }
  const cwdInput = $('oc-cwd');
  if (cwdInput && !cwdInput.value) cwdInput.value = ocCwd;
  updateRoleDraft(oc, status.roles || [], 'variant', previousBaseline);
  renderOcEnv();
  renderOcRoles();
  renderOcSession();
  ocUpdateDirty();
}

async function loadOpenCode(force = false) {
  const cwd = ($('oc-cwd')?.value || ocCwd).trim();
  try {
    const status = await api('/api/opencode', { cwd, force });
    applyOcStatus(status);
  } catch (error) {
    showToast(`OpenCode 读取失败：${error.message}`, true);
    const card = $('oc-error');
    if (card) {
      card.textContent = error.message;
      card.classList.remove('hidden');
    }
  }
}

async function saveOpenCode() {
  if (!oc.draft) return;
  const submitted = JSON.stringify(oc.draft);
  $('oc-save').disabled = true;
  try {
    const status = await api('/api/opencode/save', {
      cwd: ($('oc-cwd').value || ocCwd).trim(),
      roles: oc.draft.roles,
    });
    applyOcStatus(status, submitted);
    showToast('OpenCode 角色模型已保存');
  } catch (error) {
    showToast(error.message, true);
    ocUpdateDirty();
  }
}

async function runOcSession(action, extra = {}) {
  if (ocBusy) return;
  const cwd = ($('oc-cwd').value || ocCwd).trim();
  if (!cwd) {
    showToast('请填写工作区路径', true);
    return;
  }
  ocBusy = true;
  setSessionError('oc-session-error');
  renderOcSession();
  $('oc-session-status').textContent =
    action === 'plan'
      ? '规划中…'
      : action === 'execute'
        ? '执行中…'
        : action === 'review'
          ? '验收中…'
          : '正在清除会话…';
  try {
    const status = await api('/api/opencode/session', { action, cwd, ...extra });
    ocBusy = false;
    applyOcStatus(status);
    showToast(
      action === 'plan'
        ? '规划完成；确认后再执行'
        : action === 'execute'
          ? '执行完成；可运行验收'
          : action === 'review'
            ? '验收完成'
            : '会话已清除'
    );
  } catch (error) {
    setSessionError('oc-session-error', error.message);
    showToast(error.message, true);
  } finally {
    ocBusy = false;
    renderOcSession();
    setTimeout(renderOcSession, 0);
  }
}

$('oc-cwd').value = ocCwd;
$('oc-cwd').addEventListener('input', () => {
  ocCwd = $('oc-cwd').value;
  localStorage.setItem('fusionOcCwd', ocCwd);
  renderOcSession();
});
$('oc-cwd').addEventListener('change', () => {
  if ($('tab-opencode').classList.contains('active')) loadOpenCode(false);
});
$('oc-task').addEventListener('input', renderOcSession);
$('oc-refresh').addEventListener('click', () => loadOpenCode(true));
$('oc-refresh-models').addEventListener('click', () => loadOpenCode(true));
$('oc-save').addEventListener('click', saveOpenCode);
$('oc-reset').addEventListener('click', () => {
  if (!oc.baseline) return;
  oc.draft = JSON.parse(oc.baseline);
  renderOcRoles();
  ocUpdateDirty();
  showToast('已还原为 Fusion 保存的 OpenCode 角色');
});
$('oc-plan').addEventListener('click', () =>
  runOcSession('plan', { task: $('oc-task').value.trim() })
);
$('oc-execute').addEventListener('click', () =>
  runOcSession('execute', { sessionId: oc.session?.id || '' })
);
$('oc-review').addEventListener('click', () =>
  runOcSession('review', { sessionId: oc.session?.id || '' })
);
$('oc-reset-session').addEventListener('click', () => runOcSession('reset'));

document.addEventListener('click', () => {
  for (const picker of ocPickers.values()) picker.close();
});

// ── Codex ───────────────────────────────────────────────────────────────────

let cx = { status: null, draft: null, baseline: '', session: null, models: [] };
let cxCwd = localStorage.getItem('fusionCxCwd') || '';
let cxBusy = false;
const cxPickers = new Map();
const cxRoleNodes = new Map();

function cxModelBySelector(selector) {
  if (!selector) return null;
  return (cx.models || []).find((model) => model.selector === selector) || null;
}

function cxRoleRaw(role) {
  const entry = cx.draft?.roles?.[role];
  if (!entry || !entry.model) return '';
  return entry.effort ? `${entry.model}#${entry.effort}` : entry.model;
}

function cxUpdateDirty() {
  if (!cx.draft) return;
  const dirty = JSON.stringify(cx.draft) !== cx.baseline;
  const hint = $('cx-dirty-hint');
  if (dirty) {
    hint.textContent = '有未保存修改';
    hint.classList.add('dirty');
    hint.classList.remove('saved');
  } else {
    hint.textContent = '已同步';
    hint.classList.remove('dirty', 'saved');
  }
  $('cx-save').disabled = !dirty || cxBusy;
  $('cx-save').textContent = dirty ? '保存到 Fusion' : '已同步';
}

function renderCxEnv() {
  const status = cx.status;
  if (!status) return;
  const connector = status.connector || {};
  $('cx-version').textContent = `Codex · ${status.version || '未检测到'}`;
  $('cx-version').className = `pill ${status.version ? 'ok' : 'err'}`;
  $('cx-env').innerHTML = [
    kvRow('可执行文件', status.executable || '未检测到', status.executable ? 'ok' : 'err'),
    kvRow('版本', status.version || '未检测到', status.version ? 'ok' : 'err'),
    kvRow('登录', status.login || '未知'),
    kvRow('配置文件', status.configPath || ''),
    kvRow('验收隔离', status.isolation || ''),
    kvRow('模型目录', `${(cx.models || []).length} 个`),
  ].join('');
  $('cx-models-count').textContent = `模型目录 · ${(cx.models || []).length}`;
  const errorCard = $('cx-error');
  const message = status.modelError || connector.error || '';
  if (message) {
    errorCard.textContent = message;
    errorCard.classList.remove('hidden');
  } else {
    errorCard.classList.add('hidden');
  }
}

function renderCxRaw(role) {
  const node = cxRoleNodes.get(role);
  if (!node) return;
  const raw = cxRoleRaw(role);
  node.raw.textContent = raw || '未设置';
  node.raw.className = `role-raw${raw ? '' : ' unset'}`;
}

function renderCxEfforts(role) {
  const node = cxRoleNodes.get(role);
  if (!node) return;
  const entry = cx.draft?.roles?.[role] || { model: '', effort: '' };
  const model = cxModelBySelector(entry.model);
  if (!entry.model) {
    node.thinkRow.innerHTML = '<span class="think-note">未选择模型时使用 Codex 默认档位。</span>';
    return;
  }
  if (!model) {
    node.thinkRow.innerHTML = '<span class="think-note">模型不在当前目录中，保存前请重新选择。</span>';
    return;
  }
  if (!model.efforts?.length) {
    node.thinkRow.innerHTML = '<span class="think-note">该模型未声明思考档，使用模型默认档。</span>';
    return;
  }
  const current = entry.effort || '';
  const pill = (value, label) =>
    `<button class="pill-btn${current === value ? ' active' : ''}" data-effort="${esc(value)}">${esc(label)}</button>`;
  node.thinkRow.innerHTML =
    '<span class="think-label">思考档</span>' +
    pill('', '默认') +
    model.efforts.map((effort) => pill(effort, effort)).join('');
  node.thinkRow.querySelectorAll('.pill-btn').forEach((button) => {
    button.addEventListener('click', () => {
      entry.effort = button.dataset.effort || '';
      renderCxEfforts(role);
      renderCxRaw(role);
      cxUpdateDirty();
    });
  });
}

function setCxRoleModel(role, selector) {
  const entry = cx.draft.roles[role] || (cx.draft.roles[role] = { model: '', effort: '' });
  entry.model = selector;
  if (!selector) {
    entry.effort = '';
  } else {
    const model = cxModelBySelector(selector);
    entry.effort = model?.defaultEffort || '';
  }
  const picker = cxPickers.get(role);
  if (picker) picker.renderValue();
  renderCxRaw(role);
  renderCxEfforts(role);
  cxUpdateDirty();
}

function mountCxPicker(host, role) {
  host.innerHTML = `
    <button type="button" class="mp-trigger">
      <span class="mp-val placeholder"></span>
      <span class="mp-caret" aria-hidden="true"></span>
    </button>
    <div class="mp-pop">
      <div class="mp-search-row">
        <input class="mp-search" type="search" placeholder="搜索模型 / 名称（空格分词）" />
        <span class="mp-count"></span>
      </div>
      <div class="mp-list"></div>
    </div>`;

  const trigger = host.querySelector('.mp-trigger');
  const valueEl = host.querySelector('.mp-val');
  const searchEl = host.querySelector('.mp-search');
  const countEl = host.querySelector('.mp-count');
  const listEl = host.querySelector('.mp-list');

  const picker = {
    role,
    host,
    renderValue() {
      const selector = cx.draft.roles[role]?.model || '';
      if (!selector) {
        valueEl.className = 'mp-val placeholder';
        valueEl.textContent = '（未设置 / 使用 Codex 默认）';
        return;
      }
      const model = cxModelBySelector(selector);
      valueEl.className = 'mp-val';
      valueEl.innerHTML = model
        ? `<span class="mp-name">${esc(model.name)}</span><span class="mp-sel">${esc(model.selector)}</span>`
        : `<span class="mp-name">${esc(selector)}</span>`;
    },
    renderList(query) {
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const models = cx.models || [];
      const filtered = terms.length
        ? models.filter((model) => {
            const haystack = `${model.selector} ${model.name} ${model.description || ''}`.toLowerCase();
            return terms.every((term) => haystack.includes(term));
          })
        : models;
      countEl.textContent = `${filtered.length} / ${models.length}`;
      if (!filtered.length) {
        listEl.innerHTML = '<div class="mp-empty">没有匹配的模型</div>';
        return;
      }
      const shown = filtered.slice(0, 300);
      listEl.innerHTML =
        '<button class="mp-item clear" data-sel=""><span class="mi-name">（未设置 / 使用 Codex 默认）</span></button>' +
        shown
          .map(
            (model) => `
          <button class="mp-item" data-sel="${esc(model.selector)}">
            <span class="mi-left">
              <span class="mi-name">${esc(model.name)}</span>
              <span class="mi-sel">${esc(model.selector)}</span>
            </span>
            <span class="mi-tag">${model.efforts?.length ? `${model.efforts.length} 档` : '默认'}</span>
          </button>`
          )
          .join('');
      listEl.querySelectorAll('.mp-item').forEach((item) => {
        item.addEventListener('click', () => {
          setCxRoleModel(role, item.dataset.sel || '');
          picker.close();
        });
      });
    },
    open() {
      for (const other of cxPickers.values()) {
        if (other !== picker) other.close();
      }
      host.classList.add('open');
      searchEl.value = '';
      picker.renderList('');
      focusModelSearch(host, searchEl);
    },
    close() {
      host.classList.remove('open');
    },
  };

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (host.classList.contains('open')) picker.close();
    else picker.open();
  });
  searchEl.addEventListener('input', () => {
    picker.renderList(searchEl.value);
    positionModelPicker(host);
  });
  host.addEventListener('click', (event) => event.stopPropagation());
  cxPickers.set(role, picker);
  picker.renderValue();
}

function renderCxRoles() {
  const host = $('cx-roles');
  if (!host) return;
  host.innerHTML = '';
  cxPickers.clear();
  cxRoleNodes.clear();
  if (!cx.draft) return;
  for (const role of cx.status?.roles || []) {
    const card = document.createElement('div');
    card.className = 'role-card';
    card.dataset.role = role.role;
    card.innerHTML = `
      <div class="role-head">
        <div>
          <div class="role-name">${esc(role.label)}<span class="role-key">${esc(role.role)}</span></div>
          <div class="role-desc">${esc(role.description)}</div>
        </div>
        <div class="role-raw unset" title="Codex ${esc(role.role)}">未设置</div>
      </div>
      <div class="mp"></div>
      <div class="think-row"></div>
      <div class="cost-line"></div>`;
    cxRoleNodes.set(role.role, {
      card,
      raw: card.querySelector('.role-raw'),
      thinkRow: card.querySelector('.think-row'),
      costLine: card.querySelector('.cost-line'),
    });
    mountCxPicker(card.querySelector('.mp'), role.role);
    renderCxRaw(role.role);
    renderCxEfforts(role.role);
    const model = cxModelBySelector(cx.draft.roles[role.role]?.model);
    card.querySelector('.cost-line').textContent = model
      ? model.description || 'Codex 模型'
      : '未选择模型';
    host.appendChild(card);
  }
}

function renderCxReview() {
  const host = $('cx-review-result');
  if (!host) return;
  const result = cx.status?.review;
  if (!result || !result.verdict) {
    host.innerHTML = '<span class="muted">尚未运行</span>';
    return;
  }
  const verdict = String(result.verdict).toLowerCase();
  const label =
    verdict === 'pass'
      ? 'PASS'
      : verdict === 'rework'
        ? 'REWORK'
        : verdict === 'skip'
          ? 'SKIP'
          : 'FAILED';
  const meta = [];
  if (result.host) meta.push(result.host);
  if (result.model) meta.push(result.model);
  if (result.effort) meta.push(`effort ${result.effort}`);
  if (result.actualModel && result.actualModel !== result.model) meta.push(`实际 ${result.actualModel}`);
  if (result.actualEffort && result.actualEffort !== result.effort) meta.push(`实际档 ${result.actualEffort}`);
  if (result.rerouted) meta.push(`重路由 ${result.rerouted}`);
  if (result.files) meta.push(`${result.files} 个文件`);
  if (result.diffChars) meta.push(`${result.diffChars} 字符`);
  if (result.durationMs) meta.push(`${(result.durationMs / 1000).toFixed(1)}s`);
  if (result.at) meta.push(new Date(result.at).toLocaleString('zh-CN', { hour12: false }));
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const summary = result.summary || '';
  host.innerHTML = `
    <div><span class="verdict ${verdict}">${label}</span> <span class="review-meta">${esc(meta.join(' · '))}</span></div>
    ${summary ? `<div class="review-summary">${esc(summary)}</div>` : ''}
    ${findings.length ? `<ul class="review-findings">${findings.slice(0, 20).map((finding) => `<li><b>${esc(finding.severity || 'info')}</b> ${esc(finding.file || '')}${finding.line ? `:${finding.line}` : ''} — ${esc(finding.message || '')}</li>`).join('')}</ul>` : ''}`;
}

function renderCxSession() {
  const session = cx.session;
  const phase = session?.phase || '';
  const pill = $('cx-session-pill');
  if (pill) {
    pill.textContent = phase === 'planned' ? '待确认' : phase === 'executed' ? '已执行' : '未开始';
    pill.className = `pill ${phase === 'planned' ? 'warn' : phase === 'executed' ? 'ok' : ''}`;
  }
  renderSessionOutput('cx-plan-output', session?.plan, '尚未开始');
  renderSessionOutput('cx-exec-output', session?.execution, '尚未执行');
  if (session?.task && !$('cx-task').value) $('cx-task').value = session.task;
  const cwd = ($('cx-cwd').value || cxCwd).trim();
  const task = $('cx-task').value.trim();
  $('cx-plan').disabled = cxBusy || !cwd || !task;
  $('cx-execute').disabled = cxBusy || !session || session.phase !== 'planned';
  $('cx-review').disabled = cxBusy || !session || session.phase !== 'executed';
  $('cx-reset-session').disabled = cxBusy || !session;
  const planMeta = session
    ? `规划 ${session.planModel || '—'}${session.planEffort ? `#${session.planEffort}` : ''}${session.planActualModel && session.planActualModel !== session.planModel ? `（实际 ${session.planActualModel}）` : ''}`
    : '';
  const execMeta = session?.executionModel
    ? `执行 ${session.executionModel}${session.executionEffort ? `#${session.executionEffort}` : ''}${session.executionActualModel && session.executionActualModel !== session.executionModel ? `（实际 ${session.executionActualModel}）` : ''}`
    : '';
  const rerouteMeta = [
    session?.planRerouted ? `规划重路由 ${session.planRerouted}` : '',
    session?.executionRerouted ? `执行重路由 ${session.executionRerouted}` : '',
  ].filter(Boolean).join(' · ');
  if (!cxBusy) {
    $('cx-session-status').textContent = session
      ? `会话 ${session.id} · ${planMeta}${execMeta ? ` · ${execMeta}` : ''}${rerouteMeta ? ` · ${rerouteMeta}` : ''}`
      : '填写工作区与任务后开始规划；规划确认前不会进入执行。';
  }
  renderCxReview();
}

function applyCxStatus(status, previousBaseline = cx.baseline) {
  cx.status = status;
  cx.models = status.models || [];
  cx.session = status.session || null;
  if (status.cwd) {
    cxCwd = status.cwd;
    localStorage.setItem('fusionCxCwd', cxCwd);
  }
  const cwdInput = $('cx-cwd');
  if (cwdInput && !cwdInput.value) cwdInput.value = cxCwd;
  updateRoleDraft(cx, status.roles || [], 'effort', previousBaseline);
  renderCxEnv();
  renderCxRoles();
  renderCxSession();
  cxUpdateDirty();
}

async function loadCodex(force = false) {
  const cwd = ($('cx-cwd')?.value || cxCwd).trim();
  try {
    const status = await api('/api/codex', { cwd, force });
    applyCxStatus(status);
  } catch (error) {
    showToast(`Codex 读取失败：${error.message}`, true);
    const card = $('cx-error');
    if (card) {
      card.textContent = error.message;
      card.classList.remove('hidden');
    }
  }
}

async function saveCodex() {
  if (!cx.draft) return;
  const submitted = JSON.stringify(cx.draft);
  $('cx-save').disabled = true;
  try {
    const status = await api('/api/codex/save', {
      cwd: ($('cx-cwd').value || cxCwd).trim(),
      roles: cx.draft.roles,
    });
    applyCxStatus(status, submitted);
    showToast('Codex 角色模型已保存');
  } catch (error) {
    showToast(error.message, true);
    cxUpdateDirty();
  }
}

async function runCxSession(action, extra = {}) {
  if (cxBusy) return;
  const cwd = ($('cx-cwd').value || cxCwd).trim();
  if (!cwd) {
    showToast('请填写工作区路径', true);
    return;
  }
  cxBusy = true;
  setSessionError('cx-session-error');
  renderCxSession();
  $('cx-session-status').textContent =
    action === 'plan'
      ? '规划中…'
      : action === 'execute'
        ? '执行中…'
        : action === 'review'
          ? '验收中…'
          : '正在清除会话…';
  try {
    const status = await api('/api/codex/session', { action, cwd, ...extra });
    cxBusy = false;
    applyCxStatus(status);
    showToast(
      action === 'plan'
        ? '规划完成；确认后再执行'
        : action === 'execute'
          ? '执行完成；可运行验收'
          : action === 'review'
            ? '验收完成'
            : '会话已清除'
    );
  } catch (error) {
    setSessionError('cx-session-error', error.message);
    showToast(error.message, true);
  } finally {
    cxBusy = false;
    renderCxSession();
    setTimeout(renderCxSession, 0);
  }
}

$('cx-cwd').value = cxCwd;
$('cx-cwd').addEventListener('input', () => {
  cxCwd = $('cx-cwd').value;
  localStorage.setItem('fusionCxCwd', cxCwd);
  renderCxSession();
});
$('cx-cwd').addEventListener('change', () => {
  if ($('tab-codex').classList.contains('active')) loadCodex(false);
});
$('cx-task').addEventListener('input', renderCxSession);
$('cx-refresh').addEventListener('click', () => loadCodex(true));
$('cx-refresh-models').addEventListener('click', () => loadCodex(true));
$('cx-save').addEventListener('click', saveCodex);
$('cx-reset').addEventListener('click', () => {
  if (!cx.baseline) return;
  cx.draft = JSON.parse(cx.baseline);
  renderCxRoles();
  cxUpdateDirty();
  showToast('已还原为 Fusion 保存的 Codex 角色');
});
$('cx-plan').addEventListener('click', () =>
  runCxSession('plan', { task: $('cx-task').value.trim() })
);
$('cx-execute').addEventListener('click', () =>
  runCxSession('execute', { sessionId: cx.session?.id || '' })
);
$('cx-review').addEventListener('click', () =>
  runCxSession('review', { sessionId: cx.session?.id || '' })
);
$('cx-reset-session').addEventListener('click', () => runCxSession('reset'));

document.addEventListener('click', () => {
  for (const picker of cxPickers.values()) picker.close();
});

// ── Overview ────────────────────────────────────────────────────────────────

function kvRow(key, value, cls = '') {
  return `<div class="kv-row"><span class="kv-key">${esc(key)}</span><span class="kv-val ${cls}">${esc(value)}</span></div>`;
}

function renderOverview() {
  const fusion = catalog.fusion || {};
  const connectors = catalog.connectors || {};
  const targets = connectors.targets || [];
  const registered = targets.filter((target) => target.connected);

  $('overview-fusion').innerHTML = [
    kvRow('Fusion 版本', fusion.version || '未检测到', fusion.version ? 'ok' : 'err'),
    kvRow('本程序', fusion.executable || ''),
    kvRow('MCP 服务名', connectors.serverName || 'fusion'),
    kvRow('Agent 目标', `${targets.length} 个`),
    kvRow('已注册', `${registered.length} 个`),
  ].join('');

  $('overview-agents').innerHTML = targets
    .map((target) =>
      kvRow(
        target.label,
        `${capabilityLabel(target)}${target.connected ? ' · 已注册' : ''}`,
        target.connected ? 'ok' : ''
      )
    )
    .join('');

  const snippet = connectors.snippets?.mcpServers || '';
  $('overview-usage').textContent = [
    '1) 直接启动控制台：',
    '   orzic-fusion.exe',
    '',
    '2) 以 MCP stdio 方式供 Agent 调用：',
    '   orzic-fusion.exe mcp',
    '',
    '3) 在目标 Agent 的 mcpServers 中加入：',
    snippet,
    '',
    '4) MCP 工具：fusion_status / fusion_models / fusion_roles_set /',
    '   fusion_save / fusion_resolve / fusion_connect / fusion_open_console',
  ].join('\n');
}

// ── State application ───────────────────────────────────────────────────────

function buildDraft(omp) {
  return {
    roles: Object.fromEntries(
      (omp.roles || []).map((role) => [
        role.role,
        { model: role.model || '', thinking: role.thinking || '' },
      ])
    ),
    flags: { ...(omp.flags || {}) },
    defaultThinkingLevel: omp.defaultThinkingLevel || 'high',
  };
}

function renderOmpEnv(omp) {
  const pendingVersion = !!omp.versionPending && !omp.version;
  const versionPill = $('omp-version');
  versionPill.textContent = `OMP · ${omp.version || (pendingVersion ? '读取中…' : '未检测到')}`;
  versionPill.className = `pill ${omp.version ? 'ok' : 'err'}`;
  $('omp-env').innerHTML = [
    kvRow('可执行文件', omp.executable || '未检测到', omp.executable ? 'ok' : 'err'),
    kvRow('版本', omp.version || (pendingVersion ? '读取中…' : '未检测到'), omp.version ? 'ok' : pendingVersion ? '' : 'err'),
    kvRow('Agent 目录', omp.agentDir || ''),
    kvRow('配置文件', omp.configPath || ''),
  ].join('');
  updateModelsCount();

  const errorCard = $('omp-error');
  if (omp.error) {
    errorCard.textContent = `OMP 读取失败：${omp.error}`;
    errorCard.classList.remove('hidden');
  } else {
    errorCard.classList.add('hidden');
  }

  if (!ompZh.data && !ompZh.loading && !ompZh.busy) loadOmpZh();
}

// ── OMP interface localization ────────────────────────────────────────────

const ompZh = { data: null, error: '', busy: false, loading: false };

function renderOmpZh() {
  const pill = $('omp-zh-pill');
  const message = $('omp-zh-msg');
  const button = $('btn-omp-zh');
  const details = $('omp-zh-gaps');
  details.hidden = true;

  if (ompZh.busy) {
    pill.textContent = '应用中…';
    pill.className = 'pill muted-pill';
    message.textContent = '正在应用汉化补丁…';
    message.className = 'hint';
    button.disabled = true;
    return;
  }

  button.disabled = ompZh.loading;
  const data = ompZh.data;
  const counts = data?.strict;
  const settings = data?.settings;
  const unmatched = [...(data?.unmatched || []), ...(settings?.unmatched || [])];
  const partial = settings?.partial || [];
  const full = counts && settings && counts.strict === counts.strictTotal &&
    counts.soft === counts.softTotal && settings.translated === settings.total && !unmatched.length;
  if (ompZh.loading) {
    pill.textContent = '检测中…';
    pill.className = 'pill muted-pill';
  } else if (ompZh.error) {
    pill.textContent = '待处理';
    pill.className = 'pill err';
  } else {
    pill.textContent = full ? (partial.length ? '部分选项保留原文' : '已汉化') :
      data?.pending ? '待恢复' : '部分汉化';
    pill.className = `pill ${full ? 'ok' : 'err'}`;
  }

  if (ompZh.error) {
    message.textContent = ompZh.error;
    message.className = 'hint zh-bad';
    return;
  }
  if (!counts || !settings) {
    message.textContent = '正在读取补丁状态…';
    message.className = 'hint';
    return;
  }
  message.textContent = `顾问卡片 ${counts.strict}/${counts.strictTotal} · 命令与状态 ${counts.soft}/${counts.softTotal} · 设置 ${settings.translated}/${settings.total}` +
    (unmatched.length ? ` · ${unmatched.length} 条未匹配` : '') +
    (partial.length ? ` · ${partial.length} 项含原文选项` : '');
  details.hidden = !unmatched.length && !partial.length;
  $('omp-zh-unmatched').textContent = unmatched.length ? `未匹配：${unmatched.join('、')}` : '';
  $('omp-zh-partial').textContent = partial.length ? `包含原文名称或动态选项：${partial.join('、')}` : '';
  message.className = 'hint';
}

async function loadOmpZh() {
  if (ompZh.loading || ompZh.busy) return;
  ompZh.loading = true;
  renderOmpZh();
  try {
    ompZh.data = await api('/api/omp/advisor-zh');
    const result = ompZh.data;
    ompZh.error = !result.strict ? result.message || '无法读取汉化状态' : '';
  } catch (error) {
    ompZh.error = error.message;
  } finally {
    ompZh.loading = false;
    renderOmpZh();
  }
}

$('btn-omp-zh').addEventListener('click', async () => {
  if (ompZh.busy) return;
  ompZh.busy = true;
  ompZh.error = '';
  renderOmpZh();
  try {
    const result = await api('/api/omp/advisor-zh', {});
    ompZh.data = result;
    if (result.ok) showToast(result.message || '已恢复 OMP 汉化');
    else ompZh.error = result.message || '应用失败';
  } catch (error) {
    ompZh.error = error.message;
  } finally {
    ompZh.busy = false;
    renderOmpZh();
  }
});

const ompBackupPanel = $('omp-backup-panel');
const ompBackupPath = $('omp-backup-path');
const ompBackupMessage = $('omp-backup-msg');
const ompBackupButtons = [$('btn-omp-backup'), $('btn-omp-restore')];

function setOmpBackupBusy(busy) {
  ompBackupPath.disabled = busy;
  ompBackupButtons.forEach((button) => { button.disabled = busy; });
}

ompBackupPanel.addEventListener('toggle', async () => {
  if (!ompBackupPanel.open || ompBackupPath.value || ompBackupPath.disabled) return;
  setOmpBackupBusy(true);
  try {
    const result = await api('/api/omp/backup');
    ompBackupPath.value = result.path;
    ompBackupMessage.textContent = '';
  } catch (error) {
    ompBackupMessage.textContent = error.message;
  } finally {
    setOmpBackupBusy(false);
  }
});

async function runOmpBackup(restore) {
  if (restore && draft && JSON.stringify(draft) !== baseline) {
    ompBackupMessage.textContent = '请先保存或还原当前表单，再恢复备份。';
    return;
  }
  if (restore && !window.confirm('将备份中的设置合并到当前 OMP 配置，并在本机保留回退副本。请先关闭正在使用此配置档的 OMP 会话。继续恢复？')) return;
  setOmpBackupBusy(true);
  ompBackupMessage.textContent = restore ? '正在恢复…' : '正在读取当前设置…';
  try {
    const result = await api(restore ? '/api/omp/restore' : '/api/omp/backup', { path: ompBackupPath.value.trim() });
    const count = `${result.settings} 项设置、${result.providers} 个模型服务商、${result.themes} 个主题`;
    if (restore) {
      ompBackupMessage.textContent = result.changed ? `已恢复 ${count}。回退副本：${result.rollbackPath}` : '当前设置已与备份一致。';
      if (result.changed) await loadState(true);
    } else {
      ompBackupPath.value = result.path;
      ompBackupMessage.textContent = `已备份 ${count}。再次使用此路径可更新备份。`;
    }
  } catch (error) {
    ompBackupMessage.textContent = error.message;
  } finally {
    setOmpBackupBusy(false);
  }
}

ompBackupButtons[0].addEventListener('click', () => runOmpBackup(false));
ompBackupButtons[1].addEventListener('click', () => runOmpBackup(true));

function applyExtras(state) {
  if (state.acceptance) {
    app.acceptance = { ...(app.acceptance || {}), ...state.acceptance };
    if (!reviewCwd && state.acceptance.cwd) reviewCwd = state.acceptance.cwd;
    syncReviewAuto();
    renderReviewResult();
  }
  if (state.connectors) {
    catalog.connectors = state.connectors;
    renderAgents();
    renderActiveMcp();
    renderSnippet();
    renderOverview();
  }
}

function applyState(state, { merge = false } = {}) {
  if (!state || !state.omp) return;
  if (!merge) {
    app.omp = state.omp;
    if (Array.isArray(state.models)) app.models = state.models;
    renderOmpEnv(state.omp);
    draft = buildDraft(state.omp);
    baseline = JSON.stringify(draft);
    draftTouched = false;
    renderFlags();
    renderRoles();
    updateDirty();
  } else {
    app.omp = { ...(app.omp || {}), ...state.omp };
    if (Array.isArray(state.models)) app.models = state.models;
    renderOmpEnv(app.omp);
    const dirty = draft && JSON.stringify(draft) !== baseline;
    if (!dirty) {
      draft = buildDraft(app.omp);
      baseline = JSON.stringify(draft);
      draftTouched = false;
      renderFlags();
      renderRoles();
    }
    updateDirty();
  }
  applyExtras(state);
}

// Fast paint from cached config, then the full status (model directory and
// version) in the background. Both share one in-flight fast request.
function fetchOmpFast(force = false) {
  if (!force && ompPrefetch) return ompPrefetch;
  const request = api(`/api/omp/status?fast=1${force ? '&force=1' : ''}`).finally(() => {
    if (ompPrefetch === request) ompPrefetch = null;
  });
  if (!force) ompPrefetch = request;
  return request;
}

async function loadState(force = false) {
  lastSavedAt = '';
  try {
    applyState(await fetchOmpFast(force), { merge: Boolean(app.omp) });
  } catch (error) {
    ompPrefetch = null;
    showToast(`加载失败：${error.message}`, true);
  }
  try {
    applyState(await api(`/api/omp/status${force ? '?force=1' : ''}`), { merge: true });
  } catch (error) {
    showToast(`完整状态读取失败：${error.message}`, true);
  }
}

// ── Actions ─────────────────────────────────────────────────────────────────

$('btn-refresh').addEventListener('click', async () => {
  await loadCatalog();
  if (currentAgent === 'omp') await loadState(true);
  if (currentAgent === 'opencode') await loadOpenCode(true);
  if (currentAgent === 'codex') await loadCodex(true);
  showToast('状态已刷新');
});

$('btn-refresh-models').addEventListener('click', async () => {
  const button = $('btn-refresh-models');
  button.disabled = true;
  try {
    const data = await api('/api/models?force=1');
    app.models = data.models || [];
    updateModelsCount();
    renderRoles();
    renderOverview();
    showToast(`模型目录已刷新 · ${app.models.length} 个`);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('btn-reset').addEventListener('click', () => {
  if (!baseline) return;
  lastSavedAt = '';
  draft = JSON.parse(baseline);
  draftTouched = false;
  renderFlags();
  renderRoles();
  updateDirty();
  showToast('已还原为磁盘配置');
});

$('btn-save').addEventListener('click', async () => {
  $('btn-save').disabled = true;
  try {
    const state = await api('/api/save', {
      roles: draft.roles,
      flags: draft.flags,
      defaultThinkingLevel: draft.defaultThinkingLevel,
    });
    lastSavedAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    applyState(state);
    showToast(`已保存到 OMP · ${lastSavedAt}`);
  } catch (error) {
    showToast(error.message, true);
    updateDirty();
  }
});

$('btn-shutdown').addEventListener('click', async () => {
  try {
    await api('/api/shutdown', {});
  } catch {
    /* server may close the socket first */
  }
  window.close();
  setTimeout(() => showToast('服务已停止，可关闭此页面'), 400);
});

window.addEventListener('beforeunload', () => {
  if (TOKEN) {
    navigator.sendBeacon(`/api/closing?token=${encodeURIComponent(TOKEN)}`);
  }
});

setInterval(() => {
  api('/api/heartbeat', {}).catch(() => {});
}, 5000);

setInterval(() => {
  if (currentAgent) loadMemory();
}, 5000);

loadCatalog();

// Warm the cached config while the directory is on screen so the first OMP
// open does not wait for `omp config list`.
setTimeout(() => {
  if (!app.omp) fetchOmpFast().catch(() => {});
}, 250);
