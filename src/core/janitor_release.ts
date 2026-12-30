/**
 * The one Janitor release silo ships. scripts/fetch-janitor.ts downloads and
 * checks these archives into vendor/janitor/<platform>/janitor; silo checks the
 * binary digest again before it first executes its copy.
 */
export const JANITOR_VERSION = '0.3.4'

export const JANITOR_PLATFORMS = [
  'macos-arm64',
  'macos-x86_64',
  'linux-aarch64',
  'linux-x86_64',
] as const
export type JanitorPlatform = (typeof JANITOR_PLATFORMS)[number]

type JanitorArtifact = {
  /** Release asset name; `.zip` on macOS, `.tar.gz` on Linux. */
  archive: string
  archiveSha256: string
  /** SHA-256 of the `janitor` binary inside the archive. */
  binarySha256: string
}

export const JANITOR_ARTIFACTS: Readonly<Record<JanitorPlatform, JanitorArtifact>> = {
  'macos-arm64': {
    archive: 'janitor-0.3.4-macos-arm64.zip',
    archiveSha256: '760e5908de6fb1266b2c870e220cad864f9d79bbd63c1810d88d45e95da925db',
    binarySha256: '626a6a9de6b3db04f1053b8b5160a68e62885d09f18e971dde5a3da6761463c8',
  },
  'macos-x86_64': {
    archive: 'janitor-0.3.4-macos-x86_64.zip',
    archiveSha256: 'ff64808511f70fc8fa99cc6e96fecdfa67048b74f3dc599442ae5d3f584ce78d',
    binarySha256: 'd8e961c4a44982d4e24e0acc1ee4e70dc2baa1fe863c9d8baf41f8956c225e70',
  },
  'linux-aarch64': {
    archive: 'janitor-0.3.4-linux-aarch64.tar.gz',
    archiveSha256: 'e3c7b1400076858830fd2b84768bb262b4ecd11cc47c68701df53e3b1c6492f5',
    binarySha256: '3cdf0f92d096dbb7506c1f1bf040ca431354516092ec26479c4d20bea5420db9',
  },
  'linux-x86_64': {
    archive: 'janitor-0.3.4-linux-x86_64.tar.gz',
    archiveSha256: '5c79bf1c53c18587605634bb6ed95f808438b3100c4c5f1d6e32192eca00a122',
    binarySha256: '4cbd649947e4215bb958fcff507e6bc30319cb0e118aa9831e5ccba52bbe72a7',
  },
}

export const janitorReleaseUrl = (platform: JanitorPlatform): string =>
  `https://github.com/alleneubank/janitor/releases/download/v${JANITOR_VERSION}/${JANITOR_ARTIFACTS[platform].archive}`

/** The archive's top-level directory, which holds `janitor` and `LICENSE`. */
export const janitorArchiveRoot = (platform: JanitorPlatform): string =>
  `janitor-${JANITOR_VERSION}-${platform}`
