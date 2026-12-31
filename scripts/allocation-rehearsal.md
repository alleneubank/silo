# Rehearsal with real Docker, Tilt and k3d

`bun run test:allocation` drives a built silo as a user would, kills it at bad
moments, and checks what is left in Docker. Run it for a change to a high-risk
path (see [AGENTS.md](../AGENTS.md)), on macOS and on Linux.

It needs Docker, Tilt, k3d, kubectl and the image `redis:7-alpine`. It creates
up to one k3d cluster and a few small containers at a time. **Run one at a time:**
a Docker engine has few network address ranges, and a full one stops other
projects.

## On your own computer

A trial build keeps its records in `.trial/account`, away from the real store:

```sh
bun run build:trial
bun run test:allocation --root ../silo-rehearsal --silo .trial/cli.js --account .trial/account --suite cluster
```

`release14`, `together`, `isolation` and `check` also need `--old`, a silo 1.4 built with the same
account. `legacy` needs `--legacy09` and `--legacy05`. With `--suite all`, all
three are needed.

## In a disposable account

Without `--account` the script uses the account's real store. It refuses to run
unless the account is marked as disposable:

```sh
printf 'disposable silo rehearsal account\n' > "$HOME/.silo-rehearsal-account"
```

Never do that in an account that you use. Changing `HOME` is not enough, because
silo asks the operating system for the account's folder. `e2e-example.yml` runs
all parts this way on Linux, with the published old versions and their digests.

## Parts

| `--suite`     | What it proves                                                                                                                                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `legacy`      | A record of silo 0.x stops all five commands, and they change nothing                                                                                                                                                                                                                   |
| `live`        | Two stacks run side by side. One silo is killed and cleaned while the other stack answers. A foreign program on a port fails the start, not the cleanup                                                                                                                                 |
| `files`       | Deleted and edited files are written again, somebody else's file stays. A symbolic link leads to the same project; so does another spelling where the disk ignores it                                                                                                                   |
| `cluster`     | A copied folder gets its own ports. `down` keeps the cluster and the next start uses it. An image cache in use elsewhere stays                                                                                                                                                          |
| `taken`       | A name that a foreign Compose project uses is refused, and that project stays                                                                                                                                                                                                           |
| `crash`       | `kill -9` of silo, and of silo with its supervisor, while it creates the network, the image cache and the cluster, and while Tilt runs. One `down --delete-cluster --clean` removes everything                                                                                          |
| `interrupted` | A cleanup killed midway finishes when it runs again                                                                                                                                                                                                                                     |
| `gone`        | `release` and `prune` clean up a deleted folder's stack and leave a live project alone                                                                                                                                                                                                  |
| `engine`      | Without its Docker engine a project shows its status, refuses cleanup and can be dropped                                                                                                                                                                                                |
| `release14`   | silo 1.4 works beside this version. A running project of 1.4 is stopped, started again and cleaned, also after a crash and with a changed disk number                                                                                                                                   |
| `together`    | Eight projects of two versions start and clean up at once, beside `silo run` slots                                                                                                                                                                                                      |
| `isolation`   | Another project's variables in the shell steer nothing. A generated name and its volume come back after a clean. An edit of text changes nothing; a changed setting applies once the containers and the cluster are gone. A project of 1.4 keeps its name and ports                     |
| `check`       | `silo check` gives the command's exit code and leaves nothing, also after an interrupt or `kill -9` in each step, k3d's creation and deletion included. Beside `up` of this version and of 1.4 it refuses and changes nothing. Two folders at once, one on 1.4, do not touch each other |

In `cluster`, `crash`, `interrupted`, `gone`, `release14`, `isolation` and `check`, somebody else's
container, network and named volume with a similar name must not change.

`engine` changes the engine in the store, because it cannot switch off the real
one. Docker being off is not rehearsed.

The last line says `"result":"pass"` or `"fail"`. The folder it names has each
command's output. The script removes what it made, also after a failure.
