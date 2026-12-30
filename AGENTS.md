# silo

You are the owner and long-term maintainer of this codebase, and its design is
up to you.

silo gives each checkout of a Tilt or k3d project its own ports, names, Docker
objects and env file on a shared computer, and runs commands under supervision.
Published to npm as `@alleneubank/silo`.

[VISION.md](VISION.md) says what silo is for and heads every plan.
[SPEC.md](SPEC.md) is the behavior. `docs/` is the user reference that
`silo doc` prints. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, commits,
changesets and pull requests.

## Never use the real store for tests

`~/.silo` holds the live reservations of every project on the computer, and
silo finds it through the account, so changing `HOME` does not move it.
`./silo` and `bun src/cli.ts` use the real store. Use the trial build below.

## Run it

Cheapest first. Every step is disposable unless it says otherwise.

| Step      | Command                                                                                           | Proves                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ready     | `bun install --frozen-lockfile && bun run typecheck`                                              | The checkout can be worked in. Needs the network the first time                                                                                         |
| Checks    | `bun run verify`                                                                                  | Types, lint, format, unused code, duplicates                                                                                                            |
| Tests     | `bun run test`, or `bun test <file>` while working                                                | Behavior with stand-ins for Tilt, Docker and k3d, in a throwaway account                                                                                |
| Trial     | `bun run build:trial`, then `bun <checkout>/.trial/cli.js <command>` in a project folder          | The real CLI with real Tilt, Docker and k3d. Its records live in `.trial/account`                                                                       |
| Rehearsal | `bun run test:allocation`, see [scripts/allocation-rehearsal.md](scripts/allocation-rehearsal.md) | Crashes, cleanup and old versions with real Docker, Tilt and k3d. Against a trial build, or in a disposable account; `e2e-example.yml` runs it on Linux |

`bun run test` runs four files at a time and takes about two minutes. Plain
`bun test` runs one after the other and takes about five.

A trial build does not see the real store's reservations, so it may take a
port that a stopped project has reserved. Clean up when done.

## Try it

```sh
bun run build:trial
cd example
bun ../.trial/cli.js ci trial --timeout 300s
bun ../.trial/cli.js status
bun ../.trial/cli.js down --delete-cluster --clean
```

`ci` starts a k3d cluster, Redis, an API and a web app, and exits 0 once all
are healthy. `down` removes the containers, networks, cluster and generated
files; images that Tilt built stay in Docker. The kubeconfig
is written to `~/.kube/localnet-trial` and removed again. Needs Docker, Tilt,
k3d and kubectl; `mise install` has all but Docker.

## High-risk paths

A change here needs an approved plan, a matching specialist review and a
rehearsal.

| Path                                                                                  | Holds                                                           |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `src/core/lease_store.ts`, `slot_store.ts`, `lease_types.ts`, `slot_types.ts`         | The store's format, shared by every silo version on a computer  |
| `src/backends/`, `src/commands/down.ts`                                               | What silo deletes                                               |
| `src/core/owned_command.ts`, `process_identity.ts`, `src/commands/run_supervision.ts` | Which processes silo signals                                    |
| `src/cli.ts`, `src/core/config.ts`, `src/core/env.ts`                                 | Public commands, exit codes, JSON, `silo.toml` and the env file |
| `.github/workflows/release.yml`, `src/core/janitor_release.ts`                        | What gets published                                             |

Review against the rule for cleanup in VISION.md. The threat model at the top
of SPEC.md trusts local users, config, hooks and tools: a finding that needs a
forged record or a rare coincidence does not block.

## Releases

- One component: the npm package. Latest: `npm view @alleneubank/silo version`.
  Installed: `silo version`.
- A user-facing change adds a changeset. `release.yml` then keeps a release
  pull request open on `main`. **Merging that pull request publishes to npm.**
  It lists what rides along in `CHANGELOG.md`.
- No check stops a release on an open hold. Read the pull requests first.

## In use

- Released: the CLI and its JSON, `silo.toml` version 1, the generated env file
  and `.silo.lock`, the store in `~/.silo`, and the plugin skill in
  `.claude-plugin/`. Several silo versions can share one store.
- Projects pin their own version. Some still pin 0.5; `@0xbigboss/silo` is the
  old package name.
- silo collects no usage data. What goes wrong for users is read from GitHub
  issues.
- silo 1.4 and later keep working beside the newest version on one computer.
  Older versions do not have to.
