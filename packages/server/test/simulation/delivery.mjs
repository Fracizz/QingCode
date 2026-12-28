import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { desktop, phone, wait } from './clients.mjs'

export const apiPaths = { codex: '/v1/responses', claude: '/v1/messages', pi: '/v1/chat/completions' }

export function validate(messages, threadId, turnId, expected) {
  const related = messages.filter((msg) => msg.params?.threadId === threadId)
  const completed = related.filter((msg) => msg.method === 'turn/completed')
  assert.equal(completed.length, 1, 'completion count')
  assert.equal(completed[0].params.turn.id, turnId, 'turn id')
  assert.equal(completed[0].params.turn.status, 'completed', 'turn status')
  const delta = related.filter((msg) => msg.method === 'item/agentMessage/delta').map((msg) => msg.params.delta).join('')
  assert.equal(delta, expected, 'streamed reply')
}

export async function delivery(ctx, agent, disconnect) {
  const { mobile, computer, model, steps, ipc, network } = ctx
  const marker = 'QN_TEST_' + randomUUID()
  const expected = 'reply-' + randomUUID()
  const received = () => model.requests.filter((r) => r.prompt.includes(marker))
  const openPhone = (cursor) => phone({
    ...mobile, endpoint: { ...mobile.endpoint, localAddress: network?.phoneAddress },
  }, agent, cursor)
  let client, observer, release
  try {
    client = await openPhone()
    observer = await desktop(computer, agent)
    const [project] = await client.rpc('projects.list', { targetId: 'local' })
    const createId = randomUUID()
    const sendId = randomUUID()
    const { thread } = await client.send(project.id, 'thread/start', { cwd: project.path }, createId)
    const params = { threadId: thread.id, clientUserMessageId: sendId, input: [{ type: 'text', text: marker, text_elements: [] }] }
    const send = () => client.send(project.id, 'turn/start', params, sendId, createId)
    const finished = (msg) => msg.method === 'turn/completed' && msg.params.threadId === thread.id
    const step = { text: expected }
    if (disconnect || network?.pendingOutage) step.wait = new Promise((resolve) => { release = resolve })
    steps.push(step)
    const { turn } = await send()
    await wait('model request', () => received().length)
    if (!disconnect) {
      network?.beforeReply()
      release?.()
    } else {
      // 在模型返回前切断事件流，记住已收到的游标，验证只补回缺失部分。
      const cursor = Math.max(0, ...client.frames().map((f) => f.seq ?? 0))
      assert.ok(cursor > 0, 'missing event cursor')
      const status = await ipc.request('node.status')
      assert.ok(status.links.some((l) => l.memberId === mobile.memberId && l.via === 'hub'), 'missing Hub link')
      client.close()
      await wait('phone offline', async () => !(await ipc.request('node.status')).links.some((l) => l.memberId === mobile.memberId))
      release()
      await wait('desktop completion', () => observer.messages.some(finished))
      network?.handoff()
      client = await openPhone(cursor)
      // 模拟手机恢复时再次提交同一份操作，网关须返回原回执。
      assert.equal((await send()).turn.id, turn.id, 'duplicate receipt')
    }
    await wait('phone completion', () => client.frames().some((f) => finished(f.msg)))
    await wait('desktop completion', () => observer.messages.some(finished))
    const frames = client.frames()
    assert.equal(frames.some((f) => finished(f.msg) && !!f.replay === disconnect), true, 'live/replay flag')
    validate(frames.map((f) => f.msg), thread.id, turn.id, expected)
    validate(observer.messages, thread.id, turn.id, expected)
    assert.equal(received().length, 1, 'model request count')
    assert.equal(received()[0].api, apiPaths[agent], 'model API')
    assert.deepEqual(received()[0].prompt, [marker], 'input count')
    assert.equal(model.blocked.length, 0, 'external network attempt')
    return { api: received()[0].api, requests: received().length, desktop: 'completed', phone: disconnect ? 'replay' : 'live' }
  } catch (error) {
    // 超时并不能证明未送达。保留模型端已经观察到的次数，避免把回执丢失当作漏发。
    ctx.test.observedRequests = received().length
    throw error
  } finally {
    release?.()
    client?.close()
    observer?.close()
    steps.length = 0
  }
}
