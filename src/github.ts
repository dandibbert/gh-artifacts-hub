import type {
  ArtifactCache,
  ArtifactItem,
  Env,
  RepoSummary,
  SyncConfig,
} from './types';
import { loadCache, loadSettings, mergeSyncIntoCache, saveCache } from './store';

const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'gh-artifacts-hub-worker/1.0';

interface GitHubRepoRaw {
  name: string;
  full_name: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  html_url: string;
  pushed_at: string | null;
  updated_at: string;
  owner: {
    login: string;
  };
}

interface GitHubArtifactRaw {
  id: number;
  name: string;
  size_in_bytes: number;
  expired: boolean;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  workflow_run?: {
    id: number;
    head_branch?: string | null;
    head_sha?: string | null;
  } | null;
}

interface GitHubArtifactsResponse {
  total_count: number;
  artifacts: GitHubArtifactRaw[];
}

interface GraphQLReleaseNode {
  databaseId: number;
  name: string | null;
  tagName: string;
  url: string;
  isDraft: boolean;
  isPrerelease: boolean;
  createdAt: string;
  publishedAt: string | null;
  releaseAssets: {
    nodes: Array<{
      name: string;
      size: number;
      downloadUrl: string;
      createdAt: string;
      updatedAt: string;
    }>;
  };
}

function githubHeaders(token: string, accept = 'application/vnd.github+json'): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function fetchRepoPage(token: string, page: number): Promise<GitHubRepoRaw[]> {
  const url =
    `${GITHUB_API}/user/repos?sort=pushed&direction=desc&per_page=100` +
    `&affiliation=owner,collaborator,organization_member&page=${page}`;
  const res = await fetch(url, { headers: githubHeaders(token) });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GitHub 获取仓库列表失败 (${res.status}): ${body.slice(0, 200)}`);
  }
  return (await res.json()) as GitHubRepoRaw[];
}

/**
 * 使用单次 GraphQL 批量拉取最多 30 个仓库的最新 Releases 及 Release Assets，
 * 大幅节省 Cloudflare Workers 免费版的 50 次子请求配额。
 */
async function fetchReleasesBatchGraphQL(
  token: string,
  repos: GitHubRepoRaw[],
  releasesPerRepo: number
): Promise<Map<string, ArtifactItem[]>> {
  const result = new Map<string, ArtifactItem[]>();
  if (repos.length === 0) return result;

  const varDefs: string[] = ['$relLimit: Int!'];
  const fields: string[] = [];
  const variables: Record<string, string | number> = { relLimit: releasesPerRepo };

  repos.forEach((repo, idx) => {
    varDefs.push(`$o${idx}: String!`, `$n${idx}: String!`);
    variables[`o${idx}`] = repo.owner.login;
    variables[`n${idx}`] = repo.name;
    fields.push(`
      r${idx}: repository(owner: $o${idx}, name: $n${idx}) {
        releases(first: $relLimit, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes {
            databaseId
            name
            tagName
            url
            isDraft
            isPrerelease
            createdAt
            publishedAt
            releaseAssets(first: 50) {
              nodes {
                name
                size
                downloadUrl
                createdAt
                updatedAt
              }
            }
          }
        }
      }
    `);
  });

  const query = `query BatchReleases(${varDefs.join(', ')}) { ${fields.join('\n')} }`;

  const res = await fetch(`${GITHUB_API}/graphql`, {
    method: 'POST',
    headers: {
      ...githubHeaders(token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GitHub GraphQL 拉取 Releases 失败 (${res.status}): ${body.slice(0, 200)}`);
  }

  const json = (await res.json()) as {
    data?: Record<string, { releases?: { nodes?: GraphQLReleaseNode[] } } | null>;
    errors?: Array<{ message: string }>;
  };

  if (!json.data) {
    const errMsg = json.errors?.map((e) => e.message).join('; ') ?? '未知 GraphQL 错误';
    throw new Error(`GitHub GraphQL 返回空数据: ${errMsg}`);
  }

  repos.forEach((repo, idx) => {
    const repoData = json.data?.[`r${idx}`];
    const releases = repoData?.releases?.nodes ?? [];
    const items: ArtifactItem[] = [];

    for (const rel of releases) {
      if (!rel) continue;
      const assets = rel.releaseAssets?.nodes ?? [];
      for (const asset of assets) {
        if (!asset) continue;
        const createdAt = asset.updatedAt || asset.createdAt || rel.publishedAt || rel.createdAt;
        items.push({
          uid: `release:${repo.full_name}:${rel.databaseId}:${asset.name}`,
          kind: 'release',
          owner: repo.owner.login,
          repo: repo.name,
          fullName: repo.full_name,
          repoPrivate: repo.private,
          repoFork: repo.fork,
          repoUrl: repo.html_url,
          name: asset.name,
          sizeBytes: asset.size ?? 0,
          createdAt,
          updatedAt: asset.updatedAt || createdAt,
          expiresAt: null,
          expired: false,
          ref: rel.tagName,
          title: rel.name || rel.tagName,
          commitSha: null,
          htmlUrl: rel.url,
          releaseDatabaseId: rel.databaseId,
          browserDownloadUrl: asset.downloadUrl,
          isPrerelease: rel.isPrerelease,
          isDraft: rel.isDraft,
        });
      }
    }

    result.set(repo.full_name, items);
  });

  return result;
}

async function fetchRepoActionsArtifacts(
  token: string,
  repo: GitHubRepoRaw,
  perPage: number
): Promise<ArtifactItem[]> {
  const owner = encodeURIComponent(repo.owner.login);
  const name = encodeURIComponent(repo.name);
  const url = `${GITHUB_API}/repos/${owner}/${name}/actions/artifacts?per_page=${perPage}`;

  const res = await fetch(url, { headers: githubHeaders(token) });
  // 某些仓库可能禁用了 Actions 或权限受限，跳过而非中断整批同步
  if (res.status === 404 || res.status === 403) {
    return [];
  }
  if (!res.ok) {
    return [];
  }

  const data = (await res.json()) as GitHubArtifactsResponse;
  const artifacts = data.artifacts ?? [];

  return artifacts.map((art) => {
    const runId = art.workflow_run?.id;
    const htmlUrl = runId
      ? `${repo.html_url}/actions/runs/${runId}`
      : `${repo.html_url}/actions`;

    return {
      uid: `actions:${repo.full_name}:${art.id}`,
      kind: 'actions',
      owner: repo.owner.login,
      repo: repo.name,
      fullName: repo.full_name,
      repoPrivate: repo.private,
      repoFork: repo.fork,
      repoUrl: repo.html_url,
      name: art.name,
      sizeBytes: art.size_in_bytes ?? 0,
      createdAt: art.created_at,
      updatedAt: art.updated_at || art.created_at,
      expiresAt: art.expires_at ?? null,
      expired: Boolean(art.expired),
      ref: art.workflow_run?.head_branch ?? null,
      title: runId ? `Run #${runId}` : 'Workflow Run',
      commitSha: art.workflow_run?.head_sha ? art.workflow_run.head_sha.slice(0, 7) : null,
      htmlUrl,
      artifactId: art.id,
      runId,
    };
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function run(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => run());
  await Promise.all(runners);
  return results;
}

export interface SyncRunOptions {
  mode: 'cron' | 'manual' | 'batch';
  offset?: number;
  limit?: number;
}

export interface SyncRunResult {
  cache: ArtifactCache;
  syncedRepoCount: number;
  syncedRepos: string[];
  fetchedItemCount: number;
  hasMoreRepos: boolean;
  nextOffset: number;
}

export async function runSync(env: Env, options: SyncRunOptions): Promise<SyncRunResult> {
  if (!env.GITHUB_TOKEN) {
    throw new Error('服务端未配置 GITHUB_TOKEN Secret，请先执行 wrangler secret put GITHUB_TOKEN');
  }

  const [settings, existingCache] = await Promise.all([loadSettings(env), loadCache(env)]);
  const syncCfg: SyncConfig = settings.sync;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, Math.min(30, options.limit ?? syncCfg.maxReposPerSync));
  const page = Math.floor(offset / 100) + 1;
  const localOffset = offset % 100;

  const rawRepos = await fetchRepoPage(env.GITHUB_TOKEN, page);

  // 记录需要从缓存中剔除的仓库（例如已归档，或用户关闭了包含 Fork）
  const removedRepoNames = new Set<string>();
  const eligibleRepos: GitHubRepoRaw[] = [];

  for (const repo of rawRepos) {
    if (syncCfg.ignoreArchived && repo.archived) {
      removedRepoNames.add(repo.full_name);
      continue;
    }
    if (!syncCfg.includeForks && repo.fork) {
      removedRepoNames.add(repo.full_name);
      continue;
    }
    eligibleRepos.push(repo);
  }

  // Cron 模式下：默认仅拉取最近活跃时间窗口（如当天 24 小时）内的仓库，最多取前 20 个；
  // 若缓存为空（首次冷启动），则直接拉取最近活跃的前 20 个仓库以确保开箱即有数据。
  const isColdStart = existingCache.items.length === 0;
  let candidateRepos = eligibleRepos;

  if (options.mode === 'cron' && syncCfg.cronOnlyActiveRecently && !isColdStart) {
    const cutoffMs = nowMs - syncCfg.cronActiveWindowHours * 60 * 60 * 1000;
    candidateRepos = eligibleRepos.filter((repo) => {
      const pushedMs = repo.pushed_at ? Date.parse(repo.pushed_at) : 0;
      const updatedMs = repo.updated_at ? Date.parse(repo.updated_at) : 0;
      return Math.max(pushedMs, updatedMs) >= cutoffMs;
    });
  }

  const targetRepos = candidateRepos.slice(localOffset, localOffset + limit);

  // 1) 1 次 GraphQL 拉取所有选中仓库的 Releases
  const releasesByRepo = await fetchReleasesBatchGraphQL(
    env.GITHUB_TOKEN,
    targetRepos,
    syncCfg.releasesPerRepo
  );

  // 2) 并行拉取选中仓库的 Actions Artifacts（并发度 6）
  const actionsByRepoList = await mapWithConcurrency(targetRepos, 6, (repo) =>
    fetchRepoActionsArtifacts(env.GITHUB_TOKEN, repo, syncCfg.artifactsPerRepo)
  );

  const freshItems: ArtifactItem[] = [];
  const syncedRepoSummaries: RepoSummary[] = [];

  targetRepos.forEach((repo, idx) => {
    const relItems = releasesByRepo.get(repo.full_name) ?? [];
    const actItems = actionsByRepoList[idx] ?? [];
    const combined = [...relItems, ...actItems];
    freshItems.push(...combined);

    syncedRepoSummaries.push({
      fullName: repo.full_name,
      owner: repo.owner.login,
      name: repo.name,
      private: repo.private,
      fork: repo.fork,
      archived: repo.archived,
      pushedAt: repo.pushed_at || repo.updated_at,
      updatedAt: repo.updated_at,
      htmlUrl: repo.html_url,
      lastSyncedAt: nowIso,
      itemCount: combined.length,
    });
  });

  const githubLogin = rawRepos.find((r) => !r.fork)?.owner.login ?? rawRepos[0]?.owner.login ?? null;
  const updatedCache = mergeSyncIntoCache(existingCache, {
    syncedRepos: syncedRepoSummaries,
    freshItems,
    removedRepoNames,
    mode: options.mode,
    totalKnownRepos: eligibleRepos.length + (page - 1) * 100,
    githubLogin,
    nowIso,
  });

  await saveCache(env, updatedCache);

  const hasMoreRepos =
    localOffset + targetRepos.length < eligibleRepos.length || rawRepos.length === 100;

  return {
    cache: updatedCache,
    syncedRepoCount: syncedRepoSummaries.length,
    syncedRepos: syncedRepoSummaries.map((r) => r.fullName),
    fetchedItemCount: freshItems.length,
    hasMoreRepos,
    nextOffset: offset + targetRepos.length,
  };
}

const SLUG_RE = /^[A-Za-z0-9_.-]+$/;
const DIGITS_RE = /^\d+$/;

export type DownloadResolveResult =
  | { ok: true; location: string }
  | { ok: false; status: number; error: string };

/**
 * 为点击下载生成短期预签名直链（302 重定向），0 字节文件流量经过 Cloudflare Worker。
 * 支持公开和私有仓库的 Actions 产物及 Release 产物。
 */
export async function resolveDownloadLocation(
  env: Env,
  params: {
    kind: string;
    owner: string;
    repo: string;
    artifactId?: string;
    releaseId?: string;
    assetName?: string;
  }
): Promise<DownloadResolveResult> {
  if (!env.GITHUB_TOKEN) {
    return { ok: false, status: 500, error: '服务端未配置 GITHUB_TOKEN' };
  }

  const { kind, owner, repo } = params;
  if (!SLUG_RE.test(owner) || !SLUG_RE.test(repo)) {
    return { ok: false, status: 400, error: '非法的仓库参数' };
  }

  if (kind === 'actions') {
    const artifactId = params.artifactId ?? '';
    if (!DIGITS_RE.test(artifactId)) {
      return { ok: false, status: 400, error: '非法的 artifactId' };
    }
    const url = `${GITHUB_API}/repos/${owner}/${repo}/actions/artifacts/${artifactId}/zip`;
    const res = await fetch(url, {
      headers: githubHeaders(env.GITHUB_TOKEN),
      redirect: 'manual',
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('Location');
      if (location) return { ok: true, location };
    }
    if (res.status === 410) {
      return { ok: false, status: 410, error: '该 Actions 产物已过期，GitHub 已回收下载文件' };
    }
    if (res.status === 404) {
      return { ok: false, status: 404, error: '未找到该 Actions 产物，可能已被删除或 Token 权限不足' };
    }
    return { ok: false, status: res.status || 502, error: `GitHub 返回异常状态码 (${res.status})` };
  }

  if (kind === 'release') {
    const releaseId = params.releaseId ?? '';
    const assetName = params.assetName ?? '';
    if (!DIGITS_RE.test(releaseId) || !assetName) {
      return { ok: false, status: 400, error: '缺少 releaseId 或 assetName' };
    }

    // 1) 通过 releaseId 查询该 Release 的 assets 拿到数字 asset_id（兼容私有仓库与草稿）
    const listUrl = `${GITHUB_API}/repos/${owner}/${repo}/releases/${releaseId}/assets?per_page=100`;
    const listRes = await fetch(listUrl, { headers: githubHeaders(env.GITHUB_TOKEN) });
    if (!listRes.ok) {
      return {
        ok: false,
        status: listRes.status,
        error: `查询 Release 资产失败 (${listRes.status})`,
      };
    }

    const assets = (await listRes.json()) as Array<{
      id: number;
      name: string;
      browser_download_url?: string;
    }>;
    const matched = assets.find((a) => a.name === assetName);
    if (!matched) {
      return { ok: false, status: 404, error: `未在 Release 中找到文件: ${assetName}` };
    }

    // 2) 请求 REST asset 接口换取临时签名 302 直链
    const assetUrl = `${GITHUB_API}/repos/${owner}/${repo}/releases/assets/${matched.id}`;
    const assetRes = await fetch(assetUrl, {
      headers: githubHeaders(env.GITHUB_TOKEN, 'application/octet-stream'),
      redirect: 'manual',
    });

    if (assetRes.status >= 300 && assetRes.status < 400) {
      const location = assetRes.headers.get('Location');
      if (location) return { ok: true, location };
    }

    if (matched.browser_download_url) {
      return { ok: true, location: matched.browser_download_url };
    }

    return {
      ok: false,
      status: assetRes.status || 502,
      error: `无法获取 Release 文件下载直链 (${assetRes.status})`,
    };
  }

  return { ok: false, status: 400, error: '未知的产物类型' };
}
