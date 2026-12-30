import { appendGithubEnv } from '../core/env'
import { storedConfig } from '../core/allocation'
import { buildTiltCiArgv, tiltCi } from '../backends/tilt'
import { resolveGithubEnvPath, shouldExportCiEnv, withCiEnv } from '../utils/ci'
import { assertPublishedPorts } from '../backends/ownership'
import type { PortCheck } from '../backends/port_listeners'
import { withAllocation, withStart } from './prepare'

export const ci = async (
  name: string | undefined,
  options: {
    config: string
    force: boolean
    profile: string | undefined
    timeout: string | undefined
    exportCi: boolean
    tiltArgs: string[]
    executorEntrypoint?: string
    onPortCheck?: (check: PortCheck) => void
  },
): Promise<boolean> => {
  const sink = shouldExportCiEnv(options.exportCi) ? resolveGithubEnvPath(options.exportCi) : null
  await withAllocation(
    name,
    options,
    async (owner, allocation) => {
      const config = storedConfig(allocation)
      const args = {
        timeout: options.timeout,
        extraArgs: options.tiltArgs,
        webMode: config.tilt?.webMode,
        managesPort: config.ports.TILT_PORT !== undefined,
      }
      buildTiltCiArgv(args)
      await withStart(owner, options.onPortCheck, async (env) => {
        if (sink) appendGithubEnv(owner, sink)
        await tiltCi(owner, withCiEnv(env), args)
        await assertPublishedPorts(owner)
      })
    },
    (config) => {
      buildTiltCiArgv({
        timeout: options.timeout,
        extraArgs: options.tiltArgs,
        webMode: config.tilt?.webMode,
        managesPort: config.ports.TILT_PORT !== undefined,
      })
    },
  )
  return true
}
