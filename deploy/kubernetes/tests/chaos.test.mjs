// The chaos test of Editing on the Kubernetes deployment, with two instances: it kills the process of editing-0 while collaborators
// type on pages of both instances, then checks that the pages of editing-1 stayed writable, that no acknowledged edit was lost and
// that editing-0 accepted edits again within 60 s, and prints the recovery split into detection, restart with replay and rejoin.
// It reaches the gateway on a port of the kind node and kills the process from that node, so it needs kubectl, Docker and Linux;
// KUBECTL_CONTEXT picks the cluster, CHAOS_SEED replays a seed on a clean deployment.
import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { idKey } from '@gotion/crdt'
import { canonicalPageState, GotionClient, openCollaborator, planDataset, runWorkload, seedDataset } from '../../../tests/load/index.ts'

const execFile = promisify(execFileCallback)
const KUBECTL = [...(process.env.KUBECTL_CONTEXT ? ['--context', process.env.KUBECTL_CONTEXT] : []), '--namespace', 'gotion']
const NODEPORT = fileURLToPath(new URL('gateway-nodeport.yaml', import.meta.url))
const RECOVERY_MS = 60_000
const EDITORS_PER_PAGE = 3
const KEYSTROKES_PER_SECOND = 4
// A page of editing-1 takes a keystroke every 1000 / 12 ms or so: twenty in a row without an acknowledgement mean it stopped taking edits
const MAX_GAP_MS = (20 * 1_000) / (EDITORS_PER_PAGE * KEYSTROKES_PER_SECOND)

const kubectl = async (...args) => (await execFile('kubectl', [...KUBECTL, ...args])).stdout.trim()

/** The restart count, readiness and identity of the Editing container of `pod`. */
async function container(pod) {
  const [restarts, ready, id, uid, node] = (
    await kubectl('get', 'pod', pod, '-o', 'jsonpath={.status.containerStatuses[0].restartCount} {.status.containerStatuses[0].ready} {.status.containerStatuses[0].containerID} {.metadata.uid} {.spec.nodeName}')
  ).split(' ')
  return { restarts: Number(restarts), ready: ready === 'true', id: id?.replace(/^\w+:\/\//, ''), uid, node }
}

/** Opens the gateway on a port of the node and reads the public origin it checks on every WebSocket, which the node's address is not. */
async function exposeGateway() {
  await kubectl('apply', '-f', NODEPORT)
  const port = await kubectl('get', 'service', 'gateway-chaos', '-o', 'jsonpath={.spec.ports[0].nodePort}')
  const node = await kubectl('get', 'nodes', '-o', 'jsonpath={.items[0].status.addresses[?(@.type=="InternalIP")].address}')
  const config = await kubectl('get', 'deployment', 'gateway', '-o', 'jsonpath={.spec.template.spec.containers[0].envFrom[0].configMapRef.name}')
  const origin = await kubectl('get', 'configmap', config, '-o', 'jsonpath={.data.PUBLIC_ORIGIN}')
  const url = `http://${node}:${port}`
  // The gateway refuses a request with no sign-in token once the node forwards the port
  await until(async () => (await fetch(`${url}/v1/directory`, { signal: AbortSignal.timeout(2_000) }).catch(() => null))?.status === 401, performance.now() + 30_000, `the gateway on ${url}`)
  return { url, origin }
}

async function until(check, deadline, what) {
  while (!(await check())) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${typeof what === 'function' ? what() : what}`)
    await sleep(100)
  }
}

test('a crash of editing-0 under load keeps editing-1 writable, loses no acknowledged edit and recovers within 60 s', { timeout: 15 * 60_000 }, async (t) => {
  const seed = process.env.CHAOS_SEED ?? `chaos-${randomUUID()}`
  t.diagnostic(`seed ${seed}`)
  const controller = new AbortController()
  let workload
  // The editors stop before the way in goes, so a failed run does not leave them retrying a deleted Service
  t.after(async () => {
    controller.abort()
    await workload?.catch(() => {})
    await kubectl('delete', '-f', NODEPORT, '--ignore-not-found')
  })
  const gateway = await exposeGateway()

  // Two hot pages of 500 blocks on each instance, FNV-1a(P) mod 2, and three editors on each page
  const plan = planDataset({ seed, members: 4, pages: 12, blocks: 2_100, hotPages: 4, hotPageBlocks: 500, shards: 2 })
  const { manifest, cookies } = await seedDataset({ url: gateway.url, origin: gateway.origin, plan })
  const actors = manifest.members.filter((m) => m.role !== 'Viewer').map((m) => ({ index: m.index, userId: m.userId, email: m.email, cookie: cookies.get(m.email) }))
  const pages = manifest.hotPages.map((p) => p.pageId)
  assert.deepEqual(manifest.hotPages.map((p) => p.shard).sort(), [0, 0, 1, 1])

  let joined
  const ready = new Promise((resolve) => (joined = resolve))
  workload = runWorkload({
    url: gateway.url,
    origin: gateway.origin,
    pages,
    actors,
    editorsPerPage: EDITORS_PER_PAGE,
    seed,
    ratePerEditor: KEYSTROKES_PER_SECOND,
    durationMs: 10 * 60_000,
    editMode: 'keystroke',
    shards: 2,
    // Longer than the recovery bound, so a slow recovery fails on the bound rather than as a stalled editor
    drainTimeoutMs: 2 * RECOVERY_MS,
    signal: controller.signal,
    onReady: (handles) => joined(handles),
  })
  // A failure before the end is awaited below, with the rest of the workload
  workload.catch(() => {})
  const editors = await Promise.race([ready, workload.then(() => assert.fail('the workload ended before every editor joined'))])
  const crashed = editors.filter((e) => e.shard === 0)
  const surviving = editors.filter((e) => e.shard === 1)

  // Both instances acknowledge edits before the crash
  await until(() => editors.every((e) => e.collaborator.acked.length >= 5), performance.now() + 30_000, 'edits acknowledged on every page')
  const before = await container('editing-0')
  const other = await container('editing-1')
  assert.ok(before.ready && other.ready, 'both instances are ready before the crash')

  // The signals come from the node, outside the PID namespace of the container, where PID 1 ignores them. SIGSTOP first, so that every
  // editor of editing-0 has an edit sent and not yet acknowledged when it dies; then SIGKILL: the kernel closes the connections and the
  // kubelet restarts the container in the same pod, which replays its pages before it is ready again
  const pid = (await execFile('docker', ['exec', before.node, 'crictl', 'inspect', '--output', 'go-template', '--template', '{{.info.pid}}', before.id])).stdout.trim()
  assert.match(pid, /^\d+$/)
  await execFile('docker', ['exec', before.node, 'kill', '-STOP', pid])
  await until(() => crashed.every((e) => e.collaborator.pendingCount > 0), performance.now() + 5_000, 'an edit in flight on every page of editing-0')
  const killedAt = performance.now()
  await execFile('docker', ['exec', before.node, 'kill', '-KILL', pid])
  // editing-0 was surely down from when the kill returned until the start of the last poll that found it not yet ready again
  const signalledAt = performance.now()
  let readyAt
  let downUntil = signalledAt
  await until(
    async () => {
      const polledAt = performance.now()
      const now = await container('editing-0')
      readyAt = performance.now()
      const up = now.restarts > before.restarts && now.ready
      if (!up) downUntil = polledAt
      return up
    },
    killedAt + 2 * RECOVERY_MS,
    'editing-0 to restart and become ready',
  )
  // Every editor of editing-0 has a new edit, typed after it rejoined, acknowledged; then the editors go on for a while on both instances.
  // An edit sent before the crash and acknowledged again on the rejoin does not count, since Editing held it already
  const rejoin = (e) => {
    const detectedAt = e.collaborator.lifecycle.find((l) => l.type === 'reconnecting' && l.at >= killedAt)?.at
    const rejoinedAt = e.collaborator.lifecycle.find((l) => l.type === 'joined' && detectedAt !== undefined && l.at > detectedAt)?.at
    const acceptedAt = e.collaborator.acked.find((a) => rejoinedAt !== undefined && !a.viaRejoin && a.sentAt >= rejoinedAt)?.ackedAt
    return { detectedAt, rejoinedAt, acceptedAt }
  }
  await until(() => crashed.every((e) => rejoin(e).acceptedAt !== undefined), killedAt + 2 * RECOVERY_MS, () =>
    `the editors of editing-0 to write again: ${JSON.stringify(crashed.map((e) => ({ pageId: e.pageId, editor: e.editorIndex, status: e.collaborator.status, ...rejoin(e) })))}`,
  )
  const recoveredAt = Math.max(...crashed.map((e) => rejoin(e).acceptedAt))
  await sleep(5_000)
  controller.abort()
  const { report, acknowledgedByPage } = await workload

  const recovery = {
    detectionMs: Math.round(Math.max(...crashed.map((e) => rejoin(e).detectedAt)) - killedAt),
    restartWithReplayMs: Math.round(readyAt - killedAt),
    // The poll of readiness may see it a moment after the first editor rejoined
    clientRejoinMs: Math.max(0, Math.round(Math.max(...crashed.map((e) => rejoin(e).rejoinedAt)) - readyAt)),
    recoveryMs: Math.round(recoveredAt - killedAt),
  }
  t.diagnostic(JSON.stringify({ seed, recovery, totals: report.totals, pages: report.pages.map(({ pageId, shard, acked, reconnects, maxAckGapMs }) => ({ pageId, shard, acked, reconnects, maxAckGapMs })) }))

  // Editing-0 accepts edits again within the bound, for every editor of its pages
  assert.ok(recoveredAt - killedAt <= RECOVERY_MS, `editing-0 accepted edits again after ${recovery.recoveryMs} ms`)

  // The pages of editing-1 never stopped: no reconnection, edits typed and acknowledged while editing-0 was down, no long gap; its pod untouched
  for (const e of surviving) {
    assert.equal(e.collaborator.lifecycle.filter((l) => l.type === 'reconnecting').length, 0, `editor ${e.editorIndex} of ${e.pageId} on editing-1 reconnected`)
  }
  for (const page of report.pages.filter((p) => p.shard === 1)) {
    const during = acknowledgedByPage.get(page.pageId).filter((a) => a.sentAt > signalledAt && a.ackedAt < downUntil)
    assert.ok(during.length > 0, `page ${page.pageId} of editing-1 took edits while editing-0 was down`)
    assert.ok(page.maxAckGapMs < MAX_GAP_MS, `page ${page.pageId} of editing-1 stopped for ${page.maxAckGapMs} ms`)
  }
  const after = await container('editing-1')
  assert.deepEqual([after.uid, after.restarts], [other.uid, other.restarts], 'editing-1 kept running')

  // The crash hit pages with acknowledged edits and edits in flight, which were acknowledged after the rejoin; every editor converged with
  // nothing refused or dropped
  for (const page of report.pages.filter((p) => p.shard === 0)) {
    assert.ok(acknowledgedByPage.get(page.pageId).some((a) => a.ackedAt < killedAt), `page ${page.pageId} of editing-0 had acknowledged edits before the crash`)
    assert.ok(acknowledgedByPage.get(page.pageId).some((a) => a.sentAt < killedAt && a.ackedAt > signalledAt), `page ${page.pageId} of editing-0 had edits in flight at the crash, acknowledged after it`)
  }
  assert.equal(report.converged, true)
  assert.equal(report.totals.refused, 0)
  assert.equal(report.totals.dropped, 0)

  // Zero loss: a new session on each page, after the restart, holds every acknowledged keystroke with its character, its log ends where the
  // editors saw it end, and it shows the page the editors converged on
  const client = new GotionClient({ baseUrl: gateway.url, origin: gateway.origin })
  for (const page of report.pages) {
    const fresh = await openCollaborator({ url: client.sessionUrl(page.pageId), connect: (url) => client.openWebSocket(actors[0].cookie, page.pageId, url) })
    try {
      assert.equal(fresh.seq, page.finalSeq, `the log of ${page.pageId} ends at the last sequence number the editors saw`)
      const shown = new Map()
      const characters = (elements) => elements.forEach((el) => ('character' in el ? shown.set(idKey(el.id), el.character) : characters(el.elements)))
      const collect = (blocks) => blocks.forEach((b) => (characters(b.elements), collect(b.children)))
      collect(fresh.replica.blocks())
      const lost = acknowledgedByPage.get(page.pageId).filter((a) => a.operation.type !== 'insertText' || shown.get(a.idKey) !== a.operation.text)
      assert.deepEqual(lost, [], `acknowledged edits missing from ${page.pageId}`)
      const editor = editors.find((e) => e.pageId === page.pageId)
      assert.equal(canonicalPageState(fresh.replica), canonicalPageState(editor.collaborator.replica), `a new session on ${page.pageId} shows the page the editors converged on`)
    } finally {
      await fresh.leave()
    }
  }
})
