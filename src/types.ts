export interface Env {
  ARTIFACT_KV: KVNamespace;
  ASSETS: Fetcher;
  GITHUB_TOKEN: string;
  APP_PASSWORD: string;
  SESSION_SECRET?: string;
}

export type ArtifactKind = 'release' | 'actions';

export interface ArtifactItem {
  /** 唯一标识：actions:{owner}/{repo}:{id} 或 release:{owner}/{repo}:{releaseId}:{name} */
  uid: string;
  kind: ArtifactKind;
  owner: string;
  repo: string;
  fullName: string;
  repoPrivate: boolean;
  repoFork: boolean;
  repoUrl: string;
  /** 产物名称或文件名 */
  name: string;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
  /** Actions 过期时间（仅 actions 有值） */
  expiresAt: string | null;
  expired: boolean;
  /** Release tag 或 Actions workflow branch */
  ref: string | null;
  /** Release 标题或 Actions workflow run 名称 */
  title: string | null;
  /** Actions commit short sha */
  commitSha: string | null;
  /** 跳转到 GitHub 对应 Release 或 Action Run 页面 */
  htmlUrl: string;
  /** Actions artifact 数字 ID */
  artifactId?: number;
  /** Actions workflow run 数字 ID */
  runId?: number;
  /** Release 数字 ID（用于私有仓库按 asset 名称解析下载直链） */
  releaseDatabaseId?: number;
  /** Release 公开直链（公开仓库可直接跳转） */
  browserDownloadUrl?: string;
  isPrerelease?: boolean;
  isDraft?: boolean;
}

export interface RepoSummary {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  pushedAt: string;
  updatedAt: string;
  htmlUrl: string;
  lastSyncedAt: string;
  itemCount: number;
}

export interface FilterConfig {
  /** 仅保留各平台可执行文件 / 安装包 / 压缩包（Actions 产物本身是 zip，默认通过扩展名校验） */
  onlyExecutablesAndArchives: boolean;
  /** 允许的扩展名（当 onlyExecutablesAndArchives 为 true 时生效） */
  allowedExtensions: string[];
  /** 忽略的扩展名（优先级高于允许列表，如 .sha256, .sig, .blockmap） */
  ignoreExtensions: string[];
  /** 忽略关键词或 /regex/flags 列表（命中任意一条即隐藏） */
  ignorePatterns: string[];
  /** 必须包含关键词或 /regex/flags 列表（非空时，至少命中一条才展示） */
  includePatterns: string[];
  /** 忽略指定仓库名（支持 owner/repo 或 repo 名） */
  ignoreRepos: string[];
  /** 是否忽略已过期的 Actions 产物 */
  ignoreExpired: boolean;
  /** 是否忽略 Release 草稿 */
  ignoreDrafts: boolean;
  /** 是否忽略 Prerelease */
  ignorePrereleases: boolean;
  /** 仅针对 Actions 产物的最小体积阈值（KB，0 表示不限制） */
  minActionsSizeKB: number;
}

export interface SyncConfig {
  /** 包含 Fork 仓库（默认 true：不默认忽略 Fork） */
  includeForks: boolean;
  /** 忽略已归档仓库（默认 true） */
  ignoreArchived: boolean;
  /** 每次同步最多拉取多少个活跃仓库（默认 20，完美适配 CF 免费版 50 子请求限制） */
  maxReposPerSync: number;
  /** 定时任务（每日早间 Cron）是否仅扫描过去 N 小时内有活跃更新的仓库 */
  cronOnlyActiveRecently: boolean;
  /** 定时任务活跃时间窗口（小时，默认 24 小时即“当天最新活跃”） */
  cronActiveWindowHours: number;
  /** 每个仓库最多保留多少个最近更新的 Release */
  releasesPerRepo: number;
  /** 每个仓库最多拉取多少个最新 Actions Artifacts */
  artifactsPerRepo: number;
  /** 固定追踪的 Release 或仓库（支持 owner/repo#tag、Release URL 或 owner/repo） */
  pinnedReleases: string[];
}

export interface AppSettings {
  sync: SyncConfig;
  filter: FilterConfig;
}

export interface SyncMetadata {
  lastSyncAt: string | null;
  lastSyncMode: 'cron' | 'manual' | 'batch' | null;
  lastSyncedRepoCount: number;
  lastSyncedRepos: string[];
  totalKnownRepos: number;
  lastError: string | null;
  githubLogin: string | null;
}

export interface ArtifactCache {
  version: number;
  updatedAt: string;
  repos: Record<string, RepoSummary>;
  items: ArtifactItem[];
  meta: SyncMetadata;
}

export interface EvaluatedArtifact extends ArtifactItem {
  ignored: boolean;
  ignoreReason: string | null;
  tags: string[];
}

export const DEFAULT_ALLOWED_EXTENSIONS: string[] = [
  '.exe',
  '.msi',
  '.dmg',
  '.pkg',
  '.appimage',
  '.deb',
  '.rpm',
  '.apk',
  '.aab',
  '.ipa',
  '.zip',
  '.tar.gz',
  '.tgz',
  '.tar.xz',
  '.tar.bz2',
  '.tar.zst',
  '.7z',
  '.rar',
  '.bin',
  '.run',
  '.vsix',
  '.crx',
  '.xpi',
  '.whl',
  '.jar',
];

export const DEFAULT_IGNORE_EXTENSIONS: string[] = [
  '.sha256',
  '.sha512',
  '.sha1',
  '.md5',
  '.sig',
  '.asc',
  '.sbom',
  '.spdx',
  '.blockmap',
  '.map',
  '.pdb',
  '.txt',
  '.json',
  '.yml',
  '.yaml',
];

export const DEFAULT_SETTINGS: AppSettings = {
  sync: {
    includeForks: true,
    ignoreArchived: true,
    maxReposPerSync: 20,
    cronOnlyActiveRecently: true,
    cronActiveWindowHours: 24,
    releasesPerRepo: 5,
    artifactsPerRepo: 25,
    pinnedReleases: [],
  },
  filter: {
    onlyExecutablesAndArchives: false,
    allowedExtensions: [...DEFAULT_ALLOWED_EXTENSIONS],
    ignoreExtensions: [...DEFAULT_IGNORE_EXTENSIONS],
    ignorePatterns: [],
    includePatterns: [],
    ignoreRepos: [],
    ignoreExpired: true,
    ignoreDrafts: true,
    ignorePrereleases: false,
    minActionsSizeKB: 0,
  },
};

export const EMPTY_CACHE: ArtifactCache = {
  version: 1,
  updatedAt: '',
  repos: {},
  items: [],
  meta: {
    lastSyncAt: null,
    lastSyncMode: null,
    lastSyncedRepoCount: 0,
    lastSyncedRepos: [],
    totalKnownRepos: 0,
    lastError: null,
    githubLogin: null,
  },
};
