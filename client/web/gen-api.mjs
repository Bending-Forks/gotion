// Generates the TypeScript types of the client API of each service from its OpenAPI specification, into src/api/generated/: they are committed and never edited by hand (ADR-08).
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import openapiTS, { astToString } from 'openapi-typescript'

const services = new URL('../../services/', import.meta.url)
const types = []
for (const service of readdirSync(services)) {
  const spec = new URL(`${service}/api/openapi.yaml`, services)
  if (existsSync(spec)) types.push([`src/api/generated/${service}.ts`, astToString(await openapiTS(spec))])
}
// The folder holds only generated files: emptied once every specification has compiled, so the types of a removed one go with it
const folder = new URL('./src/api/generated/', import.meta.url)
rmSync(folder, { recursive: true, force: true })
mkdirSync(folder)
for (const [out, ts] of types) {
  writeFileSync(new URL(out, import.meta.url), ts)
  console.log(out)
}
