// Generates the TypeScript types of the events Editing publishes from the JSON Schema of their bodies in api/events/, and of the envelope of every event from api/envelope.schema.json at the root of the repository, into src/adapters/events/: they are committed and never edited by hand (ADR-08).
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { compileFromFile } from 'json-schema-to-typescript'

// The folder holds only generated files, so it starts empty and the types of a deleted schema go with it
const folder = new URL('./src/adapters/events/', import.meta.url)
rmSync(folder, { recursive: true, force: true })
mkdirSync(folder)
const events = new URL('./api/events/', import.meta.url)
const schemas = readdirSync(events).filter((f) => f.endsWith('.json')).map((f) => new URL(f, events))
for (const schema of [...schemas, new URL('../../api/envelope.schema.json', import.meta.url)]) {
  const out = `src/adapters/events/${schema.pathname.split('/').pop().replace(/(\.schema)?\.json$/, '.ts')}`
  const types = await compileFromFile(fileURLToPath(schema), { cwd: fileURLToPath(new URL('.', schema)), additionalProperties: false })
  writeFileSync(new URL(out, import.meta.url), types)
  console.log(out)
}
