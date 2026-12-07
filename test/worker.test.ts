import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/types';

function createMemoryKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string, type?: string) => {
      const val = store.get(key);
      if (val === undefined) return null;
      return type === 'json' ? JSON.parse(val) : val;
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

function createEnv(): Env {
  return {
    ARTIFACT_KV: createMemoryKV(),
    ASSETS: {
      fetch: async () => new Response('<html>ok</html>', { status: 200 }),
    } as unknown as Fetcher,
    GITHUB_TOKEN: 'ghp_test_token',
    APP_PASSWORD: 'test-password',
  };
}

describe('worker HTTP API integration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enforces single-password login, saves filter rules, and resolves 302 Actions download', async () => {
    const env = createEnv();

    // 1) Unauthenticated request to /api/artifacts -> 401
    const unauthed = await worker.fetch(new Request('https://hub.example.com/api/artifacts'), env);
    expect(unauthed.status).toBe(401);

    // 2) Wrong password -> 401
    const badLogin = await worker.fetch(
      new Request('https://hub.example.com/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'nope' }),
      }),
      env
    );
    expect(badLogin.status).toBe(401);

    // 3) Correct password -> 200 + HttpOnly cookie
    const goodLogin = await worker.fetch(
      new Request('https://hub.example.com/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-password' }),
      }),
      env
    );
    expect(goodLogin.status).toBe(200);
    const setCookie = goodLogin.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain('ghhub_session=');
    expect(setCookie).toContain('HttpOnly');
    const cookiePair = setCookie.split(';')[0];

    // 4) Save custom ignore rules (ignore amd64, only executables/archives, minActionsSizeKB)
    const putRes = await worker.fetch(
      new Request('https://hub.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
        body: JSON.stringify({
          filter: {
            onlyExecutablesAndArchives: true,
            minActionsSizeKB: 1024,
            ignorePatterns: ['amd64', 'x86_64'],
          },
        }),
      }),
      env
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      settings: {
        filter: { ignorePatterns: string[]; onlyExecutablesAndArchives: boolean; minActionsSizeKB: number };
        sync: { includeForks: boolean; ignoreArchived: boolean; maxReposPerSync: number };
      };
    };
    expect(putJson.settings.filter.onlyExecutablesAndArchives).toBe(true);
    expect(putJson.settings.filter.minActionsSizeKB).toBe(1024);
    expect(putJson.settings.filter.ignorePatterns).toEqual(['amd64', 'x86_64']);
    expect(putJson.settings.sync.includeForks).toBe(true);
    expect(putJson.settings.sync.ignoreArchived).toBe(true);
    expect(putJson.settings.sync.maxReposPerSync).toBe(20);

    // 5) Mock GitHub 302 redirect on /api/download for Actions artifact
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: 'https://pipelines.actions.githubusercontent.com/signed-zip' },
      })
    );

    const dlRes = await worker.fetch(
      new Request(
        'https://hub.example.com/api/download?kind=actions&owner=alice&repo=app&artifactId=12345',
        { headers: { Cookie: cookiePair } }
      ),
      env
    );
    expect(dlRes.status).toBe(302);
    expect(dlRes.headers.get('Location')).toBe('https://pipelines.actions.githubusercontent.com/signed-zip');
  });

  it('detects rolling release updatedAt updates even when createdAt is older than releasesPerRepo', async () => {
    const env = createEnv();

    const loginRes = await worker.fetch(
      new Request('https://hub.example.com/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-password' }),
      }),
      env
    );
    const cookiePair = (loginRes.headers.get('Set-Cookie') ?? '').split(';')[0];

    await worker.fetch(
      new Request('https://hub.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
        body: JSON.stringify({
          sync: { releasesPerRepo: 1 },
        }),
      }),
      env
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('/user/repos')) {
        return new Response(
          JSON.stringify([
            {
              name: 'paseo',
              full_name: 'dandibbert/paseo',
              private: false,
              fork: true,
              archived: false,
              html_url: 'https://github.com/dandibbert/paseo',
              pushed_at: '2026-12-07T02:21:21Z',
              updated_at: '2026-11-08T02:58:14Z',
              owner: { login: 'dandibbert' },
            },
          ]),
          { status: 200 }
        );
      }

      if (url.endsWith('/graphql')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string; variables?: Record<string, unknown> };
        if (body.query?.includes('BatchReleaseIndex')) {
          return new Response(
            JSON.stringify({
              data: {
                r0: {
                  releases: {
                    nodes: [
                      {
                        id: 'RE_newer_created',
                        databaseId: 500,
                        tagName: 'headless-9b98dc9a9fac',
                        createdAt: '2026-12-07T02:06:44Z',
                        publishedAt: '2026-12-07T02:10:00Z',
                        updatedAt: '2026-12-07T02:10:00Z',
                      },
                      {
                        id: 'RE_rolling_ios',
                        databaseId: 441473204,
                        tagName: 'personal-ios',
                        createdAt: '2026-11-11T08:22:57Z',
                        publishedAt: '2026-11-11T09:37:38Z',
                        updatedAt: '2026-12-07T02:17:44Z',
                      },
                    ],
                  },
                },
              },
            }),
            { status: 200 }
          );
        }

        if (body.query?.includes('BatchReleaseDetails')) {
          expect(body.variables?.ids).toEqual(['RE_rolling_ios']);
          return new Response(
            JSON.stringify({
              data: {
                nodes: [
                  {
                    id: 'RE_rolling_ios',
                    databaseId: 441473204,
                    name: 'Paseo iOS (personal, unsigned)',
                    tagName: 'personal-ios',
                    url: 'https://github.com/dandibbert/paseo/releases/tag/personal-ios',
                    isDraft: false,
                    isPrerelease: true,
                    createdAt: '2026-11-11T08:22:57Z',
                    publishedAt: '2026-11-11T09:37:38Z',
                    updatedAt: '2026-12-07T02:17:44Z',
                    releaseAssets: {
                      nodes: [
                        {
                          name: 'Paseo-unsigned.ipa',
                          size: 37456452,
                          downloadUrl:
                            'https://github.com/dandibbert/paseo/releases/download/personal-ios/Paseo-unsigned.ipa',
                          createdAt: '2026-12-07T02:17:09Z',
                          updatedAt: '2026-12-07T02:17:38Z',
                        },
                      ],
                    },
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
      }

      if (url.includes('/actions/artifacts')) {
        return new Response(JSON.stringify({ total_count: 0, artifacts: [] }), { status: 200 });
      }

      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const syncRes = await worker.fetch(
      new Request('https://hub.example.com/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
        body: JSON.stringify({ mode: 'manual' }),
      }),
      env
    );
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as { fetchedItemCount: number };
    expect(syncJson.fetchedItemCount).toBe(1);

    const artRes = await worker.fetch(
      new Request('https://hub.example.com/api/artifacts', {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    const artJson = (await artRes.json()) as { items: Array<{ name: string; ref: string; createdAt: string }> };
    expect(artJson.items).toHaveLength(1);
    expect(artJson.items[0]).toMatchObject({
      name: 'Paseo-unsigned.ipa',
      ref: 'personal-ios',
      createdAt: '2026-12-07T02:17:38Z',
    });
  });

  it('syncs pinnedReleases in cron mode even when repo has no recent pushed_at', async () => {
    const env = createEnv();

    // Seed cache with an older item + an older Actions item for dandibbert/paseo
    await env.ARTIFACT_KV.put(
      'cache:v1',
      JSON.stringify({
        version: 1,
        updatedAt: '2026-12-01T00:00:00Z',
        repos: {
          'dandibbert/paseo': {
            fullName: 'dandibbert/paseo',
            owner: 'dandibbert',
            name: 'paseo',
            private: false,
            fork: true,
            archived: false,
            pushedAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            htmlUrl: 'https://github.com/dandibbert/paseo',
            lastSyncedAt: '2026-12-01T00:00:00Z',
            itemCount: 2,
          },
        },
        items: [
          {
            uid: 'release:dandibbert/paseo:441473204:Paseo-unsigned.ipa',
            kind: 'release',
            owner: 'dandibbert',
            repo: 'paseo',
            fullName: 'dandibbert/paseo',
            repoPrivate: false,
            repoFork: true,
            repoUrl: 'https://github.com/dandibbert/paseo',
            name: 'Paseo-unsigned.ipa',
            sizeBytes: 1000,
            createdAt: '2026-11-11T09:00:00Z',
            updatedAt: '2026-11-11T09:00:00Z',
            expiresAt: null,
            expired: false,
            ref: 'personal-ios',
            title: 'Paseo iOS',
            commitSha: null,
            htmlUrl: 'https://github.com/dandibbert/paseo/releases/tag/personal-ios',
            releaseDatabaseId: 441473204,
            isPrerelease: true,
            isDraft: false,
          },
          {
            uid: 'actions:dandibbert/paseo:777',
            kind: 'actions',
            owner: 'dandibbert',
            repo: 'paseo',
            fullName: 'dandibbert/paseo',
            repoPrivate: false,
            repoFork: true,
            repoUrl: 'https://github.com/dandibbert/paseo',
            name: 'desktop-build.zip',
            sizeBytes: 5000,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            expiresAt: null,
            expired: false,
            ref: 'main',
            title: 'Run #777',
            commitSha: 'abc1234',
            htmlUrl: 'https://github.com/dandibbert/paseo/actions/runs/777',
            artifactId: 777,
            runId: 777,
          },
        ],
        meta: {
          lastSyncAt: '2026-12-01T00:00:00Z',
          lastSyncMode: 'manual',
          lastSyncedRepoCount: 1,
          lastSyncedRepos: ['dandibbert/paseo'],
          totalKnownRepos: 1,
          lastError: null,
          githubLogin: 'dandibbert',
        },
      })
    );

    const loginRes = await worker.fetch(
      new Request('https://hub.example.com/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-password' }),
      }),
      env
    );
    const cookiePair = (loginRes.headers.get('Set-Cookie') ?? '').split(';')[0];

    await worker.fetch(
      new Request('https://hub.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
        body: JSON.stringify({
          sync: {
            cronOnlyActiveRecently: true,
            cronActiveWindowHours: 24,
            pinnedReleases: ['https://github.com/dandibbert/paseo/releases/tag/personal-ios'],
          },
        }),
      }),
      env
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('/user/repos')) {
        // Stale pushed_at so cron active window skips it
        return new Response(
          JSON.stringify([
            {
              name: 'paseo',
              full_name: 'dandibbert/paseo',
              private: false,
              fork: true,
              archived: false,
              html_url: 'https://github.com/dandibbert/paseo',
              pushed_at: '2026-12-01T00:00:00Z',
              updated_at: '2026-12-01T00:00:00Z',
              owner: { login: 'dandibbert' },
            },
          ]),
          { status: 200 }
        );
      }

      if (url.endsWith('/graphql')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
        if (body.query?.includes('PinnedReleases')) {
          return new Response(
            JSON.stringify({
              data: {
                p0: {
                  name: 'paseo',
                  nameWithOwner: 'dandibbert/paseo',
                  isPrivate: false,
                  isFork: true,
                  isArchived: false,
                  url: 'https://github.com/dandibbert/paseo',
                  pushedAt: '2026-12-01T00:00:00Z',
                  updatedAt: '2026-12-01T00:00:00Z',
                  owner: { login: 'dandibbert' },
                  t0: {
                    id: 'RE_rolling_ios',
                    databaseId: 441473204,
                    name: 'Paseo iOS (personal, unsigned)',
                    tagName: 'personal-ios',
                    url: 'https://github.com/dandibbert/paseo/releases/tag/personal-ios',
                    isDraft: false,
                    isPrerelease: true,
                    createdAt: '2026-11-11T08:22:57Z',
                    publishedAt: '2026-11-11T09:37:38Z',
                    updatedAt: '2026-12-07T02:17:44Z',
                    releaseAssets: {
                      nodes: [
                        {
                          name: 'Paseo-unsigned.ipa',
                          size: 37456452,
                          downloadUrl:
                            'https://github.com/dandibbert/paseo/releases/download/personal-ios/Paseo-unsigned.ipa',
                          createdAt: '2026-12-07T02:17:09Z',
                          updatedAt: '2026-12-07T02:17:38Z',
                        },
                      ],
                    },
                  },
                },
              },
            }),
            { status: 200 }
          );
        }
      }

      throw new Error(`Unexpected fetch URL in cron test: ${url}`);
    });

    const waitUntilPromises: Array<Promise<unknown>> = [];
    await worker.scheduled(
      {} as ScheduledController,
      env,
      { waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p) } as unknown as ExecutionContext
    );
    await Promise.all(waitUntilPromises);

    const artRes = await worker.fetch(
      new Request('https://hub.example.com/api/artifacts', {
        headers: { Cookie: cookiePair },
      }),
      env
    );
    const artJson = (await artRes.json()) as {
      items: Array<{ uid: string; sizeBytes: number; createdAt: string }>;
    };
    expect(artJson.items.map((i) => i.uid)).toEqual([
      'release:dandibbert/paseo:441473204:Paseo-unsigned.ipa',
      'actions:dandibbert/paseo:777',
    ]);
    expect(artJson.items[0].sizeBytes).toBe(37456452);
    expect(artJson.items[0].createdAt).toBe('2026-12-07T02:17:38Z');
  });
});
