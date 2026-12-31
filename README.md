# silo

Isolated local development environments. silo solves instance isolation and k3d bootstrap sequencing for Tilt-based projects.

[![CI](https://github.com/alleneubank/silo/actions/workflows/ci.yml/badge.svg)](https://github.com/alleneubank/silo/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@alleneubank/silo.svg)](https://www.npmjs.com/package/@alleneubank/silo)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

![silo isolating two simultaneous Git worktrees with separate ports, clusters, registries, hostnames, and healthy Tilt resources](https://raw.githubusercontent.com/alleneubank/silo/main/.github/assets/silo-demo.gif)

## Requirements

- Bun 1.4.5 or later
- Docker with a local Unix endpoint
- Tilt
- k3d (optional, only if `k3d.enabled = true`)

## Install

```bash
npm i -g @alleneubank/silo
```

If `@0xbigboss/silo` is installed globally, run `npm uninstall -g @0xbigboss/silo` before installing the new package. Both provide the `silo` executable.

### Claude Code Skill

Install the silo skill in [Claude Code](https://claude.ai/code) so your AI assistant knows how to use silo:

```bash
/plugin marketplace add alleneubank/silo
/plugin install silo@alleneubank-silo
```

### Pi package

Install silo as a [pi package](https://pi.dev/packages) to expose the `silo` skill to the pi coding agent:

```bash
pi install git:https://github.com/alleneubank/silo.git
```

The skill requires the `silo` binary from `npm i -g @alleneubank/silo` or a source build.

## Quick start

This breaking version requires a host cutover: announce it, upgrade or retire
every permitted old invocation, and wait for all old operations to finish
before the first new allocation. Each owner stops and recreates its ephemeral
projects. Legacy JSON entries/root locks cause read-only `LEGACY_STATE`;
nothing migrates or deletes automatically. See `silo doc troubleshooting`.

```bash
silo init
# edit silo.toml
silo up dev
```

Print the bundled `silo.toml` reference:

```bash
silo doc config
```

## Commands

```bash
silo init            # Create silo.toml starter config
silo up [name]       # Start environment (creates k3d if needed, starts Tilt)
silo down            # Stop environment (stops Tilt, keeps k3d by default)
silo down --clean    # Also delete the generated files, free ports and names
silo prune           # Clean up every project whose folder is gone
silo status          # Show current instance state
silo status --list   # List allocated project IDs and roots
silo release <id>    # Clean up one project whose folder is gone
silo env [name]      # Generate env file only, don't start anything
silo ci [name]       # Run Tilt in CI mode (tilt ci) after env + k3d setup
silo check -- <cmd>  # Start the stack, run a command, remove the stack
silo run --slot <name> -- <cmd>  # Run a command while holding host slots
silo run --timeout 20m -- <cmd>  # Run a supervised command; stop its whole group at the deadline
silo profiles        # List available profiles
silo doc [topic]     # Print bundled docs (config, profiles, k3d, hooks, etc.)
silo version         # Print version
```

The first `silo run` on a host upgrades the account store to format 4. After
that, silo 1.0.0 on the same account refuses the store with
`LEASE_STORE_UNAVAILABLE` (a newer silo upgraded it): upgrade every silo on
the host before the first `silo run`.

For a deleted checkout, find its project ID with `silo status --list` and run
`silo release <id>` from any folder, or `silo prune` for all of them. Both remove
the project's containers, networks and cluster, never a named volume. For a
checkout that still exists, use `silo down --clean` in it.

## Configuration

`silo.toml` defines ports, hosts, URLs, k3d settings, and hooks. For the canonical reference, run:

```bash
silo doc config
```

You can also browse `SPEC.md` for a detailed specification.

## Child process environment

When silo launches child processes (Tilt, hooks, k3d, kubectl), it injects:

- `SILO_ACTIVE=1`
- `SILO_WORKSPACE=<workspace name>`
- `SILO_ENV_FILE=<absolute path to generated env file>`

`env`, `up`, `ci`, `check` and `down` ignore what the shell holds for `COMPOSE_*`,
`K3D_*`, `SILO_PROFILE` and `TILT_PORT`, and name those variables in a warning.
Other variables, such as secrets, pass through. `silo run` passes all of them.
See `silo doc commands`.

## Process supervision

All mutating tools use durable gated groups under
[Janitor](https://github.com/alleneubank/janitor) 0.3.4, a process-group
supervisor that ships inside silo (no separate install), with `--pgroup-only`;
`silo run` also ends descendants that left its group.
When silo dies, the supervisor stops the group.
A missing supervisor refuses startup. Parallel stacks need separate folders and
names.
`silo run --timeout` uses the same supervisor to stop a command's whole process
group at a deadline while silo stays in its caller's group, so Ctrl-C still
reaches the command.

See `silo doc tilt` for the details.

## Working with a running stack

`silo status --json` reports canonical account ownership (generation, claims
and state). It does not report Tilt resource health.
After `silo up`, source `.localnet.env` and talk to the Tilt API:

```bash
tilt get uiresources --port "$TILT_PORT"
```

For HTTP, use the printed `*.localhost` URLs, not `localhost:PORT`. See `silo doc tilt`.

## Checks against a real stack

```bash
silo check -- bun test e2e
```

starts the stack, runs the command and removes the stack, also after a failure
or Ctrl-C. After a crash, the next `silo check` in that folder cleans up first.
See `silo doc commands`.

## CI usage

`silo env` and `silo ci` auto-export env vars to `$GITHUB_ENV` when running in
CI (or when `--export-ci` is provided), and skip the export with a warning when
`$GITHUB_ENV` is not set. `silo ci` also sets `CI=true` for Tilt, so Tiltfiles
that gate e2e resources on `CI` run them:

```bash
silo ci e2e --timeout 300s
```

If your `Tiltfile` uses the silo requirement extension in CI, prefer loading it
from installed dependencies instead of `v1alpha1.extension_repo()`:

```python
load('./node_modules/@alleneubank/silo/tilt-extensions/silo/require/Tiltfile', 'SILO_REQUIRE')
```

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).

Report vulnerabilities to the address in [SECURITY.md](SECURITY.md).
