// The check of the monitoring stack of an installation: Prometheus pulls every service and both instances of Editing, the measures a
// browser sends through the HTTPS entry point reach it, the rules of the SLOs pass their tests and load, and Grafana reads it, with the
// dashboard and the alerts of the SLOs. Run it once install.sh has finished, like smoke.test.mjs, with kubectl on the cluster, which
// KUBECTL_CONTEXT picks (deploy/README.md)
import assert from 'node:assert/strict'
import { execFile as execFileCallback, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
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

/**
 * The answer of the HTTP API of Grafana, asked from its own pod as admin, to a GET, or to a POST of body. The password stays in the pod: the
 * shell of the container reads it from the environment the Secret gives it, and sends it in a header, where any character may go.
 */
const grafana = async (path, body) => JSON.parse(await exec('deploy/grafana', 'sh', '-c',
  'wget -qO- --header "Authorization: Basic $(printf "admin:%s" "$GF_SECURITY_ADMIN_PASSWORD" | base64 | tr -d "\n")" ' +
  (body ? '--header "Content-Type: application/json" --post-data "$2" ' : '') + '"http://localhost:3000$1"',
  'sh', path, ...(body ? [JSON.stringify(body)] : [])))

/** The series that Grafana finds for a PromQL query now, each as its labels and its value, null when Prometheus answers NaN. */
const query = async (expr) => (await grafana('/api/ds/query', { from: 'now-5m', to: 'now', queries: [{ refId: 'A', datasource: { uid: 'prometheus' }, expr, instant: true }] }))
  .results.A.frames?.filter((frame) => frame.data?.values?.[1]?.length).map((frame) => ({ labels: frame.schema.fields[1].labels ?? {}, value: frame.data.values[1][0] })) ?? []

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
  const health = await grafana('/api/datasources/uid/prometheus/health')
  assert.equal(health.status, 'OK', health.message)
})

test('the rules of the SLOs pass their tests with the promtool of Prometheus, and load there', { timeout: 2 * WAIT }, async () => {
  // The tests reach the pod on its standard input, and test the rules mounted there
  const tests = await readFile(new URL('monitoring/slos.test.yml', import.meta.url))
  const run = spawnSync('kubectl', [...KUBECTL, 'exec', '-i', 'prometheus-0', '--', 'promtool', 'test', 'rules', '/dev/stdin'], { input: tests, encoding: 'utf8', timeout: 30_000 })
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}${run.error ?? ''}`)
  let rules
  await eventually('every rule evaluated', async () => {
    rules = (await prometheus('rules')).groups.flatMap((group) => group.rules)
    return rules.length > 0 && rules.every((rule) => rule.health === 'ok')
  }, WAIT).catch((error) => assert.fail(`${error.message}: ${JSON.stringify(rules.filter((rule) => rule.health !== 'ok'))}`))
})

test('Grafana has the dashboard of the SLOs with data in every query, the SLIs of the measures of the client, and the alerts evaluated', { timeout: 4 * WAIT }, async () => {
  const { dashboard } = await grafana('/api/dashboards/uid/gotion-slos')
  const queries = dashboard.panels.flatMap((panel) => panel.targets.map((target) => ({ panel: panel.title, expr: target.expr })))
  let empty
  await eventually('a series for every query of the dashboard', async () => {
    empty = []
    for (const q of queries) if ((await query(q.expr)).length === 0) empty.push(q)
    return empty.length === 0
  }, WAIT).catch((error) => assert.fail(`${error.message}: ${JSON.stringify(empty)}`))

  // The measures sent above make an SLI for each SLO of the client; QA-04 has one only after an instance of Editing went down and came back
  const slos = (await query('slo:target')).map((series) => series.labels.slo).filter((slo) => !slo.startsWith('QA-04'))
  assert.equal(slos.length, 5, slos.join(', '))
  let missing
  await eventually('an SLI for each SLO of the client', async () => {
    const slis = await query('1 - avg_over_time(slo:errors:rate5m[30d]) / avg_over_time(slo:events:rate5m[30d])')
    missing = slos.filter((slo) => typeof slis.find((series) => series.labels.slo === slo)?.value !== 'number')
    return missing.length === 0
  }, WAIT).catch((error) => assert.fail(`${error.message}: ${missing.join(', ')}`))

  // Grafana evaluates each alert once a minute
  let rules
  await eventually('both alerts of the SLOs evaluated with no error', async () => {
    rules = (await grafana('/api/prometheus/grafana/api/v1/rules')).data.groups.flatMap((group) => group.rules)
    return ['SLO fast burn', 'SLO slow burn'].every((name) => rules.some((rule) => rule.name === name && rule.health === 'ok' && !rule.lastEvaluation.startsWith('0001')))
  }, 2 * WAIT).catch((error) => assert.fail(`${error.message}: ${JSON.stringify(rules?.map(({ name, health, lastError, lastEvaluation }) => ({ name, health, lastError, lastEvaluation })))}`))
})
