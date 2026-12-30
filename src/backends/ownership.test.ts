import { expect, test } from 'bun:test'
import type { DockerObject } from './docker'
import { ownedAs } from './ownership'

const marks = { projectId: 'our-id', composeName: 'localnet-dev', cluster: 'localnet-dev' }
const object = (
  kind: DockerObject['kind'],
  name: string,
  labels: Partial<DockerObject> = {},
): DockerObject => ({ kind, name, id: name, silo: '', compose: '', cluster: '', ...labels })

const cases: [string, DockerObject, ReturnType<typeof ownedAs>][] = [
  ["a container with silo's label", object('container', 'db', { silo: 'our-id' }), 'project'],
  [
    'a Compose network under our name',
    object('network', 'localnet-dev_default', { compose: 'localnet-dev' }),
    'project',
  ],
  [
    'a container of a cluster with our name',
    object('container', 'k3d-localnet-dev-tools', { cluster: 'localnet-dev' }),
    'k3d',
  ],
  [
    "the cluster's network, which has both labels",
    object('network', 'k3d-localnet-dev', { silo: 'our-id', cluster: 'localnet-dev' }),
    'k3d',
  ],
  [
    "the cluster's image cache",
    object('volume', 'k3d-localnet-dev-images', { silo: 'our-id', cluster: 'localnet-dev' }),
    'image-cache',
  ],
  ['a container that only has our name', object('container', 'localnet-dev-web-1'), null],
  [
    'a Compose project whose name begins with ours',
    object('container', 'localnet-dev2-web-1', { compose: 'localnet-dev2' }),
    null,
  ],
  [
    'another cluster',
    object('container', 'k3d-localnet-dev2-server-0', { cluster: 'localnet-dev2' }),
    null,
  ],
  ['another silo project', object('container', 'db', { silo: 'their-id' }), null],
  [
    'a named Compose volume of ours',
    object('volume', 'localnet-dev_data', { compose: 'localnet-dev' }),
    null,
  ],
  [
    "a volume with silo's label and another name",
    object('volume', 'data', { silo: 'our-id' }),
    null,
  ],
  [
    "a volume with the cache's name and no label",
    object('volume', 'k3d-localnet-dev-images'),
    null,
  ],
]
test.each(cases)('%s', (_, candidate, expected) => {
  expect(ownedAs(candidate, marks)).toBe(expected)
})

test('without a cluster, no k3d object is ours', () => {
  expect(
    ownedAs(object('container', 'k3d-x-server-0', { cluster: 'x', silo: 'our-id' }), {
      ...marks,
      cluster: undefined,
    }),
  ).toBeNull()
})
