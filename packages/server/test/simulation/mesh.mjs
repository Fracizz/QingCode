import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectKeys, reconcileProjects } from '../../../../apps/desktop/src/backend/account/projectMerge'
import {
  emptyAccessMemory, getAccessMode, rememberAccessMode, turnAccessOverride,
} from '../../../../apps/desktop/src/renderer/src/features/access/accessModel'
import { desktop, discover, phone, wait } from './clients.mjs'
import { apiPaths, validate } from './delivery.mjs'

async function routes(session, computers) {
  const nodes = await discover(session)
  assert.equal(nodes.length, 3, 'node count')
  assert.equal(new Set(nodes.map((n) => n.fingerprint)).size, 3, 'duplicate certificate')
  const forOwner = (id) => {
    const node = nodes.find((n) => n.desktopId === id)
    assert.ok(node, 'missing node binding')
    return node
  }
  return { A: forOwner(computers[0].session.memberId), B: forOwner(computers[1].session.memberId), server: forOwner(undefined) }
}

// 模拟用户导入后在当前电脑确认信任，不能沿用节点的信任或同步回其他电脑。
async function importProject(client, targetId, cwd) {
  const remote = await client.projects()
  assert.deepEqual(remote.map((p) => p.path), [cwd], 'wrong desktop project')
  const input = { targetId, remote, planned: new Map(), acceptsTrust: false, owner: false, addNew: false, createId: randomUUID }
  const imported = reconcileProjects({ ...input, projects: [], adopt: projectKeys([cwd]) })
  const [project] = imported.projects
  assert.equal(project.trusted, false, 'inherited trust')
  const synced = reconcileProjects({ ...input, projects: [{ ...project, trusted: true }], base: imported.snapshot })
  assert.equal(synced.projects[0].trusted, true, 'lost local trust')
  return synced.projects[0]
}

// 只读本轮临时 HOME 中 Codex 自己记录的 turn_context，核对远端实际采用的沙箱。
function sandboxFor(home, threadId, turnId) {
  const dir = join(home, 'sessions')
  const file = readdirSync(dir, { recursive: true }).find((name) => name.endsWith(threadId + '.jsonl'))
  if (!file) return
  for (const line of readFileSync(join(dir, file), 'utf8').split('\n').slice(0, -1)) {
    const row = JSON.parse(line)
    if (row.type === 'turn_context' && row.payload.turn_id === turnId) return row.payload.sandbox_policy?.type
  }
}

async function sendTurn(ctx, threadId, send, observers, access) {
  const { agent, model, steps, network } = ctx
  const marker = 'QN_TEST_' + randomUUID()
  const expected = 'reply-' + randomUUID()
  const received = () => model.requests.filter((r) => r.prompt.includes(marker))
  // 同一对话可有多轮，只核对本次发送之后新到的事件。
  const cursors = observers.map((read) => read().length)
  const step = { text: expected }
  let release
  if (network?.pendingOutage) step.wait = new Promise((resolve) => { release = resolve })
  steps.push(step)
  try {
    const { turn } = await send('turn/start', { threadId, clientUserMessageId: randomUUID(),
      input: [{ type: 'text', text: marker, text_elements: [] }], ...access })
    await wait('model request', () => received().length)
    network?.beforeReply()
    release?.()
    for (const [index, read] of observers.entries()) {
      await wait('mesh completion', () => read().some((m) => m.method === 'turn/completed' && m.params.turn.id === turn.id))
      validate(read().slice(cursors[index]), threadId, turn.id, expected)
    }
    assert.equal(received().length, 1, 'model request count')
    assert.equal(received()[0].api, apiPaths[agent], 'model API')
    assert.equal(received()[0].prompt.filter((m) => m === marker).length, 1, 'duplicate input')
    return turn.id
  } finally {
    release?.()
    steps.length = 0
  }
}

export async function mesh(ctx, agent) {
  const { computers, server, mobile, network, test, model } = ctx
  const start = model.requests.length
  const count = () => model.requests.slice(start).filter((r) => r.prompt.length).length
  const clients = []
  let viewer
  const directions = []
  const peerThreads = new Set()
  const open = async (node, cwd) => {
    const client = await desktop(await node.login(), agent, { open: true })
    clients.push(client)
    const project = await importProject(client, node.id, cwd)
    return { client, project }
  }
  const visit = async (node, cwd) => {
    if (viewer) {
      viewer.close()
      network?.handoff()
    }
    viewer = await phone(await node.login(network?.phoneAddress), agent)
    assert.ok(!viewer.frames().some((f) => peerThreads.has(f.msg.params?.threadId)), 'cross-node replay')
    const projects = await viewer.rpc('projects.list', { targetId: 'local' })
    assert.deepEqual(projects.map((p) => p.path), [cwd], 'wrong phone project')
    return projects[0]
  }
  const live = () => viewer.frames().filter((f) => !f.replay).map((f) => f.msg)
  const turn = (...args) => sendTurn({ ...ctx, agent }, ...args)
  try {
    test.phase = 'discovery'
    const [a, b, phoneRoutes] = await Promise.all([...computers.map((c) => c.session), mobile].map((s) => routes(s, computers)))
    const toB = await open(a.B, computers[1].cwd)
    const toA = await open(b.A, computers[0].cwd)
    // 两条连接同时保持订阅，检查一个节点上的事件不会被另一台电脑的节点收到。
    for (const [direction, target, peer, other] of [['A->B', phoneRoutes.B, toB, toA], ['B->A', phoneRoutes.A, toA, toB]]) {
      test.phase = direction
      const { client, project } = peer
      await visit(target, project.path)
      const { thread } = await client.send('thread/start', { cwd: project.path })
      await turn(thread.id, client.send, [() => client.messages, live])
      peerThreads.add(thread.id)
      await other.client.projects() // 用同一连接上的下一次响应确认已处理此前的事件。
      assert.ok(!other.client.messages.some((m) => m.params?.threadId === thread.id), 'cross-node event')
      directions.push(direction)
    }
    test.phase = 'phone->server'
    const project = await visit(phoneRoutes.server, server.cwd)
    const creation = randomUUID()
    const { thread } = await viewer.send(project.id, 'thread/start', { cwd: project.path }, creation)
    const send = (method, params) => viewer.send(project.id, method, params, params.clientUserMessageId, creation)
    const first = await turn(thread.id, send, [live])
    directions.push(test.phase)
    test.phase = 'A->server'
    const { client, project: imported } = await open(a.server, server.cwd)
    const { client: observer } = await open(b.server, server.cwd)
    const resumed = await client.send('thread/resume', { threadId: thread.id, cwd: imported.path })
    assert.equal(resumed.thread.id, thread.id, 'wrong resumed thread')
    let access
    if (agent === 'codex') {
      assert.ok(client.accessModes, 'missing access modes')
      const address = { targetId: imported.targetId, agent, threadId: thread.id }
      const memory = rememberAccessMode(emptyAccessMemory, address, 'auto')
      assert.equal(getAccessMode(memory, address), 'auto', 'lost access selection')
      assert.equal(getAccessMode(memory, { ...address, targetId: a.B.id }), 'default', 'cross-node access')
      access = turnAccessOverride(agent, getAccessMode(memory, address))
    }
    const turnId = await turn(thread.id, client.send, [() => client.messages, () => observer.messages, live], access)
    if (agent === 'codex') {
      const baseline = sandboxFor(server.codexHome, thread.id, first)
      assert.equal(baseline, 'read-only', 'initial sandbox')
      const sandbox = await wait('turn context', () => sandboxFor(server.codexHome, thread.id, turnId), 5000)
      assert.equal(sandbox, 'workspace-write', 'remote sandbox')
      test.access = { baseline, selection: 'auto', sandbox }
    }
    directions.push(test.phase)
    assert.equal(model.blocked.length, 0, 'external network attempt')
    assert.equal(count(), directions.length, 'unexpected model traffic')
    delete test.phase
    return { nodes: 3, directions, phone: ['B', 'A', 'server'], api: apiPaths[agent], requests: count() }
  } catch (error) {
    test.observedRequests = count()
    throw error
  } finally {
    viewer?.close()
    for (const client of clients) client.close()
  }
}
