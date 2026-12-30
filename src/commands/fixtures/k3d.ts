import { existsSync, writeFileSync } from 'node:fs'
import { addObject } from './docker'

/** Creates what `k3d cluster create` creates; with a file `block-k3d` it stops after its tools container. */
const engine = process.env.SILO_FAKE_DOCKER!
const [group, action, cluster = '', ...rest] = Bun.argv.slice(2)
if (group === 'kubeconfig' && action === 'get') {
  console.log(
    `apiVersion: v1\nkind: Config\nclusters:\n- name: k3d-${cluster}\n  cluster:\n    server: https://127.0.0.1:6443\n`,
  )
} else if (group === 'cluster' && action === 'create') {
  const labels = { app: 'k3d', 'k3d.cluster': cluster }
  addObject(engine, 'container', `k3d-${cluster}-tools`, {
    labels,
    volumes: [`k3d-${cluster}-images`],
  })
  writeFileSync('ready', 'ready')
  if (existsSync('block-k3d')) await Bun.sleep(60_000)
  addObject(engine, 'container', `k3d-${cluster}-server-0`, { labels })
  addObject(engine, 'container', `k3d-${cluster}-serverlb`, { labels })
  const registry = rest[rest.indexOf('--registry-create') + 1]
  if (rest.includes('--registry-create'))
    addObject(engine, 'container', registry!.split(':')[0]!, { labels })
} else throw new Error(`Unexpected k3d request: ${Bun.argv.slice(2).join(' ')}`)
