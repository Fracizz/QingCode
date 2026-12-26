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
import { delivery } from './delivery.mjs'

const options = JSON.parse(process.argv[2])
const manual = options.mode === 'serve'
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

async function prepare(ipc, login, cwd) {
  const name = 'QingCode Simulation'
  const hub = new HubClient(login)
  const { fingerprint } = await ipc.request('node.prepare')
  const { device, secret } = await wait('registration', () => hub.registerDevice(login.key, { name, fingerprint }).catch(() => null))
  const route = { host: device.host, port: device.port }
  const account = generateAccountKeyPair()
  const statements = []
  function add(member) {
    const id = newAccountMemberId()
    statements.push(signMember(account.privateKey, account.publicKey, { id, ...member }, Date.now()))
    return id
  }
  const memberId = add({ kind: 'node', name, fingerprint, routes: [route], platform: 'linux' })
  await ipc.request('node.enable', {
    accountPublicKey: account.publicKey, memberId, name, autostart: false, statements, secret,
    device: { id: device.id, ...route }, hub: { host: login.host, port: login.port, fingerprint: login.fingerprint },
  }, 20_000)
  await ipc.request('node.projects.apply', { ops: [{ op: 'upsert', project: {
    path: cwd, name: 'Simulation', trusted: true, lastOpenedAt: Date.now(),
  } }] })
  await wait('Hub online', async () => (await probe({ ...route, fp: fingerprint }).catch(() => null))?.memberId === memberId)
  let code, expires, refresh
  function invite() {
    code = randomBytes(20).toString('base64url')
    expires = Date.now() + 300_000
    const link = encodeAccountInvite({ ...route, name, fp: fingerprint, code })
    if (manual) {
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
    await ipc.request('node.roster.merge', { statements })
    await reply({ ok: true, result: { accountPublicKey: account.publicKey, memberId, statements } })
    if (manual) invite()
  }
  ipc.onFrame = (frame) => {
    if (frame.t === 'evt' && frame.name === 'node.enroll.request') {
      void enroll(frame.payload).catch(() => { console.error('enrollment failed'); process.exit(1) })
    }
  }
  await ipc.request('node.enroll.listen')
  return invite
}

async function serve(port, invite) {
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
  invite()
  console.log('Hub 127.0.0.1:' + port, '一次性加入链接文件', resolve('invite.txt'))
  console.log('仅供测试账户使用。每次加入后或五分钟后自动换码，Ctrl+C 清理。')
}

async function main() {
  assert.ok(Object.values(networkInterfaces()).flat().every((i) => i.internal))
  assert.equal(process.pid, 1)
  const steps = []
  const model = await loopbackModel(steps, { manual, delayMs: options.delay })
  const home = resolve('home')
  mkdirSync(home, { mode: 0o700 })
  const { env, cwd, state } = cliEnvironment(home, model.url)
  const opts = { env: { ...env, QN_NODE_LISTEN: '127.0.0.1:0' }, cwd }
  assert.equal(execFileSync(process.execPath, ['-p', 'require("os").homedir()'], opts).toString().trim(), home)
  phase = 'Hub'
  const login = await startHub(options.port)
  phase = 'daemon'
  const daemon = spawn(process.execPath, [resolve('qn-server.cjs'), 'daemon', '--state-dir', state], { ...opts, stdio: 'ignore' })
  daemon.once('exit', () => { console.error('daemon exited'); process.exit(1) })
  const ipc = await wait('daemon', () => IpcClient.connect(resolvePaths(state)).catch(() => null))
  report.server = ipc.serverVersion
  phase = 'node'
  const invite = await prepare(ipc, login, cwd)
  // 先完成自动用例的设备注册，模拟参数只计入业务阶段。手工接入从首次连接即生效。
  phase = 'enroll'
  const mobile = manual ? null : await join(invite(), 'phone')
  const computer = manual ? null : await join(invite(), 'desktop')
  phase = 'network'
  network = startNetwork(options, Number(new URL(model.url).port))
  if (manual) return serve(options.port, invite)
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
      for (const disconnect of [false, true]) {
        const started = performance.now()
        const test = { agent, round, scenario: disconnect ? 'reconnect' : 'live' }
        try {
          const details = await delivery({ mobile, computer, ipc, model, steps, network, test }, agent, disconnect)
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
