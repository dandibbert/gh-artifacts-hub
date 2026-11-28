import { describe, expect, it } from 'vitest';
import { mergeSyncIntoCache, normalizeSettings } from '../src/store';
import { EMPTY_CACHE, type ArtifactItem, type RepoSummary } from '../src/types';

function makeRepo(fullName: string): RepoSummary {
  const [owner, name] = fullName.split('/');
  return {
    fullName,
    owner,
    name,
    private: false,
    fork: false,
    archived: false,
    pushedAt: '2026-11-28T00:00:00Z',
    updatedAt: '2026-11-28T00:00:00Z',
    htmlUrl: `https://github.com/${fullName}`,
    lastSyncedAt: '2026-11-28T00:00:00Z',
    itemCount: 1,
  };
}

function makeItem(fullName: string, uid: string, createdAt: string): ArtifactItem {
  const [owner, repo] = fullName.split('/');
  return {
    uid,
    kind: 'release',
    owner,
    repo,
    fullName,
    repoPrivate: false,
    repoFork: false,
    repoUrl: `https://github.com/${fullName}`,
    name: `${repo}.zip`,
    sizeBytes: 1024,
    createdAt,
    updatedAt: createdAt,
    expiresAt: null,
    expired: false,
    ref: 'v1.0.0',
    title: 'v1.0.0',
    commitSha: null,
    htmlUrl: `https://github.com/${fullName}/releases/tag/v1.0.0`,
    releaseDatabaseId: 1,
  };
}

describe('store normalization and incremental cache merge', () => {
  it('applies user-requested defaults accurately', () => {
    const settings = normalizeSettings(null);
    expect(settings.sync.includeForks).toBe(true);
    expect(settings.sync.ignoreArchived).toBe(true);
    expect(settings.sync.maxReposPerSync).toBe(20);
    expect(settings.sync.cronOnlyActiveRecently).toBe(true);
    expect(settings.sync.cronActiveWindowHours).toBe(24);
    expect(settings.filter.ignoreExpired).toBe(true);
    expect(settings.filter.minActionsSizeKB).toBe(0);

    expect(normalizeSettings({ filter: { ...settings.filter, minActionsSizeKB: -10 } }).filter.minActionsSizeKB).toBe(0);
    expect(normalizeSettings({ filter: { ...settings.filter, minActionsSizeKB: 1024 } }).filter.minActionsSizeKB).toBe(1024);
  });

  it('merges freshly synced repos while retaining untouched repos and pruning removed ones', () => {
    const initial = mergeSyncIntoCache(structuredClone(EMPTY_CACHE), {
      syncedRepos: [makeRepo('u/keep'), makeRepo('u/update'), makeRepo('u/archived')],
      freshItems: [
        makeItem('u/keep', 'keep-1', '2026-11-25T00:00:00Z'),
        makeItem('u/update', 'upd-old', '2026-11-26T00:00:00Z'),
        makeItem('u/archived', 'arc-1', '2026-11-24T00:00:00Z'),
      ],
      removedRepoNames: new Set(),
      mode: 'manual',
      totalKnownRepos: 3,
      githubLogin: 'u',
      nowIso: '2026-11-27T00:00:00Z',
    });

    const next = mergeSyncIntoCache(initial, {
      syncedRepos: [makeRepo('u/update')],
      freshItems: [makeItem('u/update', 'upd-new', '2026-11-28T00:00:00Z')],
      removedRepoNames: new Set(['u/archived']),
      mode: 'cron',
      totalKnownRepos: 2,
      githubLogin: 'u',
      nowIso: '2026-11-28T00:00:00Z',
    });

    expect(Object.keys(next.repos).sort()).toEqual(['u/keep', 'u/update']);
    expect(next.items.map((i) => i.uid)).toEqual(['upd-new', 'keep-1']);
    expect(next.meta.lastSyncMode).toBe('cron');
  });
});
