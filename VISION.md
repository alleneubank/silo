# silo: vision

The owner's intent for silo as a whole. Quoted lines are the owner's words
with their date. Behavior is specified in [SPEC.md](SPEC.md).

## For whom

Developers and coding agents who run several projects, or several checkouts of
one project, on the same computer.

## End goal

> hermetic, isolated configuration for projects (2026-12-29)

The same folder and the same `silo.toml` give the same setup, whatever shell
starts it. Only port numbers may differ. Variables that steer silo, Tilt's
port, Compose or k3d come from silo; other variables, such as secrets, pass through.

## The rule for cleanup

Never touch anything that belongs to someone else. After a crash, the next run
cleans up silo's own leftovers. (Agreed 2026-12-29: "yes that matches, the
next run cleans up our leftovers".)

## Taste

- **Refuse, or leave it to the next run, before adding a mechanism.**

  > why would we bother trying to prevent a user who is doing too many things
  > and accidentally blocks themself? (2026-12-29)

- **No hidden state machines.** silo stores facts: what it started, how that
  ended, what exists. It works out the state from them in one place.
- **Little to set up.**

  > silo should handle this automatically for users per-project, optionally
  > per-host. (2026-11-18)

  > lets build that into silo then rather than requriing another CLI
  > (2026-11-20)

- **What every project needs belongs in silo.** On cleanup after a check:

  > yes it should move into silo (2026-12-29)

## What silo must not become

- A defense against forged records or rare coincidences. It prevents
  accidents between people and tools that cooperate.
- A sandbox, a container runtime, or a service that runs in the background.
- Something a project has to wrap in its own code to be usable.
