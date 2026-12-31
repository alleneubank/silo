import { logger } from '../utils/logger'
import { buildEnvVars } from './env'
import { ProjectOperation } from './lease_store'

/** Whether a variable would let the invoking shell choose what silo, Tilt's port, Compose or k3d do. */
const steersSetup = (name: string): boolean =>
  name.startsWith('COMPOSE_') ||
  name.startsWith('K3D_') ||
  name === 'SILO_PROFILE' ||
  name === 'TILT_PORT'

/**
 * What the project's record puts into its env file. A record that cannot be
 * read here counts as none: the command that follows can repair the store, or
 * reports what is wrong with it.
 */
const recordedValues = (root: string): Record<string, string> => {
  try {
    const allocation = ProjectOperation.inspect(root)?.allocation
    return allocation ? buildEnvVars(allocation.state, allocation.urls) : {}
  } catch (error) {
    logger.verbose(
      `Cannot compare the shell with the project's record: ${error instanceof Error ? error.message : String(error)}`,
    )
    return {}
  }
}

/**
 * Removes those variables from silo's own environment, so that no hook, Tilt
 * or k3d process can inherit them; silo sets the project's own values for each.
 * Names the ones that the project itself did not put into the shell.
 */
export const dropShellSettings = (root: string): void => {
  const dropped = Object.entries(process.env).filter(([name]) => steersSetup(name))
  if (dropped.length === 0) return
  for (const [name] of dropped) delete process.env[name]
  const own = recordedValues(root)
  const foreign = dropped
    .filter(([name, value]) => own[name] !== value)
    .map(([name]) => name)
    .sort()
  if (foreign.length === 0) return
  const profileHint = foreign.includes('SILO_PROFILE')
    ? ' To choose a profile, use --profile with env, up, ci or check.'
    : ''
  logger.warn(
    `Ignored variables from this shell or a .env file: ${foreign.join(', ')}. The project's setup comes from silo.toml.${profileHint}`,
  )
}
