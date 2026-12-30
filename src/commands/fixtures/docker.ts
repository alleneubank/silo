import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

/**
 * A stand-in for the Docker CLI with an engine that keeps its objects as files
 * in SILO_FAKE_DOCKER. It answers only the requests silo makes.
 */
type Kind = 'container' | 'network' | 'volume'
export type FakeObject = {
  kind: Kind
  id: string
  name: string
  labels: Record<string, string>
  volumes: string[]
  ports: Record<string, { HostPort: string }[]>
  running: boolean
}

const file = (engine: string, kind: Kind, name: string) => path.join(engine, `${kind}.${name}.json`)
export const objects = (engine: string): FakeObject[] =>
  existsSync(engine)
    ? readdirSync(engine)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => JSON.parse(readFileSync(path.join(engine, name), 'utf8')))
    : []
export const addObject = (
  engine: string,
  kind: Kind,
  name: string,
  rest: Partial<FakeObject> = {},
): FakeObject => {
  mkdirSync(engine, { recursive: true })
  const id =
    kind === 'volume'
      ? name
      : createHash('sha256')
          .update(kind + name)
          .digest('hex')
  const object = { kind, id, name, labels: {}, volumes: [], ports: {}, running: true, ...rest }
  writeFileSync(file(engine, kind, name), JSON.stringify(object))
  return object
}

const fail = (message: string): never => {
  console.error(message)
  process.exit(1)
}

const main = (): void => {
  const engine = process.env.SILO_FAKE_DOCKER ?? fail('SILO_FAKE_DOCKER is not set')
  const args = Bun.argv.slice(2)
  mkdirSync(engine, { recursive: true })
  appendFileSync(path.join(engine, 'requests.log'), `${args.join(' ')}\n`)
  if (args[0] === '--host') args.splice(0, 2)
  const [kind, action, ...rest] = args as [Kind | 'context' | 'info', string, ...string[]]
  if (existsSync(path.join(engine, 'off'))) fail('Cannot connect to the Docker daemon')
  if (kind === 'context') {
    console.log('unix:///private-fixture.sock')
    return
  }
  if (kind === 'info') {
    const id = path.join(engine, 'engine-id')
    console.log(
      JSON.stringify({
        ID: existsSync(id) ? readFileSync(id, 'utf8') : 'fixture-engine',
        OSType: 'linux',
      }),
    )
    return
  }
  // With the file `switch`, the first removal meets another, empty engine at the same address.
  if (action === 'rm' && existsSync(path.join(engine, 'switch')))
    writeFileSync(path.join(engine, 'engine-id'), 'switched-engine')
  const switched =
    existsSync(path.join(engine, 'engine-id')) &&
    readFileSync(path.join(engine, 'engine-id'), 'utf8') === 'switched-engine'
  const all = switched ? [] : objects(engine).filter((object) => object.kind === kind)
  switch (action) {
    case 'ls': {
      const volume = rest.find((arg) => arg.startsWith('volume='))?.slice('volume='.length)
      if (volume !== undefined) {
        for (const { name, id, volumes } of all)
          if (volumes.includes(volume)) console.log(`${name} (${id})`)
        return
      }
      if (kind === 'network')
        console.log(
          JSON.stringify({ id: 'bridge-id', name: 'bridge', silo: '', compose: '', cluster: '' }),
        )
      for (const { id, name, labels } of all) {
        console.log(
          JSON.stringify({
            id,
            name,
            silo: labels['io.silo.project'] ?? '',
            compose: labels['com.docker.compose.project'] ?? '',
            cluster: labels['k3d.cluster'] ?? '',
          }),
        )
      }
      return
    }
    case 'inspect':
      console.log(
        JSON.stringify(
          rest
            .map((id) => all.find((object) => object.id === id) ?? fail(`No such ${kind}: ${id}`))
            .map(({ name, running, ports }) => ({
              Name: `/${name}`,
              State: { Running: running },
              HostConfig: { NetworkMode: 'bridge' },
              NetworkSettings: { Ports: ports },
            })),
        ),
      )
      return
    case 'create': {
      const labels = Object.fromEntries(
        rest.flatMap((arg, index) =>
          arg === '--label' ? [rest[index + 1]!.split('=') as [string, string]] : [],
        ),
      )
      const name = rest.at(-1)!
      if (all.some((object) => object.name === name) && kind !== 'volume')
        fail(`${kind} ${name} already exists`)
      console.log(addObject(engine, kind, name, { labels }).id)
      return
    }
    case 'rm': {
      let failed = false
      for (const id of rest.filter((arg) => !arg.startsWith('--'))) {
        const object = all.find((candidate) => candidate.id === id)
        const user =
          kind === 'volume'
            ? objects(engine).find((other) => other.volumes.includes(id))
            : undefined
        if (!object || user || existsSync(path.join(engine, `keep.${object.name}`))) {
          console.error(`cannot remove ${kind} ${id}`)
          failed = true
        } else rmSync(file(engine, kind, object.name))
      }
      if (failed) process.exit(1)
      return
    }
    default:
      fail(`Unexpected fixture request: ${args.join(' ')}`)
  }
}

if (import.meta.main) main()
