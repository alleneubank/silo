## What

<!-- One or two sentences: the change as a user of silo sees it. -->

## Why

<!-- The problem, with the issue link. -->

## How

<!-- Three to five points. Name anything surprising. -->

## Rollout

<!-- Reaches users with the next npm release. Order and dependencies, if any. -->

- **Requires:** None
- **Holds:** None

## Risk

<!-- What breaks if this is wrong, who notices, and how fast. -->

## Verify after release

<!-- The command to run with the published version and what it should print. -->

## Rollback

<!-- Projects pin an earlier version. Name anything one-way, such as the store's format. -->

## Evidence

<!-- Checks that ran, what was tried with the trial build, and what was not checked. -->

- [ ] An older silo still works with the same `~/.silo`, or is told to upgrade
- [ ] Nothing is deleted that silo cannot tell is its own
- [ ] An existing `silo.toml`, env file and JSON reader still work
- [ ] User-facing change: changeset added, `docs/` and the plugin skill updated
