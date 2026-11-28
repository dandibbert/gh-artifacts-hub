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
});
