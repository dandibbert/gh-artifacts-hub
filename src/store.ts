import {
  DEFAULT_ALLOWED_EXTENSIONS,
  DEFAULT_IGNORE_EXTENSIONS,
  DEFAULT_SETTINGS,
  EMPTY_CACHE,
  type AppSettings,
  type ArtifactCache,
  type ArtifactItem,
  type Env,
  type FilterConfig,
  type RepoSummary,
  type SyncConfig,
} from './types';

const KEY_SETTINGS = 'settings:v1';
const KEY_CACHE = 'cache:v1';
const MAX_CACHED_ITEMS = 2500;

function sanitizeStringArray(input: unknown, fallback: string[]): string[] {
  if (!Array.isArray(input)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function normalizeSettings(raw: Partial<AppSettings> | null | undefined): AppSettings {
  const rawSync = (raw?.sync ?? {}) as Partial<SyncConfig>;
  const rawFilter = (raw?.filter ?? {}) as Partial<FilterConfig>;

  return {
    sync: {
      includeForks:
        typeof rawSync.includeForks === 'boolean'
          ? rawSync.includeForks
          : DEFAULT_SETTINGS.sync.includeForks,
      ignoreArchived:
        typeof rawSync.ignoreArchived === 'boolean'
          ? rawSync.ignoreArchived
          : DEFAULT_SETTINGS.sync.ignoreArchived,
      // CF Workers 免费版单次请求上限 50 次子请求，上限设为 30（1 repos + 1 GraphQL + 30 artifacts + KV <= 36）
      maxReposPerSync: clampInt(rawSync.maxReposPerSync, DEFAULT_SETTINGS.sync.maxReposPerSync, 1, 30),
      cronOnlyActiveRecently:
        typeof rawSync.cronOnlyActiveRecently === 'boolean'
          ? rawSync.cronOnlyActiveRecently
          : DEFAULT_SETTINGS.sync.cronOnlyActiveRecently,
      cronActiveWindowHours: clampInt(
        rawSync.cronActiveWindowHours,
        DEFAULT_SETTINGS.sync.cronActiveWindowHours,
        1,
        720
      ),
      releasesPerRepo: clampInt(rawSync.releasesPerRepo, DEFAULT_SETTINGS.sync.releasesPerRepo, 1, 20),
      artifactsPerRepo: clampInt(rawSync.artifactsPerRepo, DEFAULT_SETTINGS.sync.artifactsPerRepo, 1, 100),
    },
    filter: {
      onlyExecutablesAndArchives:
        typeof rawFilter.onlyExecutablesAndArchives === 'boolean'
          ? rawFilter.onlyExecutablesAndArchives
          : DEFAULT_SETTINGS.filter.onlyExecutablesAndArchives,
      allowedExtensions: sanitizeStringArray(
        rawFilter.allowedExtensions,
        DEFAULT_ALLOWED_EXTENSIONS
      ),
      ignoreExtensions: sanitizeStringArray(
        rawFilter.ignoreExtensions,
        DEFAULT_IGNORE_EXTENSIONS
      ),
      ignorePatterns: sanitizeStringArray(rawFilter.ignorePatterns, []),
      includePatterns: sanitizeStringArray(rawFilter.includePatterns, []),
      ignoreRepos: sanitizeStringArray(rawFilter.ignoreRepos, []),
      ignoreExpired:
        typeof rawFilter.ignoreExpired === 'boolean'
          ? rawFilter.ignoreExpired
          : DEFAULT_SETTINGS.filter.ignoreExpired,
      ignoreDrafts:
        typeof rawFilter.ignoreDrafts === 'boolean'
          ? rawFilter.ignoreDrafts
          : DEFAULT_SETTINGS.filter.ignoreDrafts,
      ignorePrereleases:
        typeof rawFilter.ignorePrereleases === 'boolean'
          ? rawFilter.ignorePrereleases
          : DEFAULT_SETTINGS.filter.ignorePrereleases,
      minActionsSizeKB: clampInt(
        rawFilter.minActionsSizeKB,
        DEFAULT_SETTINGS.filter.minActionsSizeKB,
        0,
        1024 * 1024
      ),
    },
  };
}

export async function loadSettings(env: Env): Promise<AppSettings> {
  const raw = await env.ARTIFACT_KV.get<Partial<AppSettings>>(KEY_SETTINGS, 'json');
  return normalizeSettings(raw);
}

export async function saveSettings(env: Env, patch: Partial<AppSettings>): Promise<AppSettings> {
  const current = await loadSettings(env);
  const merged: AppSettings = normalizeSettings({
    sync: { ...current.sync, ...(patch.sync ?? {}) },
    filter: { ...current.filter, ...(patch.filter ?? {}) },
  });
  await env.ARTIFACT_KV.put(KEY_SETTINGS, JSON.stringify(merged));
  return merged;
}

export async function loadCache(env: Env): Promise<ArtifactCache> {
  const raw = await env.ARTIFACT_KV.get<ArtifactCache>(KEY_CACHE, 'json');
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) {
    return structuredClone(EMPTY_CACHE);
  }
  return {
    version: raw.version ?? 1,
    updatedAt: raw.updatedAt ?? '',
    repos: raw.repos ?? {},
    items: raw.items ?? [],
    meta: {
      ...EMPTY_CACHE.meta,
      ...(raw.meta ?? {}),
    },
  };
}

export async function saveCache(env: Env, cache: ArtifactCache): Promise<void> {
  await env.ARTIFACT_KV.put(KEY_CACHE, JSON.stringify(cache));
}

export async function clearCache(env: Env): Promise<ArtifactCache> {
  const empty = structuredClone(EMPTY_CACHE);
  await env.ARTIFACT_KV.put(KEY_CACHE, JSON.stringify(empty));
  return empty;
}

export function mergeSyncIntoCache(
  existing: ArtifactCache,
  params: {
    syncedRepos: RepoSummary[];
    freshItems: ArtifactItem[];
    removedRepoNames: Set<string>;
    mode: 'cron' | 'manual' | 'batch';
    totalKnownRepos: number;
    githubLogin: string | null;
    nowIso: string;
  }
): ArtifactCache {
  const syncedNames = new Set(params.syncedRepos.map((r) => r.fullName));
  const nextRepos: Record<string, RepoSummary> = { ...existing.repos };

  for (const removed of params.removedRepoNames) {
    delete nextRepos[removed];
  }
  for (const repo of params.syncedRepos) {
    nextRepos[repo.fullName] = repo;
  }

  // 保留未被本次覆盖且未被移除的旧仓库产物
  const retained = existing.items.filter(
    (item) => !syncedNames.has(item.fullName) && !params.removedRepoNames.has(item.fullName)
  );

  // 去重并按创建时间倒序截断
  const byUid = new Map<string, ArtifactItem>();
  for (const item of retained) {
    byUid.set(item.uid, item);
  }
  for (const item of params.freshItems) {
    byUid.set(item.uid, item);
  }

  const mergedItems = Array.from(byUid.values())
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, MAX_CACHED_ITEMS);

  return {
    version: 1,
    updatedAt: params.nowIso,
    repos: nextRepos,
    items: mergedItems,
    meta: {
      lastSyncAt: params.nowIso,
      lastSyncMode: params.mode,
      lastSyncedRepoCount: params.syncedRepos.length,
      lastSyncedRepos: params.syncedRepos.map((r) => r.fullName),
      totalKnownRepos: Math.max(params.totalKnownRepos, Object.keys(nextRepos).length),
      lastError: null,
      githubLogin: params.githubLogin ?? existing.meta.githubLogin,
    },
  };
}
