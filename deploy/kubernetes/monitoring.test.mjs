// The check of the monitoring stack of an installation: Prometheus pulls every service and both instances of Editing, the measures a
// browser sends through the HTTPS entry point reach it, and Grafana reads it. Run it once install.sh has finished, like smoke.test.mjs,
// with kubectl on the cluster, which KUBECTL_CONTEXT picks (deploy/README.md)
import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { call, eventually, user } from '../compose/tests/system.mjs'

const execFile = promisify(execFileCallback)
const KUBECTL = [...(process.env.KUBECTL_CONTEXT ? ['--context', process.env.KUBECTL_CONTEXT] : []), '--namespace', 'gotion']
const WAIT = 60_000

/** Runs a command in a container of the cluster and returns what it printed; a command that hangs fails. */
const exec = async (target, ...command) => (await execFile('kubectl', [...KUBECTL, 'exec', target, '--', ...command], { timeout: 15_000 })).stdout

/** The data of an answer of the HTTP API of Prometheus, asked from its own pod. */
const prometheus = async (path) => JSON.parse(await exec('prometheus-0', 'wget', '-qO-', `http://localhost:9090/api/v1/${path}`)).data

test('Prometheus pulls every service, the gateway and both instances of Editing', { timeout: 2 * WAIT }, async () => {
  const want = [
    'account account:8080',
    'discussion discussion:8080',
    'editing editing-0',
    'editing editing-1',
    'gateway gateway:8080',
    'membership membership:8080',
    'notification notification:8080',
  ]
  let targets
  await eventually('every target up', async () => {
    // An instance of Editing by its ordinal, whatever the domain of the cluster in its absolute name
    targets = (await prometheus('targets?state=active')).activeTargets
      .map((t) => `${t.labels.job} ${t.labels.instance.replace(/^(editing-\d+)\.editing\.gotion\.svc\..+\.:8080$/, '$1')} ${t.health}`).sort()
    return targets.every((t) => t.endsWith(' up')) && targets.length === want.length
  }, WAIT).catch((error) => assert.fail(`${error.message}: ${targets}`))
  assert.deepEqual(targets, want.map((t) => `${t} up`))
})

test('the four measures of the client reach Prometheus, and Grafana reads it', { timeout: 2 * WAIT }, async () => {
  const measures = ['render', 'ack', 'remoteRender', 'interactive']
  // How many times each measure has arrived, over both instances of Editing
  const counts = async () => {
    const series = (await prometheus(`query?query=${encodeURIComponent('sum by (measure) (editing_client_seconds_count)')}`)).result
    return Object.fromEntries(measures.map((m) => [m, Number(series.find((s) => s.metric.measure === m)?.value[1] ?? 0)]))
  }
  const before = await counts()
  const browser = await user('monitoring')
  // The body the measure sender of the web client posts; Editing takes it for any page id, since a measure changes no page
  const sent = await call(browser, 'POST', `/v1/pages/${randomUUID()}/measures`, { measures: measures.map((measure) => ({ measure, seconds: 0.05 })) })
  assert.equal(sent.status, 204, sent.body)
  await eventually('the four series of editing_client_seconds', async () => {
    const after = await counts()
    return measures.every((m) => after[m] > before[m])
  }, WAIT)
  // The password of admin stays in the pod: the shell of the container reads it from the environment the Secret gives it, and sends it in a header, where any character may go
  const health = JSON.parse(await exec('deploy/grafana', 'sh', '-c',
    'wget -qO- --header "Authorization: Basic $(printf "admin:%s" "$GF_SECURITY_ADMIN_PASSWORD" | base64 | tr -d "\n")" http://localhost:3000/api/datasources/uid/prometheus/health'))
  assert.equal(health.status, 'OK', health.message)
})
