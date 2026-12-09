// Stage only the shipped files so Chrome can load the extension alongside the upstream checkout.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = await mkdtemp(join(tmpdir(), 'gemini-synapse-'))
const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'))
const resources = manifest.web_accessible_resources.flatMap(record => record.resources)
const files = new Set([
  'manifest.json', 'THIRD_PARTY_LICENSES.md', manifest.background.service_worker,
  ...Object.values(manifest.icons), ...manifest.content_scripts.flatMap(record => record.js),
])
for (const resource of resources) {
  if (resource.endsWith('/*')) {
    const folder = resource.slice(0, -2)
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      if (entry.isFile()) files.add(join(folder, entry.name))
    }
  } else files.add(resource)
}
for (const file of files) {
  const destination = join(output, file)
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(join(root, file), destination)
}
console.log(output)
