// Generates the TypeScript types of the events Editing publishes from the JSON Schema of their bodies in api/events/, and of the envelope of every event from api/envelope.schema.json at the root of the repository, into src/adapters/events/: they are committed and never edited by hand (ADR-08).
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { compileFromFile } from 'json-schema-to-typescript'

const events = new URL('./api/events/', import.meta.url)
// Git drops the folder with its last schema
const schemas = existsSync(events) ? readdirSync(events).filter((f) => f.endsWith('.json')).map((f) => new URL(f, events)) : []
const types = []
for (const schema of [...schemas, new URL('../../api/envelope.schema.json', import.meta.url)]) {
  const out = `src/adapters/events/${schema.pathname.split('/').pop().replace(/(\.schema)?\.json$/, '.ts')}`
  types.push([out, await compileFromFile(fileURLToPath(schema), { cwd: fileURLToPath(new URL('.', schema)), additionalProperties: false })])
}
// The folder holds only generated files: emptied once every schema has compiled, so the types of a deleted schema go with it
const folder = new URL('./src/adapters/events/', import.meta.url)
rmSync(folder, { recursive: true, force: true })
mkdirSync(folder)
for (const [out, ts] of types) {
  writeFileSync(new URL(out, import.meta.url), ts)
  console.log(out)
}
