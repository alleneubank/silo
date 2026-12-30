# Contributing

## Development

Requires [mise](https://mise.jdx.dev), Docker, `tar` and `unzip`. `mise install`
installs the versions in `mise.toml` of Bun, Tilt, k3d, kubectl and lefthook.
On Linux with arm64, install [Tilt](https://tilt.dev) yourself. With direnv, the
tracked `.envrc` puts them on the `PATH`.
`bun install` runs `scripts/fetch-janitor.ts`, which downloads the pinned
[Janitor](https://github.com/alleneubank/janitor) release binaries into
`vendor/janitor/` and checks their SHA-256 (`src/core/janitor_release.ts`).

```bash
mise install
bun install
bun run test
bun run verify
bun run build:trial
```

`./silo` uses the real store in `~/.silo`. Try a change with the trial build
instead; see [AGENTS.md](AGENTS.md).

silo is built with the Bun in `mise.toml` and runs on the Bun its users have.
`engines.bun` in `package.json` names the oldest one; the tests run on both.
The commit hook only checks; `bun fmt` formats everything. Never name a script `lint`, `check` or `fmt`: `bun lint` then runs the script,
which starts itself again without end on an older Bun.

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

- PRs run the unit tests and `bun run verify` (`ci.yml`) plus the example e2e
  (`e2e-example.yml`).
- Keep the change scoped. Standing docs are `README.md`, `SPEC.md`, and
  `docs/` (also printed by `silo doc`).
