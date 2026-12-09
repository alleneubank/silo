/**
 * The one Janitor release silo ships. scripts/fetch-janitor.ts downloads and
 * checks these archives into vendor/janitor/<platform>/janitor; silo checks the
 * binary digest again before it first executes its copy.
 */
export const JANITOR_VERSION = "0.3.2";

export const JANITOR_PLATFORMS = ["macos-arm64", "macos-x86_64", "linux-aarch64", "linux-x86_64"] as const;
export type JanitorPlatform = typeof JANITOR_PLATFORMS[number];

type JanitorArtifact = {
  /** Release asset name; `.zip` on macOS, `.tar.gz` on Linux. */
  archive: string;
  archiveSha256: string;
  /** SHA-256 of the `janitor` binary inside the archive. */
  binarySha256: string;
};

export const JANITOR_ARTIFACTS: Readonly<Record<JanitorPlatform, JanitorArtifact>> = {
  "macos-arm64": {
    archive: "janitor-0.3.2-macos-arm64.zip",
    archiveSha256: "063f4f4b5d535fff3b79f4704f52df4355a54f7c04f27841b58c1fa421c4553d",
    binarySha256: "23c33e0d6efee2ee6c9215538f44dfd43bdd7cc375959165a7c66d262908fd94",
  },
  "macos-x86_64": {
    archive: "janitor-0.3.2-macos-x86_64.zip",
    archiveSha256: "6fc23b86c2313818428e5948564d3fa15f5a8b6fc20ecaad526d2506c4868383",
    binarySha256: "2fe2a919db2da4500e71ba0102287478d76b93cf3e1ed38d43369f87cd261cc5",
  },
  "linux-aarch64": {
    archive: "janitor-0.3.2-linux-aarch64.tar.gz",
    archiveSha256: "53ecd05d3f0feb27abbb3bfc5dfd2344673d1fcdd05ddae214e8c3295b42160e",
    binarySha256: "8579c14f101ca84886fe91f7446ca63aa9188206c40676342cc108aea6e81431",
  },
  "linux-x86_64": {
    archive: "janitor-0.3.2-linux-x86_64.tar.gz",
    archiveSha256: "c55971f9ba2bafca52c491a658194961e9c4df7442816e7f3d63abf85c710db7",
    binarySha256: "ea48c1828117a31ca7b6530b940be7cdef0e6b39a78c7e2fe3c3a4b532264d1c",
  },
};

export const janitorReleaseUrl = (platform: JanitorPlatform): string =>
  `https://github.com/alleneubank/janitor/releases/download/v${JANITOR_VERSION}/${JANITOR_ARTIFACTS[platform].archive}`;

/** The archive's top-level directory, which holds `janitor` and `LICENSE`. */
export const janitorArchiveRoot = (platform: JanitorPlatform): string => `janitor-${JANITOR_VERSION}-${platform}`;
