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

const OWNER_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+$/;
const PINNED_TAG_URL_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/tag\/([^?#\s]+?)\/?(?:[?#].*)?$/i;
const PINNED_REPO_URL_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:releases|actions)?)?\/?(?:[?#].*)?$/i;
const PINNED_SHORTHAND_TAG_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)[#@](.+)$/;
const PINNED_SHORTHAND_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export interface ParsedPinnedTarget {
  owner: string;
  repo: string;
  tag: string | null;
  canonical: string;
  dedupeKey: string;
}

function safeDecodeTag(rawTag: string): string {
  try {
    return decodeURIComponent(rawTag);
  } catch {
    return rawTag;
  }
}

export function parsePinnedTarget(raw: string): ParsedPinnedTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let owner = '';
  let repo = '';
  let tag: string | null = null;

  const tagUrlMatch = trimmed.match(PINNED_TAG_URL_RE);
  if (tagUrlMatch) {
    owner = tagUrlMatch[1];
    repo = tagUrlMatch[2];
    tag = safeDecodeTag(tagUrlMatch[3]).trim();
  } else {
    const repoUrlMatch = trimmed.match(PINNED_REPO_URL_RE);
    if (repoUrlMatch) {
      owner = repoUrlMatch[1];
      repo = repoUrlMatch[2];
    } else {
      const shortTagMatch = trimmed.match(PINNED_SHORTHAND_TAG_RE);
      if (shortTagMatch) {
        owner = shortTagMatch[1];
        repo = shortTagMatch[2];
        tag = shortTagMatch[3].trim();
      } else {
        const shortRepoMatch = trimmed.match(PINNED_SHORTHAND_REPO_RE);
        if (shortRepoMatch) {
          owner = shortRepoMatch[1];
          repo = shortRepoMatch[2];
        }
      }
    }
  }

  if (!OWNER_REPO_SLUG_RE.test(owner) || !OWNER_REPO_SLUG_RE.test(repo)) {
    return null;
  }

  if (tag !== null && tag.length === 0) {
    return null;
  }

  const canonical = tag ? `${owner}/${repo}#${tag}` : `${owner}/${repo}`;
  const dedupeKey = tag
    ? `${owner.toLowerCase()}/${repo.toLowerCase()}#${tag}`
    : `${owner.toLowerCase()}/${repo.toLowerCase()}`;

  return { owner, repo, tag, canonical, dedupeKey };
}

export function sanitizePinnedReleases(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const parsed = parsePinnedTarget(raw);
    if (!parsed) continue;
    if (seen.has(parsed.dedupeKey)) continue;
    seen.add(parsed.dedupeKey);
    out.push(parsed.canonical);
  }
  return out;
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
      // CF Workers 免费版单次请求上限 50 次子请求，上限设为 30（1 repos + 2 GraphQL + 30 artifacts + KV <= 37）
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
      pinnedReleases: sanitizePinnedReleases(rawSync.pinnedReleases),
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
    partialRepos?: RepoSummary[];
    partialItems?: ArtifactItem[];
    refreshedReleaseKeys?: Set<string>;
  }
): ArtifactCache {
  const syncedNames = new Set(params.syncedRepos.map((r) => r.fullName));
  const nextRepos: Record<string, RepoSummary> = { ...existing.repos };

  for (const removed of params.removedRepoNames) {
    delete nextRepos[removed];
  }
  const partialRepoNames = new Set<string>();
  for (const repo of params.partialRepos ?? []) {
    if (syncedNames.has(repo.fullName) || params.removedRepoNames.has(repo.fullName)) {
      continue;
    }
    partialRepoNames.add(repo.fullName);
    const prev = nextRepos[repo.fullName];
    nextRepos[repo.fullName] = prev
      ? {
          ...prev,
          private: repo.private,
          fork: repo.fork,
          archived: repo.archived,
          pushedAt: repo.pushedAt || prev.pushedAt,
          updatedAt: repo.updatedAt || prev.updatedAt,
          htmlUrl: repo.htmlUrl || prev.htmlUrl,
          lastSyncedAt: repo.lastSyncedAt,
        }
      : repo;
  }
  for (const repo of params.syncedRepos) {
    nextRepos[repo.fullName] = repo;
  }

  // 保留未被本次全量覆盖、未被定点刷新且未被移除的旧产物
  const refreshedReleaseKeys = params.refreshedReleaseKeys;
  const retained = existing.items.filter((item) => {
    if (syncedNames.has(item.fullName) || params.removedRepoNames.has(item.fullName)) {
      return false;
    }
    if (
      refreshedReleaseKeys &&
      item.kind === 'release' &&
      item.releaseDatabaseId != null &&
      refreshedReleaseKeys.has(`${item.fullName}:${item.releaseDatabaseId}`)
    ) {
      return false;
    }
    return true;
  });

  // 去重并按创建时间倒序截断
  const byUid = new Map<string, ArtifactItem>();
  for (const item of retained) {
    byUid.set(item.uid, item);
  }
  for (const item of params.freshItems) {
    byUid.set(item.uid, item);
  }
  for (const item of params.partialItems ?? []) {
    byUid.set(item.uid, item);
  }

  const mergedItems = Array.from(byUid.values())
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, MAX_CACHED_ITEMS);

  if (partialRepoNames.size > 0) {
    const partialCounts = new Map<string, number>();
    for (const item of mergedItems) {
      if (partialRepoNames.has(item.fullName)) {
        partialCounts.set(item.fullName, (partialCounts.get(item.fullName) ?? 0) + 1);
      }
    }
    for (const fullName of partialRepoNames) {
      if (nextRepos[fullName]) {
        nextRepos[fullName] = {
          ...nextRepos[fullName],
          itemCount: partialCounts.get(fullName) ?? 0,
        };
      }
    }
  }

  const allSyncedRepoNames = [
    ...params.syncedRepos.map((r) => r.fullName),
    ...Array.from(partialRepoNames),
  ];

  return {
    version: 1,
    updatedAt: params.nowIso,
    repos: nextRepos,
    items: mergedItems,
    meta: {
      lastSyncAt: params.nowIso,
      lastSyncMode: params.mode,
      lastSyncedRepoCount: allSyncedRepoNames.length,
      lastSyncedRepos: allSyncedRepoNames,
      totalKnownRepos: Math.max(params.totalKnownRepos, Object.keys(nextRepos).length),
      lastError: null,
      githubLogin: params.githubLogin ?? existing.meta.githubLogin,
    },
  };
}
