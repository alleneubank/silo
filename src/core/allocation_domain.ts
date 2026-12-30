import path from 'node:path'
import { SiloError } from '../utils/errors'
import {
  resolveAccountHome,
  type AccountAnswer,
  type AccountPlatform,
  type AccountQuery,
} from './account_home'

const nativeQuery = (): AccountQuery => {
  const uid = process.geteuid?.()
  if (uid === undefined)
    throw new SiloError('Account identity requires Linux or macOS', 'ACCOUNT_UNAVAILABLE')
  let platform: AccountPlatform
  let command: string[]
  if (process.platform === 'linux') {
    platform = 'linux'
    command = ['/usr/bin/getent', 'passwd', String(uid)]
  } else if (process.platform === 'darwin') {
    platform = 'darwin'
    command = ['/usr/bin/dscacheutil', '-q', 'user', '-a', 'uid', String(uid)]
  } else throw new SiloError('Account identity requires Linux or macOS', 'ACCOUNT_UNAVAILABLE')
  // This synchronous identity lookup cannot run JS cancellation handlers. Its
  // five-second bound yields back to the command; terminal signals must not
  // kill the lookup and masquerade as a failure of the account database.
  const lookup = (): AccountAnswer =>
    Bun.spawnSync(command, {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 5000,
      detached: true,
    })
  return { platform, uid, lookup, pause: Bun.sleepSync }
}

let resolvedHome: string | undefined

/**
 * Bun 1.4.5 userInfo().homedir follows HOME; query the native account database.
 * The answer is fixed for the process, so a run waiting for a slot reuses it
 * instead of asking directory services again on every poll.
 */
export const accountHome = (): string => {
  resolvedHome ??= resolveAccountHome(nativeQuery())
  return resolvedHome
}

/** HOME scrubbing cannot split an account's allocation authority. */
export const accountStorePath = (): string => path.join(accountHome(), '.silo', 'leases.sqlite')
