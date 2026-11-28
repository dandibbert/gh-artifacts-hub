import { describe, expect, it } from 'vitest';
import { evaluateArtifact, evaluateArtifacts, extractExtension, detectPlatformTags } from '../src/filters';
import { DEFAULT_SETTINGS, type ArtifactItem, type FilterConfig } from '../src/types';

function makeItem(overrides: Partial<ArtifactItem> = {}): ArtifactItem {
  return {
    uid: 'release:alice/demo:1:demo.zip',
    kind: 'release',
    owner: 'alice',
    repo: 'demo',
    fullName: 'alice/demo',
    repoPrivate: false,
    repoFork: false,
    repoUrl: 'https://github.com/alice/demo',
    name: 'demo-v1.0.0-darwin-arm64.dmg',
    sizeBytes: 1024 * 1024 * 12,
    createdAt: '2026-11-28T08:00:00Z',
    updatedAt: '2026-11-28T08:00:00Z',
    expiresAt: null,
    expired: false,
    ref: 'v1.0.0',
    title: 'v1.0.0',
    commitSha: null,
    htmlUrl: 'https://github.com/alice/demo/releases/tag/v1.0.0',
    releaseDatabaseId: 1,
    isDraft: false,
    isPrerelease: false,
    ...overrides,
  };
}

function makeFilter(overrides: Partial<FilterConfig> = {}): FilterConfig {
  return {
    ...DEFAULT_SETTINGS.filter,
    ...overrides,
  };
}

describe('extractExtension & detectPlatformTags', () => {
  it('recognizes compound extensions like .tar.gz and .dSYM.zip', () => {
    expect(extractExtension('app_linux_arm64.tar.gz')).toBe('.tar.gz');
    expect(extractExtension('app_macos.dSYM.zip')).toBe('.dsym.zip');
    expect(extractExtension('app.exe.sha256')).toBe('.sha256');
    expect(extractExtension('my-binary')).toBe('');
  });

  it('detects OS and architecture tags cleanly', () => {
    expect(detectPlatformTags('tool-darwin-arm64.dmg')).toEqual(['macOS', 'arm64']);
    expect(detectPlatformTags('tool_windows_x86_64.exe')).toEqual(['Windows', 'amd64']);
    expect(detectPlatformTags('tool-linux-aarch64.AppImage')).toEqual(['Linux', 'arm64']);
  });
});

describe('evaluateArtifact filter engine', () => {
  it('ignores checksum and metadata files by default', () => {
    const cfg = makeFilter();
    const res = evaluateArtifact(makeItem({ name: 'demo-v1.0.0.dmg.sha256' }), cfg);
    expect(res.ignored).toBe(true);
    expect(res.ignoreReason).toContain('.sha256');
  });

  it('ignores expired Actions artifacts by default, and allows when toggled off', () => {
    const expiredArt = makeItem({
      uid: 'actions:alice/demo:99',
      kind: 'actions',
      name: 'build-macos-arm64',
      expired: true,
      expiresAt: '2026-11-01T00:00:00Z',
      artifactId: 99,
    });
    expect(evaluateArtifact(expiredArt, makeFilter({ ignoreExpired: true })).ignored).toBe(true);
    expect(evaluateArtifact(expiredArt, makeFilter({ ignoreExpired: false })).ignored).toBe(false);
  });

  it('supports onlyExecutablesAndArchives mode while keeping Actions zip artifacts', () => {
    const cfg = makeFilter({ onlyExecutablesAndArchives: true });
    expect(evaluateArtifact(makeItem({ name: 'tool-win-arm64.exe' }), cfg).ignored).toBe(false);
    expect(evaluateArtifact(makeItem({ name: 'tool-linux-arm64.tar.gz' }), cfg).ignored).toBe(false);
    expect(evaluateArtifact(makeItem({ name: 'tool-macos-arm64' }), cfg).ignored).toBe(false);
    expect(evaluateArtifact(makeItem({ name: 'CHECKSUMS' }), cfg).ignored).toBe(true);
    expect(evaluateArtifact(makeItem({ name: 'notes.pdf' }), cfg).ignored).toBe(true);

    // Actions artifact name has no extension, but GitHub packages it as .zip
    const act = makeItem({ kind: 'actions', name: 'dist-macos-arm64', artifactId: 42 });
    expect(evaluateArtifact(act, cfg).ignored).toBe(false);
  });

  it('filters extensionless and disallowed Actions artifacts when .zip is removed from allowedExtensions', () => {
    const allowedWithoutZip = DEFAULT_SETTINGS.filter.allowedExtensions.filter((e) => e !== '.zip');
    const cfg = makeFilter({
      onlyExecutablesAndArchives: true,
      allowedExtensions: allowedWithoutZip,
    });

    const extensionlessAct = evaluateArtifact(
      makeItem({ kind: 'actions', name: 'desktop-lifecycle', artifactId: 101 }),
      cfg
    );
    expect(extensionlessAct.ignored).toBe(true);
    expect(extensionlessAct.ignoreReason).toBe('Actions 产物不在允许类型中');

    const disallowedExtAct = evaluateArtifact(
      makeItem({ kind: 'actions', name: 'report.txt', artifactId: 102 }),
      cfg
    );
    expect(disallowedExtAct.ignored).toBe(true);

    const allowedDmgAct = evaluateArtifact(
      makeItem({ kind: 'actions', name: 'app-macos-arm64.dmg', artifactId: 103 }),
      cfg
    );
    expect(allowedDmgAct.ignored).toBe(false);

    const allowedCompoundAct = evaluateArtifact(
      makeItem({ kind: 'actions', name: 'app-linux-arm64.tar.gz', artifactId: 104 }),
      cfg
    );
    expect(allowedCompoundAct.ignored).toBe(false);
  });

  it('supports optional minActionsSizeKB without affecting Release assets', () => {
    const cfg = makeFilter({ minActionsSizeKB: 1024 });

    const smallAction = evaluateArtifact(
      makeItem({ kind: 'actions', name: 'desktop-lifecycle', sizeBytes: 445 * 1024, artifactId: 201 }),
      cfg
    );
    expect(smallAction.ignored).toBe(true);
    expect(smallAction.ignoreReason).toBe('Actions 体积小于 1 MB');

    const largeAction = evaluateArtifact(
      makeItem({ kind: 'actions', name: 'Paseo-combined-macos-arm64', sizeBytes: 183 * 1024 * 1024, artifactId: 202 }),
      cfg
    );
    expect(largeAction.ignored).toBe(false);

    const smallRelease = evaluateArtifact(
      makeItem({ kind: 'release', name: 'tiny-tool.dmg', sizeBytes: 200 * 1024 }),
      cfg
    );
    expect(smallRelease.ignored).toBe(false);

    const disabledCfg = makeFilter({ minActionsSizeKB: 0 });
    expect(
      evaluateArtifact(
        makeItem({ kind: 'actions', name: 'desktop-lifecycle', sizeBytes: 2 * 1024, artifactId: 203 }),
        disabledCfg
      ).ignored
    ).toBe(false);
  });

  it('filters CI and verification artifacts with ci-reports preset patterns while keeping app builds', () => {
    const cfg = makeFilter({
      ignorePatterns: ['/^ci-/i', 'msrv', 'lifecycle', 'verification', 'validation'],
    });

    for (const badName of [
      'ci-cargo-windows-msrv',
      'ci-cargo-macos-msrv',
      'desktop-lifecycle',
      'Paseo-combined-install-verification-arm64',
      'combined-provider-repair-validation',
    ]) {
      expect(
        evaluateArtifact(makeItem({ kind: 'actions', name: badName, artifactId: 300 }), cfg).ignored
      ).toBe(true);
    }

    for (const goodName of [
      'Paseo-combined-macos-arm64',
      'Paseo-combined-macos-zip-arm64',
      'paseo-ios-unsigned-ipa',
    ]) {
      expect(
        evaluateArtifact(makeItem({ kind: 'actions', name: goodName, artifactId: 301 }), cfg).ignored
      ).toBe(false);
    }
  });

  it('supports keyword and regex ignorePatterns (e.g. ignoring amd64/x86_64)', () => {
    const cfg = makeFilter({ ignorePatterns: ['amd64', '/x86_64|x64/i'] });
    expect(evaluateArtifact(makeItem({ name: 'app-linux-amd64.tar.gz' }), cfg).ignored).toBe(true);
    expect(evaluateArtifact(makeItem({ name: 'app-win-X64.zip' }), cfg).ignored).toBe(true);
    expect(evaluateArtifact(makeItem({ name: 'app-darwin-arm64.dmg' }), cfg).ignored).toBe(false);
  });

  it('supports includePatterns whitelist and ignoreRepos', () => {
    const cfg = makeFilter({
      includePatterns: ['arm64'],
      ignoreRepos: ['noisy-repo'],
    });
    expect(evaluateArtifact(makeItem({ name: 'app-arm64.dmg' }), cfg).ignored).toBe(false);
    expect(evaluateArtifact(makeItem({ name: 'app-amd64.dmg' }), cfg).ignored).toBe(true);
    expect(
      evaluateArtifact(makeItem({ name: 'app-arm64.dmg', repo: 'noisy-repo', fullName: 'alice/noisy-repo' }), cfg)
        .ignored
    ).toBe(true);
  });

  it('sorts evaluated artifacts reverse-chronologically by createdAt', () => {
    const older = makeItem({ uid: '1', createdAt: '2026-11-27T10:00:00Z' });
    const newer = makeItem({ uid: '2', createdAt: '2026-11-28T10:00:00Z' });
    const sorted = evaluateArtifacts([older, newer], makeFilter());
    expect(sorted.map((x) => x.uid)).toEqual(['2', '1']);
  });
});
