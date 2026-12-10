/**
 * The one Janitor release silo ships. scripts/fetch-janitor.ts downloads and
 * checks these archives into vendor/janitor/<platform>/janitor; silo checks the
 * binary digest again before it first executes its copy.
 */
export const JANITOR_VERSION = "0.3.3";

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
    archive: "janitor-0.3.3-macos-arm64.zip",
    archiveSha256: "fe3c754dfb68814571d565f3e2c4ba79cd1b2a45e72026da9272205fb650ff83",
    binarySha256: "8ba3501cfd96695aadaab1536175804cfb86dffab2b39f203a549b8d5135fe4a",
  },
  "macos-x86_64": {
    archive: "janitor-0.3.3-macos-x86_64.zip",
    archiveSha256: "015fbc388d192e09c64d40824e92b041aeff5ab41d97675ad3f35d7936f1b8ba",
    binarySha256: "ac2837c55775abc13c6dcbcfcadd3b43601a738927084e4c2b824c70b3de06ad",
  },
  "linux-aarch64": {
    archive: "janitor-0.3.3-linux-aarch64.tar.gz",
    archiveSha256: "21fe90b936fc193c08098f7b9dfc3f8699daba3f6e2d9db35d1287915798e5b7",
    binarySha256: "8831343f20dd1999bec85ad33a7624da50b047a6c923f6a597f8ddcbf5c397b1",
  },
  "linux-x86_64": {
    archive: "janitor-0.3.3-linux-x86_64.tar.gz",
    archiveSha256: "c0fa63bef21d09d5fa952405c414218cf97f1a05f93c1bd018f9c3e8b0db613d",
    binarySha256: "089cebef8d2e400d3d2ad5acdcfbf8ae5788dc45f13f78bd3ba605aa36c52e6e",
  },
};

export const janitorReleaseUrl = (platform: JanitorPlatform): string =>
  `https://github.com/alleneubank/janitor/releases/download/v${JANITOR_VERSION}/${JANITOR_ARTIFACTS[platform].archive}`;

/** The archive's top-level directory, which holds `janitor` and `LICENSE`. */
export const janitorArchiveRoot = (platform: JanitorPlatform): string => `janitor-${JANITOR_VERSION}-${platform}`;
