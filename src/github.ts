import type {
  ArtifactCache,
  ArtifactItem,
  Env,
  RepoSummary,
  SyncConfig,
} from './types';
import {
  loadCache,
  loadSettings,
  mergeSyncIntoCache,
  parsePinnedTarget,
  saveCache,
  type ParsedPinnedTarget,
} from './store';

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

interface GraphQLReleaseAssetNode {
  name: string;
  size: number;
  downloadUrl: string;
  createdAt: string;
  updatedAt: string;
}

interface GraphQLReleaseIndexNode {
  id: string;
  databaseId: number;
  tagName: string;
  createdAt: string;
  publishedAt: string | null;
  updatedAt: string;
}

interface GraphQLReleaseNode {
  id?: string;
  databaseId: number;
  name: string | null;
  tagName: string;
  url: string;
  isDraft: boolean;
  isPrerelease: boolean;
  createdAt: string;
  publishedAt: string | null;
  updatedAt?: string;
  releaseAssets: {
    nodes: Array<GraphQLReleaseAssetNode | null>;
  };
}

interface GraphQLPinnedRepoNode {
  name: string;
  nameWithOwner: string;
  isPrivate: boolean;
  isFork: boolean;
  isArchived: boolean;
  url: string;
  pushedAt: string | null;
  updatedAt: string;
  owner: {
    login: string;
  };
  releases?: {
    nodes?: Array<GraphQLReleaseIndexNode | null>;
  };
  [alias: string]: unknown;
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

async function runGraphQL<TData>(
  token: string,
  query: string,
  variables: Record<string, unknown>,
  errorContext: string
): Promise<TData> {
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
    throw new Error(`${errorContext} (${res.status}): ${body.slice(0, 200)}`);
  }

  const json = (await res.json()) as {
    data?: TData;
    errors?: Array<{ message: string }>;
  };

  if (!json.data) {
    const errMsg = json.errors?.map((e) => e.message).join('; ') ?? '未知 GraphQL 错误';
    throw new Error(`GitHub GraphQL 返回空数据: ${errMsg}`);
  }

  return json.data;
}

function releaseActivityMs(rel: {
  updatedAt?: string | null;
  publishedAt?: string | null;
  createdAt: string;
}): number {
  const u = rel.updatedAt ? Date.parse(rel.updatedAt) : 0;
  const p = rel.publishedAt ? Date.parse(rel.publishedAt) : 0;
  const c = rel.createdAt ? Date.parse(rel.createdAt) : 0;
  return Math.max(
    Number.isNaN(u) ? 0 : u,
    Number.isNaN(p) ? 0 : p,
    Number.isNaN(c) ? 0 : c
  );
}

function mapReleaseNodeToItems(repo: GitHubRepoRaw, rel: GraphQLReleaseNode): ArtifactItem[] {
  const assets = rel.releaseAssets?.nodes ?? [];
  const items: ArtifactItem[] = [];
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
  return items;
}

const RELEASE_FIELDS_FRAGMENT = `
  id
  databaseId
  name
  tagName
  url
  isDraft
  isPrerelease
  createdAt
  publishedAt
  updatedAt
  releaseAssets(first: 50) {
    nodes {
      name
      size
      downloadUrl
      createdAt
      updatedAt
    }
  }
`;

async function fetchReleasesByNodeIdsGraphQL(
  token: string,
  nodeIds: string[]
): Promise<Map<string, GraphQLReleaseNode>> {
  const byId = new Map<string, GraphQLReleaseNode>();
  if (nodeIds.length === 0) return byId;

  const query = `
    query BatchReleaseDetails($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on Release {
          ${RELEASE_FIELDS_FRAGMENT}
        }
      }
    }
  `;

  // GitHub GraphQL nodes(ids: ...) 单次上限 100 个 ID
  for (let i = 0; i < nodeIds.length; i += 100) {
    const chunk = nodeIds.slice(i, i + 100);
    const data = await runGraphQL<{ nodes?: Array<GraphQLReleaseNode | null> }>(
      token,
      query,
      { ids: chunk },
      'GitHub GraphQL 拉取 Release 详情失败'
    );
    for (const node of data.nodes ?? []) {
      if (node && node.id) {
        byId.set(node.id, node);
      }
    }
  }

  return byId;
}

/**
 * 两段式 GraphQL 批量拉取 Releases：
 * 1) 先拉取每个仓库最近 100 条 Release 的轻量索引（含 updatedAt），本地按最近更新时间倒序取前 N 条，
 *    避免固定 Tag 原地更新资产的滚动 Release（如 nightly / personal-ios）因 createdAt 较早而被截断；
 * 2) 再通过 nodes(ids: ...) 批量拉取命中 Release 的完整 Assets。
 */
async function fetchReleasesBatchGraphQL(
  token: string,
  repos: GitHubRepoRaw[],
  releasesPerRepo: number
): Promise<Map<string, ArtifactItem[]>> {
  const result = new Map<string, ArtifactItem[]>();
  if (repos.length === 0) return result;

  const varDefs: string[] = [];
  const fields: string[] = [];
  const variables: Record<string, string> = {};

  repos.forEach((repo, idx) => {
    varDefs.push(`$o${idx}: String!`, `$n${idx}: String!`);
    variables[`o${idx}`] = repo.owner.login;
    variables[`n${idx}`] = repo.name;
    fields.push(`
      r${idx}: repository(owner: $o${idx}, name: $n${idx}) {
        releases(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes {
            id
            databaseId
            tagName
            createdAt
            publishedAt
            updatedAt
          }
        }
      }
    `);
  });

  const indexQuery = `query BatchReleaseIndex(${varDefs.join(', ')}) { ${fields.join('\n')} }`;
  const indexData = await runGraphQL<
    Record<string, { releases?: { nodes?: Array<GraphQLReleaseIndexNode | null> } } | null>
  >(token, indexQuery, variables, 'GitHub GraphQL 拉取 Release 索引失败');

  const selectedIdsByRepo = new Map<string, string[]>();
  const allSelectedIds: string[] = [];
  const seenIds = new Set<string>();

  repos.forEach((repo, idx) => {
    const repoData = indexData[`r${idx}`];
    const nodes = (repoData?.releases?.nodes ?? []).filter(
      (n): n is GraphQLReleaseIndexNode => Boolean(n && n.id)
    );
    nodes.sort((a, b) => releaseActivityMs(b) - releaseActivityMs(a));
    const picked = nodes.slice(0, releasesPerRepo);
    const ids = picked.map((n) => n.id);
    selectedIdsByRepo.set(repo.full_name, ids);
    for (const id of ids) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        allSelectedIds.push(id);
      }
    }
  });

  const detailsById = await fetchReleasesByNodeIdsGraphQL(token, allSelectedIds);

  for (const repo of repos) {
    const ids = selectedIdsByRepo.get(repo.full_name) ?? [];
    const items: ArtifactItem[] = [];
    for (const id of ids) {
      const rel = detailsById.get(id);
      if (!rel) continue;
      items.push(...mapReleaseNodeToItems(repo, rel));
    }
    result.set(repo.full_name, items);
  }

  return result;
}

interface PinnedFetchResult {
  itemsByRepo: Map<string, ArtifactItem[]>;
  reposByFullName: Map<string, GitHubRepoRaw>;
  refreshedReleaseKeys: Set<string>;
}

/**
 * 精准拉取用户固定追踪的 Release Tag（以及未能纳入当批次全量扫描的固定追踪仓库）。
 * 1 次 GraphQL 完成仓库元信息 + release(tagName) + 轻量索引查询。
 */
async function fetchPinnedTargetsGraphQL(
  token: string,
  targets: ParsedPinnedTarget[],
  releasesPerRepo: number,
  alreadyFullSyncedRepos: Set<string>
): Promise<PinnedFetchResult> {
  const itemsByRepo = new Map<string, ArtifactItem[]>();
  const reposByFullName = new Map<string, GitHubRepoRaw>();
  const refreshedReleaseKeys = new Set<string>();

  if (targets.length === 0) {
    return { itemsByRepo, reposByFullName, refreshedReleaseKeys };
  }

  // 按仓库分组
  const byRepoKey = new Map<
    string,
    { owner: string; repo: string; tags: string[]; includeLatestReleases: boolean }
  >();

  for (const t of targets) {
    const key = `${t.owner.toLowerCase()}/${t.repo.toLowerCase()}`;
    let entry = byRepoKey.get(key);
    if (!entry) {
      entry = { owner: t.owner, repo: t.repo, tags: [], includeLatestReleases: false };
      byRepoKey.set(key, entry);
    }
    if (t.tag) {
      if (!entry.tags.includes(t.tag)) {
        entry.tags.push(t.tag);
      }
    } else if (!alreadyFullSyncedRepos.has(key)) {
      entry.includeLatestReleases = true;
    }
  }

  const repoEntries = Array.from(byRepoKey.values()).filter(
    (e) => e.tags.length > 0 || e.includeLatestReleases
  );
  if (repoEntries.length === 0) {
    return { itemsByRepo, reposByFullName, refreshedReleaseKeys };
  }

  const varDefs: string[] = [];
  const fields: string[] = [];
  const variables: Record<string, string> = {};

  repoEntries.forEach((entry, rIdx) => {
    varDefs.push(`$po${rIdx}: String!`, `$pn${rIdx}: String!`);
    variables[`po${rIdx}`] = entry.owner;
    variables[`pn${rIdx}`] = entry.repo;

    const subFields: string[] = [
      'name',
      'nameWithOwner',
      'isPrivate',
      'isFork',
      'isArchived',
      'url',
      'pushedAt',
      'updatedAt',
      'owner { login }',
    ];

    if (entry.includeLatestReleases) {
      subFields.push(`
        releases(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) {
          nodes {
            id
            databaseId
            tagName
            createdAt
            publishedAt
            updatedAt
          }
        }
      `);
    }

    entry.tags.forEach((tag, tIdx) => {
      const varName = `pt_${rIdx}_${tIdx}`;
      varDefs.push(`$${varName}: String!`);
      variables[varName] = tag;
      subFields.push(`
        t${tIdx}: release(tagName: $${varName}) {
          ${RELEASE_FIELDS_FRAGMENT}
        }
      `);
    });

    fields.push(`
      p${rIdx}: repository(owner: $po${rIdx}, name: $pn${rIdx}) {
        ${subFields.join('\n')}
      }
    `);
  });

  const query = `query PinnedReleases(${varDefs.join(', ')}) { ${fields.join('\n')} }`;
  const data = await runGraphQL<Record<string, GraphQLPinnedRepoNode | null>>(
    token,
    query,
    variables,
    'GitHub GraphQL 拉取固定追踪 Release 失败'
  );

  const extraIndexSelections: Array<{ repo: GitHubRepoRaw; ids: string[] }> = [];
  const extraNodeIds: string[] = [];
  const seenExtraIds = new Set<string>();

  repoEntries.forEach((entry, rIdx) => {
    const node = data[`p${rIdx}`];
    if (!node) return;

    const repoRaw: GitHubRepoRaw = {
      name: node.name,
      full_name: node.nameWithOwner,
      private: Boolean(node.isPrivate),
      fork: Boolean(node.isFork),
      archived: Boolean(node.isArchived),
      html_url: node.url,
      pushed_at: node.pushedAt,
      updated_at: node.updatedAt,
      owner: { login: node.owner?.login || entry.owner },
    };
    reposByFullName.set(repoRaw.full_name, repoRaw);

    const items: ArtifactItem[] = itemsByRepo.get(repoRaw.full_name) ?? [];
    const seenReleaseDbIds = new Set<number>();

    entry.tags.forEach((_tag, tIdx) => {
      const rel = node[`t${tIdx}`] as GraphQLReleaseNode | null | undefined;
      if (!rel) return;
      if (seenReleaseDbIds.has(rel.databaseId)) return;
      seenReleaseDbIds.add(rel.databaseId);
      refreshedReleaseKeys.add(`${repoRaw.full_name}:${rel.databaseId}`);
      items.push(...mapReleaseNodeToItems(repoRaw, rel));
    });

    if (entry.includeLatestReleases && node.releases?.nodes) {
      const indexNodes = node.releases.nodes.filter(
        (n): n is GraphQLReleaseIndexNode => Boolean(n && n.id)
      );
      indexNodes.sort((a, b) => releaseActivityMs(b) - releaseActivityMs(a));
      const picked = indexNodes.slice(0, releasesPerRepo).filter(
        (n) => !seenReleaseDbIds.has(n.databaseId)
      );
      if (picked.length > 0) {
        const ids = picked.map((n) => n.id);
        extraIndexSelections.push({ repo: repoRaw, ids });
        for (const n of picked) {
          refreshedReleaseKeys.add(`${repoRaw.full_name}:${n.databaseId}`);
          if (!seenExtraIds.has(n.id)) {
            seenExtraIds.add(n.id);
            extraNodeIds.push(n.id);
          }
        }
      }
    }

    itemsByRepo.set(repoRaw.full_name, items);
  });

  if (extraNodeIds.length > 0) {
    const detailsById = await fetchReleasesByNodeIdsGraphQL(token, extraNodeIds);
    for (const sel of extraIndexSelections) {
      const items = itemsByRepo.get(sel.repo.full_name) ?? [];
      for (const id of sel.ids) {
        const rel = detailsById.get(id);
        if (!rel) continue;
        items.push(...mapReleaseNodeToItems(sel.repo, rel));
      }
      itemsByRepo.set(sel.repo.full_name, items);
    }
  }

  return { itemsByRepo, reposByFullName, refreshedReleaseKeys };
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

  // 仅在首页同步（manual / cron / batch offset=0）时附带处理固定追踪列表
  const parsedPinned: ParsedPinnedTarget[] =
    offset === 0
      ? syncCfg.pinnedReleases
          .map(parsePinnedTarget)
          .filter((p): p is ParsedPinnedTarget => p !== null)
      : [];

  // 若固定追踪了整仓且该仓在当前页可见且未超 30 仓上限，纳入全量扫描（同时拉取 Releases + Actions）
  const fullSyncRepos: GitHubRepoRaw[] = [...targetRepos];
  const fullSyncLower = new Set(fullSyncRepos.map((r) => r.full_name.toLowerCase()));
  if (parsedPinned.length > 0) {
    const eligibleByLower = new Map(
      eligibleRepos.map((r) => [r.full_name.toLowerCase(), r] as const)
    );
    for (const p of parsedPinned) {
      if (p.tag !== null) continue;
      if (fullSyncRepos.length >= 30) break;
      const key = `${p.owner.toLowerCase()}/${p.repo.toLowerCase()}`;
      if (fullSyncLower.has(key)) continue;
      const found = eligibleByLower.get(key);
      if (found) {
        fullSyncRepos.push(found);
        fullSyncLower.add(key);
      }
    }
  }

  // 1) 两段式 GraphQL 拉取选中仓库的近期更新 Releases
  const releasesByRepo = await fetchReleasesBatchGraphQL(
    env.GITHUB_TOKEN,
    fullSyncRepos,
    syncCfg.releasesPerRepo
  );

  // 2) 若有固定追踪的 Release Tag（或未纳入全量扫描的固定仓库），1 次 GraphQL 精准拉取
  const pinnedResult =
    parsedPinned.length > 0
      ? await fetchPinnedTargetsGraphQL(
          env.GITHUB_TOKEN,
          parsedPinned,
          syncCfg.releasesPerRepo,
          fullSyncLower
        )
      : {
          itemsByRepo: new Map<string, ArtifactItem[]>(),
          reposByFullName: new Map<string, GitHubRepoRaw>(),
          refreshedReleaseKeys: new Set<string>(),
        };

  // 3) 并行拉取全量扫描仓库的 Actions Artifacts（并发度 6）
  const actionsByRepoList = await mapWithConcurrency(fullSyncRepos, 6, (repo) =>
    fetchRepoActionsArtifacts(env.GITHUB_TOKEN, repo, syncCfg.artifactsPerRepo)
  );

  const freshItems: ArtifactItem[] = [];
  const syncedRepoSummaries: RepoSummary[] = [];

  fullSyncRepos.forEach((repo, idx) => {
    const relItems = releasesByRepo.get(repo.full_name) ?? [];
    const pinnedItems = pinnedResult.itemsByRepo.get(repo.full_name) ?? [];
    const relByUid = new Map<string, ArtifactItem>();
    for (const item of relItems) relByUid.set(item.uid, item);
    for (const item of pinnedItems) relByUid.set(item.uid, item);

    const actItems = actionsByRepoList[idx] ?? [];
    const combined = [...relByUid.values(), ...actItems];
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

  const partialItems: ArtifactItem[] = [];
  const partialRepos: RepoSummary[] = [];

  for (const [fullName, repoRaw] of pinnedResult.reposByFullName.entries()) {
    if (fullSyncLower.has(fullName.toLowerCase())) continue;
    // 用户显式固定追踪的仓库不因 fork/archived 规则被静默剔除
    removedRepoNames.delete(fullName);
    const items = pinnedResult.itemsByRepo.get(fullName) ?? [];
    partialItems.push(...items);
    partialRepos.push({
      fullName: repoRaw.full_name,
      owner: repoRaw.owner.login,
      name: repoRaw.name,
      private: repoRaw.private,
      fork: repoRaw.fork,
      archived: repoRaw.archived,
      pushedAt: repoRaw.pushed_at || repoRaw.updated_at,
      updatedAt: repoRaw.updated_at,
      htmlUrl: repoRaw.html_url,
      lastSyncedAt: nowIso,
      itemCount: items.length,
    });
  }

  const githubLogin = rawRepos.find((r) => !r.fork)?.owner.login ?? rawRepos[0]?.owner.login ?? null;
  const updatedCache = mergeSyncIntoCache(existingCache, {
    syncedRepos: syncedRepoSummaries,
    freshItems,
    removedRepoNames,
    mode: options.mode,
    totalKnownRepos: eligibleRepos.length + (page - 1) * 100,
    githubLogin,
    nowIso,
    partialRepos,
    partialItems,
    refreshedReleaseKeys: pinnedResult.refreshedReleaseKeys,
  });

  await saveCache(env, updatedCache);

  const hasMoreRepos =
    localOffset + targetRepos.length < eligibleRepos.length || rawRepos.length === 100;

  return {
    cache: updatedCache,
    syncedRepoCount: updatedCache.meta.lastSyncedRepoCount,
    syncedRepos: updatedCache.meta.lastSyncedRepos,
    fetchedItemCount: freshItems.length + partialItems.length,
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
