import { describe, expect, test } from 'bun:test'
import path from 'node:path'
import { resolveAccountHome, type AccountAnswer, type AccountQuery } from './account_home'

// The suite's preload replaces the account lookup in this process, so the
// native lookup is observed in fresh processes that load the real module.
const nativeStorePath = (env: NodeJS.ProcessEnv): string => {
  const source = path.join(import.meta.dir, 'allocation_domain.ts')
  const result = Bun.spawnSync(
    [
      process.execPath,
      '-e',
      `import {accountStorePath} from ${JSON.stringify(source)}; console.log(accountStorePath())`,
    ],
    {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({
    exitCode: 0,
    stderr: '',
  })
  return result.stdout.toString().trim()
}

test('native account store is invariant under a scrubbed HOME', () => {
  const scrubbed = nativeStorePath({
    ...process.env,
    HOME: '/unrelated-invoking-home',
    SILO_PORT_REGISTRY_DIR: '/unrelated-old-registry',
  })
  expect(scrubbed).toBe(nativeStorePath(process.env))
  expect(path.isAbsolute(scrubbed)).toBe(true)
  expect(scrubbed).not.toContain('/unrelated-invoking-home')
})

const answer = (exitCode: number, stdout: string): AccountAnswer => ({
  exitCode,
  stdout: Buffer.from(stdout),
})

/** Answers in order, repeating the last one once the script runs out. */
const scripted = (platform: AccountQuery['platform'], answers: AccountAnswer[]): AccountQuery => {
  let next = 0
  return {
    platform,
    uid: 501,
    lookup: () => answers[Math.min(next++, answers.length - 1)]!,
    pause: () => {},
  }
}

// A dscacheutil miss exits 0 without a dir: line; getent exits 2 for a key it cannot find.
const platforms: {
  platform: AccountQuery['platform']
  found: AccountAnswer
  missing: AccountAnswer
  home: string
}[] = [
  {
    platform: 'darwin',
    found: answer(
      0,
      'name: dev\npassword: ********\nuid: 501\ngid: 20\ndir: /Users/dev\nshell: /bin/zsh\ngecos: Dev\n\n',
    ),
    missing: answer(0, ''),
    home: '/Users/dev',
  },
  {
    platform: 'linux',
    found: answer(0, 'dev:x:501:20:Dev:/home/dev:/bin/bash\n'),
    missing: answer(2, ''),
    home: '/home/dev',
  },
]

describe.each(platforms)('account home on $platform', ({ platform, found, missing, home }) => {
  test('a single missing answer is retried and the lookup proceeds', () => {
    expect(resolveAccountHome(scripted(platform, [missing, found]))).toBe(home)
  })

  test('an answer that stays missing refuses', () => {
    expect(() => resolveAccountHome(scripted(platform, [missing]))).toThrow(
      expect.objectContaining({ code: 'ACCOUNT_UNAVAILABLE' }),
    )
  })
})

test('an ambiguous answer refuses without waiting for another', () => {
  const twoHomes = answer(0, 'dir: /Users/dev\n\ndir: /Users/other\n')
  const query = scripted('darwin', [twoHomes, platforms[0]!.found])
  expect(() => resolveAccountHome(query)).toThrow('Native account home is missing or ambiguous')
})
