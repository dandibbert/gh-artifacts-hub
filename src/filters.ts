import type { ArtifactItem, EvaluatedArtifact, FilterConfig } from './types';

const COMPOUND_EXTENSIONS = [
  '.tar.gz',
  '.tar.xz',
  '.tar.bz2',
  '.tar.zst',
  '.dsym.zip',
  '.app.tar.gz',
  '.nupkg',
];

const NON_BINARY_EXTENSIONLESS = new Set([
  'license',
  'readme',
  'changelog',
  'notice',
  'authors',
  'checksums',
  'sha256sums',
  'sha512sums',
  'md5sums',
  'manifest',
]);

export function normalizeExtension(ext: string): string {
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

export function extractExtension(filename: string): string {
  const lower = filename.trim().toLowerCase();
  for (const compound of COMPOUND_EXTENSIONS) {
    if (lower.endsWith(compound)) {
      return compound;
    }
  }
  const lastDot = lower.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === lower.length - 1) {
    return '';
  }
  return lower.slice(lastDot);
}

interface CompiledPattern {
  raw: string;
  test: (text: string) => boolean;
}

export function compilePattern(rawPattern: string): CompiledPattern | null {
  const raw = rawPattern.trim();
  if (!raw) return null;

  // 支持 /regex/flags 语法
  if (raw.startsWith('/') && raw.length > 2) {
    const lastSlash = raw.lastIndexOf('/');
    if (lastSlash > 0) {
      const body = raw.slice(1, lastSlash);
      const flags = raw.slice(lastSlash + 1) || 'i';
      try {
        const regex = new RegExp(body, flags.replace(/g/g, ''));
        return {
          raw,
          test: (text: string) => regex.test(text),
        };
      } catch {
        // 正则非法时降级为普通子串匹配
      }
    }
  }

  const needle = raw.toLowerCase();
  return {
    raw,
    test: (text: string) => text.toLowerCase().includes(needle),
  };
}

export function detectPlatformTags(name: string): string[] {
  const lower = name.toLowerCase();
  const tags: string[] = [];

  // OS detection
  if (/(darwin|macos|mac[-_.]|osx|\.dmg$|\.pkg$)/i.test(lower)) {
    tags.push('macOS');
  } else if (/(windows|win64|win32|win[-_.]|\.exe$|\.msi$)/i.test(lower)) {
    tags.push('Windows');
  } else if (/(linux|\.deb$|\.rpm$|\.appimage$)/i.test(lower)) {
    tags.push('Linux');
  } else if (/(android|\.apk$|\.aab$)/i.test(lower)) {
    tags.push('Android');
  } else if (/(ios|\.ipa$)/i.test(lower)) {
    tags.push('iOS');
  }

  // Arch detection
  if (/(arm64|aarch64|apple[-_.]?silicon)/i.test(lower)) {
    tags.push('arm64');
  } else if (/(amd64|x86_64|x64)/i.test(lower)) {
    tags.push('amd64');
  } else if (/(universal|fat|all[-_.]?arch)/i.test(lower)) {
    tags.push('universal');
  } else if (/(armv7|armv6|arm32|armhf)/i.test(lower)) {
    tags.push('arm32');
  } else if (/(i386|i686|x86(?!_64)|386)/i.test(lower)) {
    tags.push('x86');
  }

  return tags;
}

export function isItemExpired(item: ArtifactItem, nowMs = Date.now()): boolean {
  if (item.expired) return true;
  if (item.expiresAt) {
    const expMs = Date.parse(item.expiresAt);
    if (!Number.isNaN(expMs) && expMs <= nowMs) {
      return true;
    }
  }
  return false;
}

export function evaluateArtifact(
  item: ArtifactItem,
  config: FilterConfig,
  nowMs = Date.now()
): EvaluatedArtifact {
  const expired = isItemExpired(item, nowMs);
  const tags = detectPlatformTags(item.name);
  const matchTarget = `${item.name} ${item.ref ?? ''} ${item.title ?? ''}`;

  const fail = (reason: string): EvaluatedArtifact => ({
    ...item,
    expired,
    ignored: true,
    ignoreReason: reason,
    tags,
  });

  if (config.ignoreExpired && expired) {
    return fail('已过期');
  }

  if (config.ignoreDrafts && item.isDraft) {
    return fail('草稿 Release');
  }

  if (config.ignorePrereleases && item.isPrerelease) {
    return fail('预发布版本');
  }

  // 忽略指定仓库
  if (config.ignoreRepos.length > 0) {
    const fullLower = item.fullName.toLowerCase();
    const repoLower = item.repo.toLowerCase();
    for (const ignoredRepo of config.ignoreRepos) {
      const target = ignoredRepo.trim().toLowerCase();
      if (!target) continue;
      if (target === fullLower || target === repoLower) {
        return fail(`已忽略仓库: ${ignoredRepo}`);
      }
    }
  }

  const ext = extractExtension(item.name);

  // 忽略的扩展名（对 Release 文件及带扩展名的 Actions 名称均生效）
  if (config.ignoreExtensions.length > 0 && ext) {
    const ignoreExtSet = new Set(config.ignoreExtensions.map(normalizeExtension).filter(Boolean));
    if (ignoreExtSet.has(ext)) {
      return fail(`忽略扩展名: ${ext}`);
    }
    // 额外处理双重后缀，例如 foo.exe.sha256
    const lowerName = item.name.toLowerCase();
    for (const badExt of ignoreExtSet) {
      if (lowerName.endsWith(badExt)) {
        return fail(`忽略扩展名: ${badExt}`);
      }
    }
  }

  // 仅保留各平台可执行文件 / 安装包 / 压缩包
  if (config.onlyExecutablesAndArchives) {
    const allowedSet = new Set(config.allowedExtensions.map(normalizeExtension).filter(Boolean));
    if (item.kind === 'release') {
      if (ext) {
        const lowerName = item.name.toLowerCase();
        let matchedAllowed = allowedSet.has(ext);
        if (!matchedAllowed) {
          for (const okExt of allowedSet) {
            if (lowerName.endsWith(okExt)) {
              matchedAllowed = true;
              break;
            }
          }
        }
        if (!matchedAllowed) {
          return fail(`不在允许类型中: ${ext}`);
        }
      } else {
        // 无扩展名文件：排除明显的文本/校验文档，保留如 linux/macos 单文件二进制
        const baseLower = item.name.trim().toLowerCase();
        if (NON_BINARY_EXTENSIONLESS.has(baseLower)) {
          return fail('非可执行文档文件');
        }
      }
    } else {
      // GitHub Actions artifact 下载时永远打包为 .zip；
      // 只要允许列表含 .zip 则放行；若用户移除了 .zip，则仅放行名称本身带允许后缀的 Actions 产物
      if (allowedSet.size > 0 && !allowedSet.has('.zip')) {
        const lowerName = item.name.toLowerCase();
        let matchedAllowed = Boolean(ext && allowedSet.has(ext));
        if (!matchedAllowed && ext) {
          for (const okExt of allowedSet) {
            if (lowerName.endsWith(okExt)) {
              matchedAllowed = true;
              break;
            }
          }
        }
        if (!matchedAllowed) {
          return fail('Actions 产物不在允许类型中');
        }
      }
    }
  }

  // 可选：忽略小于指定体积的 Actions 产物（过滤 CI 日志、校验与测试报告）
  if (
    item.kind === 'actions' &&
    config.minActionsSizeKB > 0 &&
    item.sizeBytes < config.minActionsSizeKB * 1024
  ) {
    const thresholdLabel =
      config.minActionsSizeKB >= 1024 && config.minActionsSizeKB % 1024 === 0
        ? `${config.minActionsSizeKB / 1024} MB`
        : `${config.minActionsSizeKB} KB`;
    return fail(`Actions 体积小于 ${thresholdLabel}`);
  }

  // 忽略关键词 / 正则
  for (const raw of config.ignorePatterns) {
    const compiled = compilePattern(raw);
    if (!compiled) continue;
    if (compiled.test(item.name)) {
      return fail(`命中忽略规则: ${compiled.raw}`);
    }
  }

  // 必须包含关键词 / 正则（非空时，至少命中一条）
  const compiledIncludes = config.includePatterns
    .map(compilePattern)
    .filter((p): p is CompiledPattern => p !== null);
  if (compiledIncludes.length > 0) {
    const matched = compiledIncludes.some((p) => p.test(matchTarget));
    if (!matched) {
      return fail('未命中必含规则');
    }
  }

  return {
    ...item,
    expired,
    ignored: false,
    ignoreReason: null,
    tags,
  };
}

export function evaluateArtifacts(
  items: ArtifactItem[],
  config: FilterConfig,
  nowMs = Date.now()
): EvaluatedArtifact[] {
  return items
    .map((item) => evaluateArtifact(item, config, nowMs))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
