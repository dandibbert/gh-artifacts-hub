const IGNORE_PRESETS = [
  { id: 'amd64', label: '忽略 AMD64 / x86_64', patterns: ['amd64', 'x86_64', 'x64'] },
  { id: 'arm64', label: '忽略 ARM64 / aarch64', patterns: ['arm64', 'aarch64'] },
  { id: '32bit', label: '忽略 32位 (386/armv7)', patterns: ['i386', 'i686', '386', 'armv6', 'armv7', 'arm32'] },
  { id: 'windows', label: '忽略 Windows', patterns: ['windows', 'win32', 'win64', '.exe', '.msi'] },
  { id: 'macos', label: '忽略 macOS', patterns: ['darwin', 'macos', 'osx', '.dmg', '.pkg'] },
  { id: 'linux', label: '忽略 Linux', patterns: ['linux', '.deb', '.rpm', '.appimage'] },
  { id: 'debug', label: '忽略调试/校验/源码', patterns: ['debug', 'symbols', 'dsym', 'checksum', 'source'] },
  {
    id: 'ci-reports',
    label: '忽略 CI / 验证 / 测试报告',
    patterns: [
      '/^ci-/i',
      'msrv',
      'lifecycle',
      'verification',
      'validation',
      'coverage',
      'report',
      'logs',
      'playwright',
      'vitest',
      'junit',
      'test-results',
    ],
  },
];

const COMPOUND_EXTS = ['.tar.gz', '.tar.xz', '.tar.bz2', '.tar.zst', '.dsym.zip', '.app.tar.gz'];
const NON_BINARY_NAMES = new Set([
  'license', 'readme', 'changelog', 'notice', 'authors',
  'checksums', 'sha256sums', 'sha512sums', 'md5sums', 'manifest',
]);

const state = {
  items: [],
  repos: [],
  meta: null,
  settings: null,
  stats: { total: 0, visible: 0, ignored: 0 },
  ui: {
    search: '',
    kind: 'all',
    repo: '',
    showIgnored: false,
    syncing: false,
    nextBatchOffset: 20,
  },
};

const $ = (id) => document.getElementById(id);

// ---------- Theme ----------

function initTheme() {
  const saved = localStorage.getItem('ghhub_theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
}

function toggleTheme() {
  const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('ghhub_theme', next);
}

// ---------- Formatting Helpers ----------

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val < 10 && idx > 0 ? val.toFixed(2) : val.toFixed(1)} ${units[idx]}`;
}

function formatLocalDayKey(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未知日期';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatDayHeading(dayKey) {
  const today = formatLocalDayKey(new Date().toISOString());
  const yesterday = formatLocalDayKey(new Date(Date.now() - 86400_000).toISOString());
  if (dayKey === today) return `今天 · ${dayKey}`;
  if (dayKey === yesterday) return `昨天 · ${dayKey}`;
  return dayKey;
}

function formatClock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatFullTimestamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatRelativeTime(iso) {
  if (!iso) return '从未同步';
  const diffSec = Math.floor((Date.now() - Date.parse(iso)) / 1000);
  if (Number.isNaN(diffSec)) return '未知';
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function formatExpiry(expiresAt, expired) {
  if (expired) return '已过期';
  if (!expiresAt) return '';
  const remainMs = Date.parse(expiresAt) - Date.now();
  if (Number.isNaN(remainMs)) return '';
  if (remainMs <= 0) return '已过期';
  const days = Math.ceil(remainMs / 86400_000);
  if (days <= 3) return `即将过期 (${days}天)`;
  return `${days}天后过期`;
}

function parseListInput(text) {
  const seen = new Set();
  const out = [];
  for (const part of String(text || '').split(/[\n,，]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function buildDownloadUrl(item) {
  const params = new URLSearchParams({
    kind: item.kind,
    owner: item.owner,
    repo: item.repo,
  });
  if (item.kind === 'actions') {
    params.set('artifactId', String(item.artifactId));
  } else {
    params.set('releaseId', String(item.releaseDatabaseId));
    params.set('assetName', item.name);
  }
  return `/api/download?${params.toString()}`;
}

// ---------- Client-side Live Rule Preview (mirrors src/filters.ts) ----------

function extractExtClient(name) {
  const lower = name.trim().toLowerCase();
  for (const c of COMPOUND_EXTS) {
    if (lower.endsWith(c)) return c;
  }
  const idx = lower.lastIndexOf('.');
  if (idx <= 0 || idx === lower.length - 1) return '';
  return lower.slice(idx);
}

function compilePatternClient(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') && trimmed.length > 2) {
    const last = trimmed.lastIndexOf('/');
    if (last > 0) {
      try {
        const re = new RegExp(trimmed.slice(1, last), (trimmed.slice(last + 1) || 'i').replace(/g/g, ''));
        return (txt) => re.test(txt);
      } catch {
        // fallback to substring
      }
    }
  }
  const needle = trimmed.toLowerCase();
  return (txt) => txt.toLowerCase().includes(needle);
}

function testFilterLocally(item, filter) {
  if (filter.ignoreExpired && item.expired) return false;
  if (filter.ignoreDrafts && item.isDraft) return false;
  if (filter.ignorePrereleases && item.isPrerelease) return false;

  if (filter.ignoreRepos.length > 0) {
    const fullLower = item.fullName.toLowerCase();
    const repoLower = item.repo.toLowerCase();
    if (filter.ignoreRepos.some((r) => r.toLowerCase() === fullLower || r.toLowerCase() === repoLower)) {
      return false;
    }
  }

  const ext = extractExtClient(item.name);
  const lowerName = item.name.toLowerCase();
  const normExt = (e) => {
    const t = e.trim().toLowerCase();
    return t ? (t.startsWith('.') ? t : `.${t}`) : '';
  };

  if (filter.ignoreExtensions.length > 0 && ext) {
    const badExts = filter.ignoreExtensions.map(normExt).filter(Boolean);
    if (badExts.includes(ext) || badExts.some((b) => lowerName.endsWith(b))) {
      return false;
    }
  }

  if (filter.onlyExecutablesAndArchives) {
    const allowed = filter.allowedExtensions.map(normExt).filter(Boolean);
    if (item.kind === 'release') {
      if (ext) {
        if (!allowed.includes(ext) && !allowed.some((ok) => lowerName.endsWith(ok))) {
          return false;
        }
      } else if (NON_BINARY_NAMES.has(lowerName.trim())) {
        return false;
      }
    } else if (allowed.length > 0 && !allowed.includes('.zip')) {
      const matchedAllowed =
        Boolean(ext) && (allowed.includes(ext) || allowed.some((ok) => lowerName.endsWith(ok)));
      if (!matchedAllowed) {
        return false;
      }
    }
  }

  if (
    item.kind === 'actions' &&
    (filter.minActionsSizeKB || 0) > 0 &&
    item.sizeBytes < filter.minActionsSizeKB * 1024
  ) {
    return false;
  }

  for (const pat of filter.ignorePatterns) {
    const fn = compilePatternClient(pat);
    if (fn && fn(item.name)) return false;
  }

  const incFns = filter.includePatterns.map(compilePatternClient).filter(Boolean);
  if (incFns.length > 0) {
    const target = `${item.name} ${item.ref || ''} ${item.title || ''}`;
    if (!incFns.some((fn) => fn(target))) return false;
  }

  return true;
}

// ---------- API Client ----------

async function apiFetch(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });

  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    showLoginView();
    throw new Error('登录已过期，请重新输入密码');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function showBanner(message, isError = false) {
  const el = $('toast-banner');
  if (!message) {
    el.classList.add('hidden');
    return;
  }
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
}

// ---------- Views ----------

function showLoginView(hintText) {
  $('app-view').classList.add('hidden');
  $('login-view').classList.remove('hidden');
  if (hintText) {
    $('login-error').textContent = hintText;
    $('login-error').classList.remove('hidden');
  }
  setTimeout(() => $('login-password').focus(), 50);
}

function showAppView() {
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
}

async function loadArtifacts() {
  const data = await apiFetch('/api/artifacts');
  state.items = data.items || [];
  state.repos = data.repos || [];
  state.meta = data.meta || null;
  state.settings = data.settings || null;
  state.stats = data.stats || { total: 0, visible: 0, ignored: 0 };

  renderHeaderMeta();
  renderRepoSelect();
  renderActiveRulesBar();
  renderTimeline();
}

function renderHeaderMeta() {
  const el = $('sync-status-text');
  const meta = state.meta;
  if (!meta || !meta.lastSyncAt) {
    el.textContent = '尚未同步 · 点击右侧「立即同步」拉取最近活跃仓库';
  } else {
    const modeLabel =
      meta.lastSyncMode === 'cron'
        ? '早间定时'
        : meta.lastSyncMode === 'batch'
          ? '分批补扫'
          : '手动同步';
    const parts = [
      `${modeLabel} ${formatRelativeTime(meta.lastSyncAt)}`,
      `已缓存 ${state.repos.length} 仓`,
      `展示 ${state.stats.visible} / ${state.stats.total}`,
    ];
    el.textContent = parts.join(' · ');
    el.title = `上次同步：${formatFullTimestamp(meta.lastSyncAt)}`;
  }

  $('ignored-count-badge').textContent = String(state.stats.ignored);

  const maxRepos = state.settings?.sync?.maxReposPerSync ?? 20;
  $('btn-sync-label').textContent = state.ui.syncing ? '同步中...' : `同步近期 ${maxRepos} 仓`;
}

function renderRepoSelect() {
  const select = $('repo-select');
  const current = state.ui.repo;
  const counts = new Map();

  for (const item of state.items) {
    if (!state.ui.showIgnored && item.ignored) continue;
    counts.set(item.fullName, (counts.get(item.fullName) || 0) + 1);
  }

  const repoNames = Array.from(
    new Set([...state.repos.map((r) => r.fullName), ...counts.keys()])
  ).sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0));

  const options = ['<option value="">全部仓库</option>'];
  for (const fullName of repoNames) {
    const count = counts.get(fullName) || 0;
    const shortName = fullName.includes('/') ? fullName.split('/')[1] : fullName;
    const selected = fullName === current ? ' selected' : '';
    options.push(
      `<option value="${escapeHtml(fullName)}"${selected}>${escapeHtml(shortName)} (${count})</option>`
    );
  }
  select.innerHTML = options.join('');
}

function renderActiveRulesBar() {
  const bar = $('active-rules-bar');
  const filter = state.settings?.filter;
  if (!filter) {
    bar.classList.add('hidden');
    return;
  }

  const pills = [];
  if (filter.onlyExecutablesAndArchives) {
    pills.push('仅可执行/安装包/压缩包');
  }
  if (filter.minActionsSizeKB > 0) {
    const sizeLabel =
      filter.minActionsSizeKB >= 1024 && filter.minActionsSizeKB % 1024 === 0
        ? `${filter.minActionsSizeKB / 1024} MB`
        : `${filter.minActionsSizeKB} KB`;
    pills.push(`Actions ≥ ${sizeLabel}`);
  }
  if (filter.ignorePatterns.length > 0) {
    pills.push(`忽略词: ${filter.ignorePatterns.slice(0, 5).join(', ')}${filter.ignorePatterns.length > 5 ? '…' : ''}`);
  }
  if (filter.includePatterns.length > 0) {
    pills.push(`必含: ${filter.includePatterns.join(', ')}`);
  }
  if (filter.ignoreRepos.length > 0) {
    pills.push(`忽略仓库: ${filter.ignoreRepos.length} 个`);
  }

  if (pills.length === 0) {
    bar.classList.add('hidden');
    return;
  }

  bar.innerHTML = `
    <span>已启用过滤：</span>
    ${pills.map((p) => `<span class="rule-pill">${escapeHtml(p)}</span>`).join('')}
    <button type="button" class="rules-bar-link" id="btn-inline-edit-rules">调整规则</button>
  `;
  bar.classList.remove('hidden');
  $('btn-inline-edit-rules')?.addEventListener('click', openSettingsModal);
}

function renderTimeline() {
  const container = $('timeline-container');
  const query = state.ui.search.trim().toLowerCase();

  const filtered = state.items.filter((item) => {
    if (!state.ui.showIgnored && item.ignored) return false;
    if (state.ui.kind !== 'all' && item.kind !== state.ui.kind) return false;
    if (state.ui.repo && item.fullName !== state.ui.repo) return false;
    if (query) {
      const hay = `${item.name} ${item.fullName} ${item.ref || ''} ${item.title || ''} ${(item.tags || []).join(' ')}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (state.items.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h2 class="empty-title">还没有缓存的构建产物</h2>
        <p class="empty-desc">点击下方按钮立即拉取你账号下最近活跃仓库的 Release 资产与 Actions 构建产物。每天早上 08:00 也会自动增量同步。</p>
        <button type="button" class="btn btn-primary" id="btn-empty-sync">立即同步最近活跃仓库</button>
      </div>
    `;
    $('btn-empty-sync')?.addEventListener('click', () => triggerSync('manual'));
    return;
  }

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h2 class="empty-title">没有符合当前条件的产物</h2>
        <p class="empty-desc">当前共缓存 ${state.stats.total} 个产物（其中 ${state.stats.ignored} 个被过滤规则隐藏）。你可以放宽搜索条件、勾选「显示已忽略」，或在规则设置中调整过滤项。</p>
      </div>
    `;
    return;
  }

  // 按本地日期分组
  const groups = new Map();
  for (const item of filtered) {
    const dayKey = formatLocalDayKey(item.createdAt);
    if (!groups.has(dayKey)) groups.set(dayKey, []);
    groups.get(dayKey).push(item);
  }

  const sectionsHtml = [];
  for (const [dayKey, dayItems] of groups.entries()) {
    const rowsHtml = dayItems.map((item) => {
      const isActions = item.kind === 'actions';
      const kindBadge = isActions
        ? '<span class="kind-badge kind-actions">Actions</span>'
        : '<span class="kind-badge kind-release">Release</span>';

      const platformTags = (item.tags || [])
        .map((t) => `<span class="meta-tag">${escapeHtml(t)}</span>`)
        .join('');

      const preTag = item.isPrerelease ? '<span class="meta-tag warn">Pre</span>' : '';
      const draftTag = item.isDraft ? '<span class="meta-tag warn">Draft</span>' : '';
      const ignoredTag =
        item.ignored && item.ignoreReason
          ? `<span class="meta-tag ignored-reason">${escapeHtml(item.ignoreReason)}</span>`
          : '';

      const expiryText = isActions ? formatExpiry(item.expiresAt, item.expired) : '';
      const repoBadge = `${item.repoPrivate ? '🔒 ' : ''}${item.repoFork ? '⑂ ' : ''}${item.fullName}`;
      const refText = item.ref ? `${item.ref}${item.commitSha ? ` @ ${item.commitSha}` : ''}` : '';

      const downloadDisabled = item.expired
        ? `<button type="button" class="btn btn-secondary download-btn" disabled>已过期</button>`
        : `<a class="btn btn-primary download-btn" href="${escapeHtml(buildDownloadUrl(item))}">下载</a>`;

      return `
        <article class="artifact-row${item.ignored ? ' is-ignored' : ''}">
          <div class="artifact-main">
            <div class="artifact-top">
              ${kindBadge}
              <span class="artifact-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
              ${platformTags}${preTag}${draftTag}${ignoredTag}
            </div>
            <div class="artifact-sub">
              <a class="repo-link" href="${escapeHtml(item.repoUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(repoBadge)}</a>
              ${refText ? `<span class="sub-mono">${escapeHtml(refText)}</span>` : ''}
              <span class="sub-mono">${escapeHtml(formatBytes(item.sizeBytes))}</span>
              ${expiryText ? `<span class="sub-mono">${escapeHtml(expiryText)}</span>` : ''}
            </div>
          </div>
          <div class="artifact-right">
            <div class="time-col" title="${escapeHtml(formatFullTimestamp(item.createdAt))}">
              <div class="time-main">${escapeHtml(formatClock(item.createdAt))}</div>
              <div class="time-sub">${escapeHtml(formatRelativeTime(item.createdAt))}</div>
            </div>
            <a class="btn btn-icon" href="${escapeHtml(item.htmlUrl)}" target="_blank" rel="noopener noreferrer" title="在 GitHub 中查看详情" aria-label="在 GitHub 中查看详情">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
                <polyline points="15 3 21 3 21 9"/>
                <line x1="10" y1="14" x2="21" y2="3"/>
              </svg>
            </a>
            ${downloadDisabled}
          </div>
        </article>
      `;
    });

    sectionsHtml.push(`
      <section class="day-section">
        <div class="day-header">
          <h2 class="day-title">${escapeHtml(formatDayHeading(dayKey))}</h2>
          <span class="day-count">${dayItems.length} 项</span>
        </div>
        <div class="artifact-list">${rowsHtml.join('')}</div>
      </section>
    `);
  }

  container.innerHTML = sectionsHtml.join('');
}

// ---------- Sync ----------

async function triggerSync(mode = 'manual', offset = 0) {
  if (state.ui.syncing) return;
  state.ui.syncing = true;
  const syncBtn = $('btn-sync');
  syncBtn.disabled = true;
  syncBtn.querySelector('.icon-sync')?.classList.add('spinning');
  renderHeaderMeta();
  showBanner(mode === 'batch' ? `正在分批补扫第 ${offset + 1} 起仓库...` : '正在从 GitHub 同步近期活跃仓库...');

  try {
    const res = await apiFetch('/api/sync', {
      method: 'POST',
      body: JSON.stringify({ mode, offset }),
    });
    if (mode === 'batch') {
      state.ui.nextBatchOffset = res.hasMoreRepos ? res.nextOffset : 0;
    } else {
      state.ui.nextBatchOffset = res.nextOffset || (state.settings?.sync?.maxReposPerSync ?? 20);
    }
    await loadArtifacts();
    showBanner(`同步完成：扫描 ${res.syncedRepoCount} 个仓库，拉取 ${res.fetchedItemCount} 个产物。`);
    setTimeout(() => showBanner(''), 4500);
  } catch (err) {
    showBanner(err.message || '同步失败', true);
  } finally {
    state.ui.syncing = false;
    syncBtn.disabled = false;
    syncBtn.querySelector('.icon-sync')?.classList.remove('spinning');
    renderHeaderMeta();
    updateBatchInfoText();
  }
}

// ---------- Settings Modal ----------

function readDraftSettingsFromModal() {
  return {
    filter: {
      onlyExecutablesAndArchives: $('cfg-only-exec').checked,
      minActionsSizeKB: $('cfg-min-actions-size-enabled').checked
        ? (() => {
            const val = Math.round(Number($('cfg-min-actions-size-kb').value));
            return Number.isFinite(val) && val > 0 ? val : 1024;
          })()
        : 0,
      allowedExtensions: parseListInput($('cfg-allowed-ext').value),
      ignoreExtensions: parseListInput($('cfg-ignore-ext').value),
      ignorePatterns: parseListInput($('cfg-ignore-patterns').value),
      includePatterns: parseListInput($('cfg-include-patterns').value),
      ignoreRepos: parseListInput($('cfg-ignore-repos').value),
      ignoreExpired: $('cfg-ignore-expired').checked,
      ignoreDrafts: $('cfg-ignore-drafts').checked,
      ignorePrereleases: $('cfg-ignore-prereleases').checked,
    },
    sync: {
      includeForks: $('cfg-include-forks').checked,
      ignoreArchived: $('cfg-ignore-archived').checked,
      cronOnlyActiveRecently: $('cfg-cron-recent').checked,
      maxReposPerSync: Number($('cfg-max-repos').value) || 20,
      cronActiveWindowHours: Number($('cfg-cron-hours').value) || 24,
      releasesPerRepo: Number($('cfg-releases-per-repo').value) || 5,
      artifactsPerRepo: Number($('cfg-artifacts-per-repo').value) || 25,
      pinnedReleases: parseListInput($('cfg-pinned-releases').value),
    },
  };
}

function renderPresetChips() {
  const container = $('preset-chips');
  const currentPatterns = new Set(
    parseListInput($('cfg-ignore-patterns').value).map((p) => p.toLowerCase())
  );

  container.innerHTML = IGNORE_PRESETS.map((preset) => {
    const active = preset.patterns.every((p) => currentPatterns.has(p.toLowerCase()));
    return `<button type="button" class="preset-chip${active ? ' active' : ''}" data-preset="${preset.id}">${active ? '✓ ' : '+ '}${escapeHtml(preset.label)}</button>`;
  }).join('');

  container.querySelectorAll('.preset-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = IGNORE_PRESETS.find((p) => p.id === btn.dataset.preset);
      if (!preset) return;
      const list = parseListInput($('cfg-ignore-patterns').value);
      const lowerSet = new Set(list.map((p) => p.toLowerCase()));
      const allPresent = preset.patterns.every((p) => lowerSet.has(p.toLowerCase()));

      let next;
      if (allPresent) {
        const removeSet = new Set(preset.patterns.map((p) => p.toLowerCase()));
        next = list.filter((item) => !removeSet.has(item.toLowerCase()));
      } else {
        next = [...list];
        for (const p of preset.patterns) {
          if (!lowerSet.has(p.toLowerCase())) next.push(p);
        }
      }
      $('cfg-ignore-patterns').value = next.join(', ');
      renderPresetChips();
      updateLivePreview();
    });
  });
}

function updateLivePreview() {
  const preview = $('filter-live-preview');
  const draft = readDraftSettingsFromModal();
  $('allowed-ext-wrap').classList.toggle('hidden', !draft.filter.onlyExecutablesAndArchives);
  $('min-actions-size-wrap').classList.toggle('hidden', !$('cfg-min-actions-size-enabled').checked);

  if (state.items.length === 0) {
    preview.innerHTML = '<span>同步数据后可在此实时预览过滤效果</span>';
    return;
  }

  let visible = 0;
  for (const item of state.items) {
    if (testFilterLocally(item, draft.filter)) visible++;
  }
  const ignored = state.items.length - visible;
  preview.innerHTML = `
    <span>实时规则预览（基于当前已缓存的 <strong>${state.items.length}</strong> 个产物）</span>
    <span>保留 <strong>${visible}</strong> · 忽略 <strong>${ignored}</strong></span>
  `;
}

function updateBatchInfoText() {
  const el = $('batch-sync-info');
  if (!el) return;
  const cachedCount = state.repos.length;
  const totalKnown = state.meta?.totalKnownRepos ?? 0;
  const step = state.settings?.sync?.maxReposPerSync ?? 20;
  el.textContent = `当前已缓存 ${cachedCount} 个仓库（账号已知约 ${totalKnown} 个符合条件的仓库）。下一批将从第 ${state.ui.nextBatchOffset + 1} 个起拉取 ${step} 个。`;
}

function populateModal(settings) {
  const { filter, sync } = settings;
  $('cfg-only-exec').checked = Boolean(filter.onlyExecutablesAndArchives);
  const minKB = Number(filter.minActionsSizeKB) || 0;
  $('cfg-min-actions-size-enabled').checked = minKB > 0;
  $('cfg-min-actions-size-kb').value = String(minKB > 0 ? minKB : 1024);
  $('cfg-allowed-ext').value = (filter.allowedExtensions || []).join(', ');
  $('cfg-ignore-ext').value = (filter.ignoreExtensions || []).join(', ');
  $('cfg-ignore-patterns').value = (filter.ignorePatterns || []).join(', ');
  $('cfg-include-patterns').value = (filter.includePatterns || []).join(', ');
  $('cfg-ignore-repos').value = (filter.ignoreRepos || []).join(', ');
  $('cfg-ignore-expired').checked = Boolean(filter.ignoreExpired);
  $('cfg-ignore-drafts').checked = Boolean(filter.ignoreDrafts);
  $('cfg-ignore-prereleases').checked = Boolean(filter.ignorePrereleases);

  $('cfg-include-forks').checked = Boolean(sync.includeForks);
  $('cfg-ignore-archived').checked = Boolean(sync.ignoreArchived);
  $('cfg-cron-recent').checked = Boolean(sync.cronOnlyActiveRecently);
  $('cfg-max-repos').value = String(sync.maxReposPerSync ?? 20);
  $('cfg-cron-hours').value = String(sync.cronActiveWindowHours ?? 24);
  $('cfg-releases-per-repo').value = String(sync.releasesPerRepo ?? 5);
  $('cfg-artifacts-per-repo').value = String(sync.artifactsPerRepo ?? 25);
  $('cfg-pinned-releases').value = (sync.pinnedReleases || []).join('\n');

  renderPresetChips();
  updateLivePreview();
  updateBatchInfoText();
}

function openSettingsModal() {
  if (!state.settings) return;
  populateModal(state.settings);
  $('settings-modal').classList.remove('hidden');
}

function closeSettingsModal() {
  $('settings-modal').classList.add('hidden');
}

// ---------- Event Wiring ----------

function bindEvents() {
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pwd = $('login-password').value;
    const submitBtn = $('login-submit');
    const errEl = $('login-error');
    errEl.classList.add('hidden');
    submitBtn.disabled = true;

    try {
      await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ password: pwd }),
      });
      $('login-password').value = '';
      showAppView();
      await loadArtifacts();
    } catch (err) {
      errEl.textContent = err.message || '登录失败';
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  $('btn-logout').addEventListener('click', async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    showLoginView();
  });

  $('btn-theme').addEventListener('click', toggleTheme);
  $('btn-sync').addEventListener('click', () => triggerSync('manual', 0));
  $('btn-settings').addEventListener('click', openSettingsModal);
  $('btn-close-settings').addEventListener('click', closeSettingsModal);
  $('btn-cancel-settings').addEventListener('click', closeSettingsModal);

  $('settings-modal').addEventListener('click', (e) => {
    if (e.target === $('settings-modal')) closeSettingsModal();
  });

  document.querySelectorAll('.modal-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.tab;
      document.querySelectorAll('.modal-tab').forEach((t) => {
        const active = t.dataset.tab === target;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
      });
      $('tab-filter').classList.toggle('hidden', target !== 'filter');
      $('tab-sync').classList.toggle('hidden', target !== 'sync');
    });
  });

  // 实时更新过滤预览
  [
    'cfg-only-exec',
    'cfg-min-actions-size-enabled',
    'cfg-min-actions-size-kb',
    'cfg-allowed-ext',
    'cfg-ignore-ext',
    'cfg-ignore-patterns',
    'cfg-include-patterns',
    'cfg-ignore-repos',
    'cfg-ignore-expired',
    'cfg-ignore-drafts',
    'cfg-ignore-prereleases',
  ].forEach((id) => {
    $(id).addEventListener('input', () => {
      if (id === 'cfg-ignore-patterns') renderPresetChips();
      updateLivePreview();
    });
    $(id).addEventListener('change', () => {
      if (id === 'cfg-min-actions-size-enabled' && $('cfg-min-actions-size-enabled').checked) {
        const val = Math.round(Number($('cfg-min-actions-size-kb').value));
        if (!Number.isFinite(val) || val <= 0) {
          $('cfg-min-actions-size-kb').value = '1024';
        }
      }
      updateLivePreview();
    });
  });

  $('btn-save-settings').addEventListener('click', async () => {
    const saveBtn = $('btn-save-settings');
    saveBtn.disabled = true;
    try {
      const draft = readDraftSettingsFromModal();
      await apiFetch('/api/settings', {
        method: 'PUT',
        body: JSON.stringify(draft),
      });
      closeSettingsModal();
      await loadArtifacts();
      showBanner('规则与设置已保存并立即生效。');
      setTimeout(() => showBanner(''), 3000);
    } catch (err) {
      showBanner(err.message || '保存失败', true);
    } finally {
      saveBtn.disabled = false;
    }
  });

  $('btn-reset-filter').addEventListener('click', () => {
    $('cfg-only-exec').checked = false;
    $('cfg-min-actions-size-enabled').checked = false;
    $('cfg-min-actions-size-kb').value = '1024';
    $('cfg-ignore-patterns').value = '';
    $('cfg-include-patterns').value = '';
    $('cfg-ignore-repos').value = '';
    $('cfg-ignore-ext').value = '.sha256, .sha512, .sha1, .md5, .sig, .asc, .sbom, .spdx, .blockmap, .map, .pdb, .txt, .json, .yml, .yaml';
    $('cfg-ignore-expired').checked = true;
    $('cfg-ignore-drafts').checked = true;
    $('cfg-ignore-prereleases').checked = false;
    renderPresetChips();
    updateLivePreview();
  });

  $('btn-batch-sync').addEventListener('click', async () => {
    closeSettingsModal();
    await triggerSync('batch', state.ui.nextBatchOffset);
  });

  $('btn-clear-cache').addEventListener('click', async () => {
    if (!confirm('确定清空 KV 中缓存的所有产物记录吗？（不影响你的过滤规则与设置）')) return;
    await apiFetch('/api/cache', { method: 'DELETE' });
    state.ui.nextBatchOffset = 0;
    closeSettingsModal();
    await loadArtifacts();
    showBanner('缓存已清空。');
    setTimeout(() => showBanner(''), 3000);
  });

  // 搜索与筛选
  $('search-input').addEventListener('input', (e) => {
    state.ui.search = e.target.value;
    renderTimeline();
  });

  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.kind = btn.dataset.kind;
      document.querySelectorAll('.seg-btn').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      renderTimeline();
    });
  });

  $('repo-select').addEventListener('change', (e) => {
    state.ui.repo = e.target.value;
    renderTimeline();
  });

  $('toggle-show-ignored').addEventListener('change', (e) => {
    state.ui.showIgnored = e.target.checked;
    renderRepoSelect();
    renderTimeline();
  });

  // 键盘快捷键: / 聚焦搜索, Esc 关闭弹窗
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('settings-modal').classList.contains('hidden')) {
      closeSettingsModal();
      return;
    }
    if (
      e.key === '/' &&
      document.activeElement?.tagName !== 'INPUT' &&
      document.activeElement?.tagName !== 'TEXTAREA' &&
      !$('app-view').classList.contains('hidden')
    ) {
      e.preventDefault();
      $('search-input').focus();
    }
  });
}

// ---------- Bootstrap ----------

async function boot() {
  initTheme();
  bindEvents();

  try {
    const me = await apiFetch('/api/auth/me');
    if (!me.passwordConfigured) {
      showLoginView('服务端尚未配置 APP_PASSWORD Secret，请先运行 wrangler secret put APP_PASSWORD');
      return;
    }
    if (!me.authenticated) {
      showLoginView();
      return;
    }
    showAppView();
    await loadArtifacts();
  } catch (err) {
    showLoginView(err.message || '初始化失败');
  }
}

boot();
