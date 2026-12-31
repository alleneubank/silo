import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const script = (name: string): string => JSON.stringify(path.join(import.meta.dir, name))

/**
 * Puts stand-ins for Tilt, Docker and k3d into `bin`. Files in the project's
 * folder steer them. Without SILO_FAKE_DOCKER, each project has its own engine
 * in its folder `engine`.
 */
export const installStandIns = (bin: string): void => {
  mkdirSync(bin, { recursive: true })
  const install = (name: string, lines: string[]) =>
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${lines.join('\n')}\n`, { mode: 0o755 })
  const engine = 'export SILO_FAKE_DOCKER="${SILO_FAKE_DOCKER:-$PWD/engine}"'
  install('docker', [
    engine,
    'if test -f cancel-probe; then echo $$ > probe.pid; printf ready > probe-ready; exec sleep 60; fi',
    'if test -f setup-block; then echo $$ > setup.pid; printf ready > setup-ready; sleep 3; fi',
    // Stops before the request whose text is in the file, as a kill in the middle of a start would.
    `if test -f block-docker && printf '%s' "$*" | grep -q "$(cat block-docker)"; then printf ready > ready; exec sleep 60; fi`,
    // Holds the request until the file is gone.
    `if test -f hold-docker && printf '%s' "$*" | grep -q "$(cat hold-docker)"; then printf ready > held; while test -f hold-docker; do sleep 0.05; done; fi`,
    `exec ${JSON.stringify(process.execPath)} ${script('docker.ts')} "$@"`,
  ])
  install('k3d', [engine, `exec ${JSON.stringify(process.execPath)} ${script('k3d.ts')} "$@"`])
  install('tilt', [
    engine,
    `if test -f planned-container; then ${JSON.stringify(process.execPath)} ${script('tilt_container.ts')}; fi`,
    'if test -f record-env; then env > tilt-env; fi',
    'printf ready > ready',
    'if test -f loud-ci; then yes tilt-log | head -c 1100000; fi',
    'if test -f quick-ci; then exit 0; fi',
    'if test -f failing-ci; then exit 1; fi',
    'exec sleep 60',
  ])
}
