import { describe, expect, it } from 'vitest';
import { mergeSyncIntoCache, normalizeSettings, parsePinnedTarget } from '../src/store';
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
    expect(settings.sync.pinnedReleases).toEqual([]);
    expect(settings.filter.ignoreExpired).toBe(true);
    expect(settings.filter.minActionsSizeKB).toBe(0);

    expect(normalizeSettings({ filter: { ...settings.filter, minActionsSizeKB: -10 } }).filter.minActionsSizeKB).toBe(0);
    expect(normalizeSettings({ filter: { ...settings.filter, minActionsSizeKB: 1024 } }).filter.minActionsSizeKB).toBe(1024);
  });

  it('parses and normalizes pinned release URLs, shorthand tags, and repos', () => {
    expect(parsePinnedTarget('https://github.com/dandibbert/paseo/releases/tag/personal-ios')?.canonical).toBe(
      'dandibbert/paseo#personal-ios'
    );
    expect(parsePinnedTarget('dandibbert/paseo@Nightly-Build')?.canonical).toBe(
      'dandibbert/paseo#Nightly-Build'
    );
    expect(parsePinnedTarget('https://github.com/dandibbert/paseo')?.canonical).toBe(
      'dandibbert/paseo'
    );
    expect(parsePinnedTarget('not-a-valid-target')).toBeNull();

    const normalized = normalizeSettings({
      sync: {
        ...normalizeSettings(null).sync,
        pinnedReleases: [
          'https://github.com/dandibbert/paseo/releases/tag/personal-ios',
          'dandibbert/paseo#personal-ios',
          'dandibbert/paseo#Personal-iOS',
          'dandibbert/other',
          'bad input',
        ],
      },
    });
    expect(normalized.sync.pinnedReleases).toEqual([
      'dandibbert/paseo#personal-ios',
      'dandibbert/paseo#Personal-iOS',
      'dandibbert/other',
    ]);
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

  it('refreshes pinned release assets partially without dropping other items of that repo', () => {
    const actionsItem: ArtifactItem = {
      ...makeItem('dandibbert/paseo', 'actions:dandibbert/paseo:99', '2026-12-01T00:00:00Z'),
      kind: 'actions',
      name: 'ci-build.zip',
      releaseDatabaseId: undefined,
      artifactId: 99,
    };
    const oldPinnedAsset: ArtifactItem = {
      ...makeItem('dandibbert/paseo', 'release:dandibbert/paseo:441:OldName.ipa', '2026-11-11T08:00:00Z'),
      name: 'OldName.ipa',
      ref: 'personal-ios',
      releaseDatabaseId: 441,
    };
    const initial = mergeSyncIntoCache(structuredClone(EMPTY_CACHE), {
      syncedRepos: [makeRepo('dandibbert/paseo')],
      freshItems: [actionsItem, oldPinnedAsset],
      removedRepoNames: new Set(),
      mode: 'manual',
      totalKnownRepos: 1,
      githubLogin: 'dandibbert',
      nowIso: '2026-12-01T00:00:00Z',
    });

    const newPinnedAsset: ArtifactItem = {
      ...makeItem('dandibbert/paseo', 'release:dandibbert/paseo:441:Paseo-unsigned.ipa', '2026-12-07T02:17:38Z'),
      name: 'Paseo-unsigned.ipa',
      ref: 'personal-ios',
      releaseDatabaseId: 441,
    };

    const next = mergeSyncIntoCache(initial, {
      syncedRepos: [],
      freshItems: [],
      removedRepoNames: new Set(),
      mode: 'cron',
      totalKnownRepos: 1,
      githubLogin: 'dandibbert',
      nowIso: '2026-12-07T03:00:00Z',
      partialRepos: [makeRepo('dandibbert/paseo')],
      partialItems: [newPinnedAsset],
      refreshedReleaseKeys: new Set(['dandibbert/paseo:441']),
    });

    expect(next.items.map((i) => i.uid)).toEqual([
      'release:dandibbert/paseo:441:Paseo-unsigned.ipa',
      'actions:dandibbert/paseo:99',
    ]);
    expect(next.repos['dandibbert/paseo'].itemCount).toBe(2);
  });
});
