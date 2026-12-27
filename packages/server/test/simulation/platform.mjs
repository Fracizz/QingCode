import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { encodeAccountInvite } from '@qn/protocol'
import { generateAccountKeyPair, newAccountMemberId } from '../../src/account/crypto'
import { IpcClient } from '../../src/client'
import { resolvePaths } from '../../src/paths'
import { signMember } from '../../../../apps/desktop/src/backend/account/roster'
import { HubClient, parseHubLoginCode } from '../../../../apps/desktop/src/backend/mobile/hubClient'
import { cliEnvironment } from '../cli-environment.mjs'
import { loopbackModel } from '../loopback-model.mjs'
import { join, probe, wait } from './clients.mjs'
import { startNetwork } from './network.mjs'
import { mesh } from './mesh.mjs'
import { delivery } from './delivery.mjs'

const options = JSON.parse(process.argv[2])
const manual = options.mode === 'serve'
const multiDevice = options.scenario === 'mesh'
const report = { started: new Date().toISOString(), versions: {}, tests: [] }
let phase = 'isolation'
let network

async function startHub(port) {
  const args = ['-data', resolve('hub-data'), '-host', '127.0.0.1', '-listen', '127.0.0.1:' + port, '-ports', String(port)]
  const hub = spawn('./hub', args, { stdio: 'ignore' })
  hub.once('exit', () => { console.error('Hub exited'); process.exit(1) })
  return wait('Hub', () => {
    try {
      const code = execFileSync('./hub', [...args, '-login-code'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500 })
      return parseHubLoginCode(code)
    } catch { return null }
  }, 8000)
}

async function enableNode({ ipc, cwd }, name, config, projectName) {
  await ipc.request('node.enable', { ...config, name, autostart: false }, 20_000)
  await ipc.request('node.projects.apply', { ops: [{ op: 'upsert', project: {
    path: cwd, name: projectName, trusted: true, lastOpenedAt: Date.now(),
  } }] })
  const { fingerprint } = await ipc.request('node.prepare')
  await wait('Hub online', async () => (await probe({ ...config.device, fp: fingerprint }).catch(() => null))?.memberId === config.memberId)
}

async function prepare(server, login) {
  const { ipc } = server
  const name = 'QingCode Simulation'
  const hub = new HubClient(login)
  const account = generateAccountKeyPair()
  const statements = []
  function add(member) {
    const id = newAccountMemberId()
    statements.push(signMember(account.privateKey, account.publicKey, { id, ...member }, Date.now()))
    return id
  }
  async function register({ name, fingerprint }, desktopId) {
    const { device, secret } = await wait('registration', () => hub.registerDevice(login.key, { name, fingerprint }).catch(() => null))
    const route = { host: device.host, port: device.port }
    const memberId = add({ kind: 'node', name, fingerprint, routes: [route], platform: 'linux', desktopId })
    return { memberId, secret, device: { id: device.id, ...route },
      hub: { host: login.host, port: login.port, fingerprint: login.fingerprint } }
  }
  const { fingerprint } = await ipc.request('node.prepare')
  const primary = await register({ name, fingerprint })
  const route = { host: primary.device.host, port: primary.device.port }
  await enableNode(server, name, { ...primary, accountPublicKey: account.publicKey, statements }, 'Simulation')
  const nodes = [ipc]
  let code, expires, refresh
  let publish = false
  function invite() {
    code = randomBytes(20).toString('base64url')
    expires = Date.now() + 300_000
    const link = encodeAccountInvite({ ...route, name, fp: fingerprint, code })
    if (publish) {
      writeFileSync('invite.tmp', link + '\n', { mode: 0o600 })
      renameSync('invite.tmp', 'invite.txt')
      clearTimeout(refresh)
      refresh = setTimeout(invite, 300_000)
    }
    return link
  }
  async function enroll({ id, request }) {
    const reply = (data) => ipc.request('node.enroll.reply', { id, ...data })
    if (!code || request.code !== code || Date.now() >= expires || !['phone', 'desktop'].includes(request.kind)) {
      return reply({ ok: false, error: { code: 'invalid_code', message: '加入码无效' } })
    }
    code = undefined
    const memberId = add({ kind: request.kind, name: request.name, publicKey: request.publicKey })
    // 只有平台启动阶段的模拟电脑可登记节点，手工加入的设备仍只使用已有节点。
    const node = !publish && request.kind === 'desktop' && request.node
      ? await register(request.node, memberId) : undefined
    await Promise.all(nodes.map((client) => client.request('node.roster.merge', { statements })))
    await reply({ ok: true, result: { accountPublicKey: account.publicKey, memberId, statements, node } })
    if (publish) invite()
  }
  ipc.onFrame = (frame) => {
    if (frame.t === 'evt' && frame.name === 'node.enroll.request') {
      void enroll(frame.payload).catch(() => { console.error('enrollment failed'); process.exit(1) })
    }
  }
  await ipc.request('node.enroll.listen')
  return {
    invite,
    publish() { publish = true; invite() },
    async addDesktop(machine, label) {
      const name = 'Desktop ' + label
      const { fingerprint, platform } = await machine.ipc.request('node.prepare')
      const session = await join(invite(), 'desktop', name, { name, fingerprint, platform })
      assert.ok(session.node, 'missing desktop registration')
      await enableNode(machine, name, { ...session.node, accountPublicKey: account.publicKey, statements: session.statements }, 'Project ' + label)
      nodes.push(machine.ipc)
      return { session, cwd: machine.cwd }
    },
  }
}

async function serve(port, publish) {
  const active = new Set()
  const relay = createServer((socket) => {
    const peer = connect({ port, host: '127.0.0.1', localAddress: network?.phoneAddress })
    active.add(peer)
    peer.once('close', () => active.delete(peer))
    for (const stream of [socket, peer]) {
      stream.on('error', () => stream.destroy())
      stream.on('close', () => { peer.destroy(); socket.destroy() })
    }
    socket.pipe(peer).pipe(socket)
  })
  relay.listen('relay.sock')
  await once(relay, 'listening')
  if (options.network.phone?.name === 'switch') {
    setInterval(() => {
      network.handoff()
      for (const peer of active) peer.destroy()
    }, 15_000)
  }
  publish()
  console.log('Hub 127.0.0.1:' + port, '一次性加入链接文件', resolve('invite.txt'))
  if (multiDevice) console.log('已上线 QingCode Simulation、Desktop A、Desktop B')
  console.log('仅供测试账户使用。每次加入后或五分钟后自动换码，Ctrl+C 清理。')
}

async function startMachine(directory, model) {
  const home = resolve(directory)
  mkdirSync(home, { mode: 0o700 })
  const { env, cwd, state, codexHome } = cliEnvironment(home, model.url, { readOnly: multiDevice && !manual })
  const opts = { env: { ...env, QN_NODE_LISTEN: '127.0.0.1:0' }, cwd }
  assert.equal(execFileSync(process.execPath, ['-p', 'require("os").homedir()'], opts).toString().trim(), home)
  const daemon = spawn(process.execPath, [resolve('qn-server.cjs'), 'daemon', '--state-dir', state], { ...opts, stdio: 'ignore' })
  daemon.once('exit', () => { console.error('daemon exited'); process.exit(1) })
  const ipc = await wait('daemon', () => IpcClient.connect(resolvePaths(state)).catch(() => null))
  return { ipc, opts, cwd, codexHome }
}

async function main() {
  assert.ok(Object.values(networkInterfaces()).flat().every((i) => i.internal))
  assert.equal(process.pid, 1)
  const steps = []
  const model = await loopbackModel(steps, { manual, delayMs: options.delay })
  phase = 'Hub'
  const login = await startHub(options.port)
  phase = 'daemon'
  const server = await startMachine('home', model)
  const { ipc, opts } = server
  report.server = ipc.serverVersion
  phase = 'node'
  const account = await prepare(server, login)
  // 先完成自动用例的设备注册，模拟参数只计入业务阶段。手工接入从首次连接即生效。
  phase = 'enroll'
  const computers = []
  if (multiDevice) {
    for (const label of ['A', 'B']) {
      computers.push(await account.addDesktop(await startMachine('home-' + label, model), label))
    }
  }
  const mobile = manual ? null : await join(account.invite(), 'phone')
  const computer = manual || multiDevice ? null : await join(account.invite(), 'desktop')
  phase = 'network'
  network = startNetwork(options, Number(new URL(model.url).port))
  if (manual) return serve(options.port, account.publish)
  for (const agent of options.agents) {
    phase = agent
    const info = spawnSync(agent, ['--version'], { ...opts, timeout: 12_000 })
    if (info.status !== 0) {
      const status = info.error?.code === 'ENOENT' ? 'skipped' : 'failed'
      console.log(agent, status, 'CLI unavailable')
      report.tests.push({ agent, status, reason: 'CLI unavailable' })
      continue
    }
    report.versions[agent] = info.stdout.toString().match(/\d+\.\d+\.\d+/)?.[0] ?? 'unknown'
    for (let round = 1; round <= options.repeat; round++) {
      for (const scenario of multiDevice ? ['mesh'] : ['live', 'reconnect']) {
        const started = performance.now()
        const test = { agent, round, scenario }
        try {
          const ctx = { mobile, model, steps, network, test }
          const details = scenario === 'mesh'
            ? await mesh({ ...ctx, computers, server }, agent)
            : await delivery({ ...ctx, computer, ipc }, agent, scenario === 'reconnect')
          Object.assign(test, details, { status: 'passed' })
        } catch (error) {
          test.status = 'failed'
          test.reason = reason(error)
        }
        test.elapsedMs = Math.round(performance.now() - started)
        report.tests.push(test)
        console.log(agent, round, test.scenario, test.status, test.reason ?? '')
      }
    }
  }
  report.blocked = model.blocked.length
  const passed = report.tests.every((t) => t.status === 'passed') && !report.blocked
  if (network) report.network = network.snapshot()
  if (network && passed) {
    // 请求可能在上行被全部丢弃。仅在业务用例通过时检查链路双向覆盖，保留原始失败原因。
    phase = 'network'
    for (const [link, traffic] of Object.entries(report.network.traffic)) {
      for (const stats of Object.values(traffic)) {
        if (stats.packets + stats.drops === 0) throw new Error('no traffic on ' + link)
      }
    }
  }
  finish(passed)
}

function reason(error) {
  const message = String(error?.message ?? 'unknown error').split('\n')[0]
  return /^[\w. /-]{1,80}$/.test(message) ? message : error?.name ?? 'unknown error'
}

function finish(ok) {
  writeFileSync('report.json', JSON.stringify({ ...report, ok, finished: new Date().toISOString() }, null, 2) + '\n')
  // 子进程在新的 PID 命名空间内，PID 1 退出会一起回收 daemon、网关和 Agent。
  process.exit(ok ? 0 : 1)
}

main().catch((error) => {
  report.failure = { phase, reason: reason(error) }
  console.error(report.failure)
  finish(false)
})
