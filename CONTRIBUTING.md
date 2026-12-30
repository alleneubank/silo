# Contributing

## Development

Requires [Bun](https://bun.sh) 1.4.5, [Tilt](https://tilt.dev), Docker, and
`tar` and `unzip`. k3d is optional unless the project under test enables it.
`bun install` runs `scripts/fetch-janitor.ts`, which downloads the pinned
[Janitor](https://github.com/alleneubank/janitor) release binaries into
`vendor/janitor/` and checks their SHA-256 (`src/core/janitor_release.ts`).

```bash
bun install
bun test
bun run typecheck
bun run lint
bun run build:trial
```

`./silo` uses the real store in `~/.silo`. Try a change with the trial build
instead; see [AGENTS.md](AGENTS.md).

Nix users can enter the development tools with `nix develop` (or direnv, via
the tracked `.envrc`). Verify Bun 1.4.5 before qualification.

The portable allocation rehearsal requires a disposable native account or
filesystem view. Follow [scripts/allocation-rehearsal.md](scripts/allocation-rehearsal.md) for its
preconditions and commands; never point it at the real account store. The
`test:drain` and `test:duplicate` commands accept the same `--root` and `--silo`
arguments and run the live suite. `example/test-silo.sh` runs the backend suite.

The example stack is the live e2e:

```bash
cd example
bun ../.trial/cli.js ci trial --timeout 300s
bun ../.trial/cli.js down --delete-cluster --clean
```

Do not commit `.localnet.env`, `.silo.lock`, or `.envrc.private`.

## Changes

Use conventional commits (`feat`, `fix`, `docs`, `ci`, `chore`, …). User-facing
changes need a changeset:

```bash
bun run changeset
```

GitHub Actions opens a Release PR when changesets land on `main`. Merging that
PR publishes `@alleneubank/silo` to npm via trusted publishing (OIDC, no npm
token).

## Pull requests

- PRs run unit tests, typecheck, and lint (`ci.yml`) plus the example e2e
  (`e2e-example.yml`).
- Keep the change scoped. Standing docs are `README.md`, `SPEC.md`, and
  `docs/` (also printed by `silo doc`).
