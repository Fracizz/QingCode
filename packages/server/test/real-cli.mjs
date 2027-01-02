import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { build } from 'esbuild'
import { cliEnvironment } from './cli-environment.mjs'
import { loopbackModel } from './loopback-model.mjs'

if (process.env.QN_REAL_CLI !== '1') throw new Error('Set QN_REAL_CLI=1 in an isolated test environment')
if (Object.values(os.networkInterfaces()).flat().some((iface) => !iface.internal)) {
  throw new Error('Run in a disposable environment with loopback networking only')
}
const src = fileURLToPath(new URL('../src/', import.meta.url))
const windows = process.platform === 'win32'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-cli-'))
const file = (name) => path.join(root, name)
const require = createRequire(import.meta.url)
const bundle = async (name, contents) => build({
  stdin: { contents, resolveDir: src, loader: 'ts' }, outfile: file(name), bundle: true,
  platform: 'node', target: 'node18', format: 'cjs', define: { 'import.meta.url': '__url' },
  banner: { js: "const __url = require('node:url').pathToFileURL(__filename).href;" },
})

async function wait(label, read, ms = 25_000) {
  const end = Date.now() + ms
  do {
    const result = read()
    if (result) return result
    await sleep(25)
  } while (Date.now() < end)
  throw new Error('Timeout: ' + label)
}

async function connect(state) {
  const { resolvePaths, readToken, FrameDecoder, encodeFrame, PROTOCOL_VERSION } = require(file('wire.cjs'))
  const paths = resolvePaths(state)
  const token = await wait('daemon', () => readToken(paths) && fs.existsSync(paths.daemonJson) && readToken(paths))
  const socket = net.createConnection(paths.endpoint)
  const frames = []
  const decoder = new FrameDecoder()
  socket.on('data', (buf) => frames.push(...decoder.push(buf)))
  socket.on('error', () => socket.destroy())
  const send = (frame) => socket.write(encodeFrame(frame))
  send({ t: 'hello', protocol: PROTOCOL_VERSION, token, client: { name: 'fixture', version: '0.0.1' } })
  await wait('hello', () => frames.find((f) => f.t === 'welcome'))
  let seq = 0
  async function call(method, params, agent) {
    const id = ++seq
    send(agent ? { t: 'codex.send', agent, msg: { id, method, params } } : { t: 'req', id, method, params })
    const frame = await wait(method, () => frames.find((f) => agent ? f.msg?.id === id : f.t === 'res' && f.id === id))
    const result = agent ? frame.msg : frame
    if (result.error) throw new Error(method + ' ' + result.error.message)
    return result.result
  }
  const reply = (agent, msg) => send({ t: 'codex.send', agent, msg })
  return { call, reply, frames, close: () => socket.destroy() }
}

async function terminal(client, fixture, cwd, kind, runtime, text, from) {
  const { termId } = await client.call('term.open', { cwd, cols: 120, rows: 35, agent: { kind, runtime, from } })
  let position = 0
  let output = ''
  const write = (s, shortcut) => client.call('term.write', { termId, data: Buffer.from(s).toString('base64'), shortcut })
  // Claude 的选择菜单也有 ❯，只认带版本信息和上下分隔线的输入框。
  const promptReady = () => kind === 'claude'
    ? /Claude\s+Code\s+v\d/.test(output) && /─+\s*❯\s*─+/.test(output)
    : output.includes('›')
  try {
    const end = Date.now() + 12_000
    while (Date.now() < end) {
      const events = client.frames.slice(position)
      position = client.frames.length
      for (const f of events) {
        if (f.name !== 'term.data' || f.payload.termId !== termId) continue
        const chunk = Buffer.from(f.payload.data, 'base64').toString()
        if (chunk.includes('\x1b[6n')) await write('\x1b[1;1R')
        output += chunk.replace(/\x1b\[[?<>0-9;:]*[a-zA-Z]/g, ' ')
      }
      if (/Resume\s+paused\s+goal\?.*Resume\s+goal.*Leave\s+paused/is.test(output)) {
        const count = fixture.requests.length
        await assert.rejects(write(text + '\r'), /请先在终端选择/)
        // 模拟快捷键的两帧，旧客户端不带标记且即使正文被拒也会补发回车。
        for (const shortcut of [true, undefined]) {
          await assert.rejects(write(text, shortcut), /请先在终端选择/)
          await sleep(250)
          await assert.rejects(write('\r', shortcut), /请先在终端选择/)
        }
        await sleep(500)
        assert.equal(fixture.requests.length, count)
        console.log('Paused menu rejected combined and split writes without new model requests')
        assert.deepEqual(fixture.blocked, [])
        console.log('OK paused goal protected')
        return
      }
      if (!from && (kind === 'pi' ? output.includes('fixture') : promptReady() && Date.now() > end - 9000)) break
      await sleep(60)
    }
    if (from) throw new Error('Paused goal menu was not reproduced')
    if (!(kind === 'pi' ? output.includes('fixture') : promptReady()) || /trust\s+this|sign\s+in|login\s+required|custom\s+api\s+key/i.test(output)) {
      throw new Error('unready PTY, external requests: ' + JSON.stringify(fixture.blocked))
    }
    await sleep(500)
    await write(text)
    await sleep(250)
    await write('\r')
    await sleep(1000)
    const received = () => fixture.requests.filter((r) => r.prompt.includes(text))
    await wait('PTY delivery', () => received().length, 12_000)
    await sleep(700)
    assert.equal(received().length, 1)
    assert.deepEqual(fixture.blocked, [])
    console.log('OK terminal', kind)
  } finally {
    await client.call('term.close', { termId })
  }
}

async function run(agent, index, mode) {
  const home = fs.mkdtempSync(file(agent + '-'))
  const steering = mode === 'steer' || mode === 'retry-steer'
  const lifecycle = steering || mode === 'stop' || mode === 'recover'
  const wake = mode === 'wake'
  const steerTool = mode === 'steer-tool'
  const collaborate = mode === 'collaborate'
  // The Agent reads its grant from the message, starts a chat through the real qn command and waits for the answer.
  const delegating = (input) => {
    if (!input.includes('QN_TEST_' + agent + '_')) return { text: input.includes('QN_TEST_child') ? 'QN_TEST_answer' : 'fixture ok' }
    const grant = /--grant ([\w-]+)/.exec(input)?.[1]
    const id = /([0-9a-f]{8})  running/.exec(input)?.[1]
    if (input.includes('QN_TEST_answer')) return { text: 'finished' }
    const command = id ? `qn chat read ${id} --grant ${grant} --wait 30` : `qn chat start --grant ${grant} --agent ${agent} QN_TEST_child`
    return { tool: { name: 'Bash', input: { command, description: 'fixture' } } }
  }
  const fixture = await loopbackModel(collaborate ? delegating : wake ? [{ tool: { name: 'ScheduleWakeup', input: { delaySeconds: 60, reason: 'fixture', prompt: 'fixture' } } }]
    : steerTool ? [{ tool: { name: 'Bash', input: { command: 'sleep 20; echo done', description: 'fixture' } } }]
    : mode.startsWith('retry') ? [{ error: 429 }] : [{ delay: lifecycle ? 1800 : 250 }])
  let daemon, client
  try {
    const { env, state, cwd, codexHome, claudeConfigDir, pi } = cliEnvironment(home, fixture.url)
    if (agent === 'claude' && mode === 'terminal') {
      // 仅在一次性目录预置空测试项目的引导状态。使用回环服务的占位值，不在终端代答鉴权或信任提示。
      fs.writeFileSync(path.join(claudeConfigDir, '.claude.json'), JSON.stringify({
        hasCompletedOnboarding: true, theme: 'dark', projects: { [cwd]: { hasTrustDialogAccepted: true } },
      }))
      delete env.ANTHROPIC_API_KEY
      env.ANTHROPIC_AUTH_TOKEN = 'fixture'
      env.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL = '1'
      // 标题生成会把同一条提问再提交给后台模型，干扰恰好一次的校验。
      env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1'
    }
    if (agent === 'pi' && mode === 'extension') {
      fs.mkdirSync(path.join(pi, 'extensions'))
      fs.writeFileSync(path.join(pi, 'extensions', 'slow.ts'), `
        export default async function () { await new Promise(resolve => setTimeout(resolve, 1200)) }
      `)
    }
    const opts = { env, cwd, windowsHide: true }
    // 在子进程验证 HOME，拒绝回退到当前用户目录。仅固定的 CLI 名允许执行。
    const check = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("os").homedir())'], opts)
    assert.equal(check.stdout.toString(), home)
    const version = spawnSync(agent, ['--version'], { ...opts, shell: windows, timeout: 12000 })
    if (version.error?.code === 'ENOENT' || (windows && version.status === 1 && spawnSync('where.exe', [agent], opts).status === 1)) {
      console.log('SKIP', agent, 'not installed')
      return
    }
    assert.equal(version.status, 0, agent + ' --version')
    console.log(agent, version.stdout.toString().trim(), index, mode)
    daemon = spawn(process.execPath, [file('daemon.cjs'), state], { ...opts, detached: !windows, stdio: 'ignore' })
    client = await connect(state)
    const runtime = agent === 'claude' ? { claudeConfigDir, claudeSdk: true } : agent === 'codex' ? { codexHome } : {}
    await client.call('codex.open', { agent, ...runtime })
    await client.call('codex.attach', { agent, sinceSeq: 0 })
    const { thread } = await client.call('thread/start', { cwd }, agent)
    const text = 'QN_TEST_' + agent + '_' + index
    if (mode === 'terminal') return await terminal(client, fixture, cwd, agent, runtime, text)
    if (collaborate) {
      // The chat has to exist before the user can allow this.
      await client.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'QN_TEST_first', text_elements: [] }] }, agent)
      await wait('first turn', () => client.frames.some((f) => f.msg?.method === 'turn/completed'))
      await client.call('collaboration.set', { agent, threadId: thread.id, cwd, enabled: true, runtimes: { [agent]: agent === 'claude' ? { claudeConfigDir } : { codexHome } } })
      client.frames.length = 0
      const approvals = setInterval(() => {
        for (const frame of client.frames) {
          if (!frame.msg?.method?.endsWith('/requestApproval') || frame.answered) continue
          frame.answered = true
          client.reply(agent, { id: frame.msg.id, result: { decision: 'accept' } })
        }
      }, 50)
      try {
        await client.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }] }, agent)
        const done = await wait('delegating turn', () => client.frames.find((f) => f.msg?.method === 'turn/completed' && f.msg.params.threadId === thread.id), 45_000)
        assert.equal(done.msg.params.turn.status, 'completed')
      } finally {
        clearInterval(approvals)
      }
      const { children } = await client.call('collaboration.get', { agent, threadId: thread.id })
      assert.equal(children.length, 1)
      assert.equal(children[0].status, 'completed')
      assert.deepEqual((await client.call('collaboration.get', { agent, threadId: children[0].threadId })).parent, { agent, threadId: thread.id })
      const child = fixture.requests.filter((r) => r.prompt.includes('QN_TEST_child') && !r.prompt.includes(text))
      assert.equal(child.length, 1)
      assert.ok(!JSON.stringify(child[0].input).includes('--grant'), 'a started chat must not learn the grant')
      assert.ok(fixture.requests.at(-1).prompt.includes('QN_TEST_answer'), 'the answer did not return to the first chat')
      assert.deepEqual(fixture.blocked, [])
      console.log('OK', agent, mode)
      return
    }
    const start = () => client.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }] }, agent)
    const { turn } = await start()
    if (steerTool) {
      const answered = new Set()
      const approvals = setInterval(() => {
        for (const { msg } of client.frames) {
          if (!msg?.method?.endsWith('/requestApproval') || answered.has(msg.id)) continue
          answered.add(msg.id)
          client.reply(agent, { id: msg.id, result: { decision: 'accept' } })
        }
      }, 50)
      try {
        await wait('running command', () => client.frames.some((f) => f.msg?.method === 'item/started' && f.msg.params.item.type === 'commandExecution'))
        await sleep(1000)
        const at = Date.now()
        await client.call('turn/steer', { threadId: thread.id, expectedTurnId: turn.id,
          input: [{ type: 'text', text: 'QN_TEST_steer', text_elements: [] }] }, agent)
        await wait('steering input', () => fixture.requests.some((r) => r.prompt.includes('QN_TEST_steer')), 40_000)
        const elapsed = Date.now() - at
        console.log('Steer reached the model after', elapsed, 'ms while a 20 s command was running')
        assert.ok(elapsed < 12_000, 'the steer waited for the command')
        await wait('background task', () => client.frames.some((f) => f.msg?.method === 'qingcode/backgroundTasks/updated' && f.msg.params.tasks.length))
        assert.deepEqual(fixture.blocked, [])
        console.log('OK', agent, mode)
        return
      } finally {
        clearInterval(approvals)
      }
    }
    if (lifecycle) {
      await wait('in flight', () => fixture.requests.some((r) => r.prompt.includes(text)))
      if (mode === 'recover') {
        const threadId = thread.id
        const recover = params => client.call('qingcode/thread/recover', { threadId, ...params }, agent)
        assert.deepEqual(await recover({ mode: 'retry', turnId: turn.id, model: 'gpt-5.4' }), { threadId, reconnected: true })
        assert.equal(fixture.requests.filter(r => r.prompt.includes(text)).length, 1)
        const send = async (model, label) => {
          const result = await client.call('turn/start', { threadId, model, input: [{ type: 'text', text: label, text_elements: [] }] }, agent)
          const end = await wait(label, () => client.frames.find(f => f.msg?.method === 'turn/completed' &&
            f.msg.params.threadId === threadId && f.msg.params.turn.id === result.turn.id))
          assert.equal(end.msg.params.turn.status, 'completed')
          assert.equal(fixture.requests.filter(r => r.prompt.includes(label)).length, 1)
        }
        await send('gpt-5.4', 'QN_TEST_retried')
        assert.deepEqual(await recover({ mode: 'switch', model: 'gpt-5.4-mini' }), { threadId, reconnected: true })
        await send('gpt-5.4-mini', 'QN_TEST_switched')
        assert.ok(fixture.requests.at(-1).prompt.includes('QN_TEST_retried'))
        assert.deepEqual(fixture.blocked, [])
        console.log('OK', agent, mode)
        return
      }
      if (steering) {
        if (mode === 'retry-steer') {
          await sleep(200)
          assert.equal(fixture.requests.filter((r) => r.prompt.includes(text)).length, 1)
        }
        await client.call('turn/steer', { threadId: thread.id, expectedTurnId: turn.id,
          input: [{ type: 'text', text: 'QN_TEST_steer', text_elements: [] }] }, agent)
      } else await client.call('turn/interrupt', { threadId: thread.id, turnId: turn.id }, agent)
    }
    const completed = () => client.frames.filter((f) => f.msg?.method === 'turn/completed' && f.msg.params.threadId === thread.id)
    const done = await wait('turn/completed', () => completed()[0], 45_000)
    assert.equal(done.msg.params.turn.status, mode === 'stop' ? 'interrupted' : 'completed', done.msg.params.turn.error?.message)
    if (lifecycle || mode === 'queue') {
      if (steering) {
        await wait('steering input', () => fixture.requests.some((r) => r.prompt.includes('QN_TEST_steer')))
        assert.equal(fixture.requests.filter((r) => r.prompt.includes('QN_TEST_steer')).length, 1)
      } else if (mode === 'queue') {
        // 排队消息须等空闲，原始提问可能出现在下一轮的上下文中，按新消息核对。
        await client.call('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'QN_TEST_next', text_elements: [] }] }, agent)
        const next = await wait('queued turn', () => completed()[1])
        assert.equal(next.msg.params.turn.status, 'completed')
        assert.equal(fixture.requests.filter((r) => r.prompt.includes('QN_TEST_next')).length, 1)
      } else assert.equal(fixture.requests.filter((r) => r.prompt.includes(text)).length, 1)
      assert.deepEqual(fixture.blocked, [])
      console.log('OK', agent, mode)
      return
    }
    const received = () => fixture.requests.filter((r) => r.prompt.includes(text))
    assert.equal(received().length, wake || mode === 'retry' ? 2 : 1)
    assert.ok(received().every((r) => r.prompt.length === 1))
    if (mode === 'paused') {
      const goal = await client.call('thread/goal/set', { threadId: thread.id, objective: 'fixture', origin: 'user', status: 'paused' }, agent)
      assert.equal(goal.goal.status, 'paused')
      await client.call('thread/unsubscribe', { threadId: thread.id }, agent)
      await client.call('server.shutdown')
      client.close()
      await wait('daemon exit', () => daemon.exitCode !== null || daemon.signalCode !== null)
      daemon = spawn(process.execPath, [file('daemon.cjs'), state], { ...opts, detached: !windows, stdio: 'ignore' })
      client = await connect(state)
      return await terminal(client, fixture, cwd, agent, runtime, 'QN_TEST_resumed', thread.id)
    }
    client.close()
    client = undefined
    if (wake) await wait('wakeup', () => received().length >= 3, 150_000)
    client = await connect(state)
    await client.call('codex.open', { agent, ...runtime })
    await client.call('codex.attach', { agent, sinceSeq: 0 })
    await wait('replay', () => completed().length === (wake ? 2 : 1))
    assert.equal(received().length, wake ? 3 : mode === 'retry' ? 2 : 1)
    assert.deepEqual(fixture.blocked, [], 'external network attempt')
    console.log('OK', agent, received().length)
  } finally {
    await client?.call('server.shutdown').catch(() => {})
    client?.close()
    if (daemon?.pid) {
      if (daemon.exitCode === null && !daemon.signalCode) await Promise.race([once(daemon, 'exit'), sleep(2000, undefined, { ref: false })])
      if (windows && daemon.exitCode === null) spawnSync('taskkill.exe', ['/pid', String(daemon.pid), '/t', '/f'])
      else if (!windows) { try { process.kill(-daemon.pid, 'SIGKILL') } catch {} }
    }
    fixture.close()
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
}

try {
  await bundle('wire.cjs', "export { resolvePaths, readToken } from './paths'; export { FrameDecoder, encodeFrame, PROTOCOL_VERSION } from '@qn/protocol'")
  await bundle('daemon.cjs', `
    import { runDaemon } from './daemon'
    import { createClaudeHost } from './claude/bridge'
    import { runQn } from './agentctl/cli'
    if (process.argv[2] === 'qn') runQn(process.argv.slice(3), { env: process.env, cwd: process.cwd(), stdout: console.log, stderr: console.error })
      .then((code) => { process.exitCode = code }, (error) => { console.error(error); process.exitCode = 1 })
    else runDaemon({ stateDir: process.argv[2], version: '0.0.1', idleTimeoutMs: 3500, idleCheckMs: 200,
      createClaudeHost: hub => createClaudeHost(hub, { idleTimeoutMs: 3000 }) })
  `)
  const repeat = Number(process.env.QN_REPEAT ?? 1)
  const scenario = process.env.QN_SCENARIO ?? 'delivery'
  const agents = ['codex', 'claude', 'pi']
  assert.ok(Number.isSafeInteger(repeat) && repeat > 0)
  assert.ok(process.argv.slice(2).every((agent) => agents.includes(agent)))
  assert.ok(['delivery', 'wake', 'retry', 'retry-steer', 'terminal', 'extension', 'paused', 'queue', 'stop', 'steer', 'steer-tool', 'recover', 'collaborate'].includes(scenario))
  for (let i = 1; i <= repeat; i++) {
    for (const agent of agents) {
      if (process.argv.length > 2 && !process.argv.includes(agent)) continue
      if (scenario === 'recover' && agent !== 'codex') continue
      if (scenario === 'steer-tool' && agent !== 'claude') continue
      await run(agent, i, scenario)
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
}
