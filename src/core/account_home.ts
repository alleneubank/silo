import path from 'node:path'
import { SiloError } from '../utils/errors'

export type AccountPlatform = 'linux' | 'darwin'

/** What one directory-services query for the account returned. */
export type AccountAnswer = { exitCode: number | null; stdout: Buffer }

export type AccountQuery = {
  platform: AccountPlatform
  uid: number
  lookup: () => AccountAnswer
  pause: (ms: number) => void
}

const ANSWER_BYTES_MAX = 64 * 1024
/** getent's documented exit status for a key the database does not hold. */
const GETENT_KEY_NOT_FOUND = 2
/**
 * Directory services can briefly answer without the account under host load.
 * A missing answer is asked again after each delay; one that stays missing refuses.
 */
const MISSING_ANSWER_RETRY_DELAYS_MS = [100, 400] as const

/** The account's home, or null when directory services answered without the account. */
const homeFrom = ({ platform, uid }: AccountQuery, answer: AccountAnswer): string | null => {
  if (platform === 'linux' && answer.exitCode === GETENT_KEY_NOT_FOUND) return null
  if (answer.exitCode !== 0 || answer.stdout.byteLength > ANSWER_BYTES_MAX)
    throw new SiloError(
      'Cannot query native account home; refusing a split allocation domain',
      'ACCOUNT_UNAVAILABLE',
    )
  const output = answer.stdout.toString('utf8')
  const homes =
    platform === 'linux'
      ? output
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const fields = line.split(':')
            return fields.length === 7 && fields[2] === String(uid) ? fields[5] : undefined
          })
      : [...output.matchAll(/^dir: (.+)$/gm)].map((match) => match[1])
  if (homes.length === 0) return null
  const home = homes[0]
  if (homes.length !== 1 || !home || !path.isAbsolute(home) || home.includes('\0'))
    throw new SiloError('Native account home is missing or ambiguous', 'ACCOUNT_UNAVAILABLE')
  return home
}

/** Reads the account's home from directory services, refusing a missing or ambiguous answer. */
export const resolveAccountHome = (query: AccountQuery): string => {
  for (let attempt = 0; ; attempt += 1) {
    const home = homeFrom(query, query.lookup())
    if (home !== null) return home
    const delayMs = MISSING_ANSWER_RETRY_DELAYS_MS[attempt]
    if (delayMs === undefined)
      throw new SiloError('Native account home is missing or ambiguous', 'ACCOUNT_UNAVAILABLE')
    query.pause(delayMs)
  }
}
