import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NODE_GATEWAY_CLIENT } from '../account/control'
import { IpcClient } from '../client'
import { resolvePaths } from '../paths'

const srcDir = path.dirname(fileURLToPath(import.meta.url))
const mainEntry = path.join(srcDir, '..', 'main.ts')

type Frame = Record<string, unknown>

let root = ''
let bundle = ''
let token = ''
let daemonPid = 0
let endpoint = ''
let desktop: IpcClient
let runId = ''
const desktopFrames: Frame[] = []
let qnEnv: Record<string, string> = {}

async function connectDesktop(): Promise<void> {
  desktop = await IpcClient.connectEndpoint(endpoint, token, 3000, 'e2e-desktop')
  desktop.onFrame = (frame) => desktopFrames.push(frame)
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function qn(args: string[], locale = 'zh_CN.UTF-8'): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [bundle, 'qn', ...args], {
      cwd: root, env: { ...process.env, ...qnEnv, LC_ALL: locale }, timeout: 30_000, windowsHide: true, encoding: 'utf8',
    }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0
      resolve({ code, stdout, stderr })
    })
  })
}

describe('qn 端到端（真实 daemon）', () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-agentctl-e2e-'))
    const stateDir = path.join(root, 'state')
    bundle = path.join(root, 'qn-server.cjs')
    fs.mkdirSync(stateDir, { recursive: true })
    await build({ entryPoints: [mainEntry], outfile: bundle, bundle: true, platform: 'node', target: 'node18', format: 'cjs', logLevel: 'silent' })
    const ensured = spawnSync(process.execPath, [bundle, 'ensure', '--state-dir', stateDir], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
    if (ensured.status !== 0) throw new Error(`ensure 失败: ${ensured.stderr}`)
    const parsed = JSON.parse(ensured.stdout.trim()) as { token: string; pid: number }
    token = parsed.token
    daemonPid = parsed.pid
    endpoint = resolvePaths(stateDir).endpoint

    await connectDesktop()
    // daemon 拉起的子进程（这里用运行配置代替 Agent）继承到的 qn 环境。
    // A script task runs node directly. A command task uses a login shell, whose profile may put other directories first in PATH.
    const dump = path.join(root, 'dump-env.cjs')
    fs.writeFileSync(dump, `const keys = Object.keys(process.env).filter((k) => k.startsWith('QN_') || k.toUpperCase() === 'PATH')
console.log('ENV' + JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k]]))))
console.log('\\x1b[32mdone\\x1b[0m')
`)
    const started = await desktop.request('run.start', {
      cwd: root, label: 'dump', task: { type: 'script', target: dump },
    }) as { runId: string }
    runId = started.runId
    const output = await until(async () => {
      const result = await desktop.request('run.output', { runId }) as { running: boolean; chunks: Array<{ data: string }> }
      return result.running ? undefined : result.chunks.map((chunk) => chunk.data).join('')
    })
    const line = output.split(/\r?\n/).find((entry) => entry.startsWith('ENV')) ?? 'ENV{}'
    qnEnv = JSON.parse(line.slice(3)) as Record<string, string>
  }, 90_000)

  afterAll(async () => {
    await desktop?.request('server.shutdown').catch(() => null)
    desktop?.close()
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      try {
        process.kill(daemonPid, 0)
      } catch {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    fs.rmSync(root, { recursive: true, force: true })
  }, 30_000)

  it('starts chats only with a grant that the user gave, and cannot give itself one', async () => {
    const denied = await qn(['chat', 'start', '--grant', 'guess', '--agent', 'codex', 'task'])
    expect(denied.code).toBe(1)
    expect(denied.stderr).toContain('has not allowed')
    const agent = await IpcClient.connectEndpoint(endpoint, qnEnv.QN_AGENT_TOKEN!, 3000, 'qn')
    for (const method of ['collaboration.set', 'collaboration.get']) {
      await expect(agent.request(method, { agent: 'codex', threadId: 't', cwd: root, enabled: true })).rejects.toMatchObject({ code: 'forbidden' })
    }
    agent.close()

    expect(await desktop.request('collaboration.set', { agent: 'codex', threadId: 't', cwd: root, enabled: true, runtimes: { codex: {} } }))
      .toEqual({ enabled: true, children: [] })
    const saved = fs.readFileSync(path.join(root, 'state', 'collaboration.json'), 'utf8')
    const grant = (JSON.parse(saved) as { grant: string }[])[0]!.grant
    expect((await qn(['chat', 'list', '--grant', grant])).stdout).toContain('No chats')
    // No turn is running in that chat.
    expect((await qn(['chat', 'start', '--grant', grant, '--agent', 'codex', 'task'])).stderr).toContain('not running a turn')
    await desktop.request('schedule.pauseProject', { cwd: root })
    expect((await qn(['chat', 'list', '--grant', grant])).code).toBe(1)
  })

  it('daemon 的子进程拿到 qn 的连接信息与 PATH', () => {
    expect(qnEnv.QN_AGENT_TOKEN).toMatch(/^[0-9a-f]{48}$/)
    expect(qnEnv.QN_AGENT_TOKEN).not.toBe(token)
    expect(qnEnv.QN_ENDPOINT).toBe(endpoint)
    expect(fs.existsSync(qnEnv.QN_CLI ?? '')).toBe(true)
    const pathValue = Object.entries(qnEnv).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? ''
    expect(pathValue.startsWith(path.dirname(qnEnv.QN_CLI ?? ''))).toBe(true)
  })

  it('qn notify / qn open 广播给界面客户端', async () => {
    const notify = await qn(['notify', '构建完成', '--title', 'CI'])
    expect(notify).toMatchObject({ code: 0 })
    expect(notify.stdout).toContain('已提醒用户')
    const evt = await until(() => desktopFrames.find((f) => f.t === 'evt' && f.name === 'ui.notify'))
    expect(evt.payload).toEqual({ body: '构建完成', title: 'CI' })
    expect(JSON.parse((await qn(['notify', '构建完成', '--json'])).stdout)).toEqual({ delivered: 1 })

    const open = await qn(['open', 'src/a.ts', '--line', '3'])
    expect(open.code).toBe(0)
    const opened = await until(() => desktopFrames.find((f) => f.t === 'evt' && f.name === 'ui.open'))
    expect(opened.payload).toEqual({ path: path.resolve(root, 'src/a.ts'), line: 3 })
  })

  it('节点网关只收到提醒，转发与界面送达分开统计', async () => {
    const gateway = await IpcClient.connectEndpoint(endpoint, token, 3000, NODE_GATEWAY_CLIENT)
    const frames: Frame[] = []
    gateway.onFrame = (frame) => frames.push(frame)
    desktop.close()
    try {
      const only = await qn(['notify', '检查结果', '--json'])
      expect(JSON.parse(only.stdout)).toEqual({ delivered: 0, forwarded: 1 })
      const zh = await qn(['notify', '检查结果'])
      expect(zh.stdout).toContain('无法确认手机是否收到提醒')
      expect(zh.stdout).not.toContain('已提醒用户')
      const en = await qn(['notify', 'Check results'], 'en_US.UTF-8')
      expect(en.stdout.trim()).toBe('Forwarded to 1 node gateway. Delivery to phones cannot be confirmed.')
      const open = await qn(['open', 'src/a.ts', '--json'])
      expect(JSON.parse(open.stdout)).toEqual({ path: path.resolve(root, 'src/a.ts'), delivered: 0 })
      await gateway.request('ping')
      expect(frames.some((frame) => frame.name === 'ui.open')).toBe(false)
    } finally {
      gateway.close()
      await connectDesktop()
    }
  }, 30_000)

  it('电脑与节点网关同时在线时，提醒分别计数，且网关收到相同的标题和正文', async () => {
    const gateway = await IpcClient.connectEndpoint(endpoint, token, 3000, NODE_GATEWAY_CLIENT)
    const frames: Frame[] = []
    gateway.onFrame = (frame) => frames.push(frame)
    try {
      const mixed = await qn(['notify', '构建完成', '--title', 'CI', '--json'])
      expect(JSON.parse(mixed.stdout)).toEqual({ delivered: 1, forwarded: 1 })
      const evt = await until(() => frames.find((f) => f.t === 'evt' && f.name === 'ui.notify'))
      expect(evt.payload).toEqual({ body: '构建完成', title: 'CI' })
      const message = await qn(['notify', '检查结果'])
      expect(message.stdout).toContain('已提醒用户')
      expect(message.stdout).toContain('已转发给 1 个节点网关')
    } finally {
      gateway.close()
    }
  }, 30_000)

  it('qn run list / output 只读查看运行配置', async () => {
    const list = await qn(['run', 'list'])
    expect(list.stdout).toContain(runId)
    expect(list.stdout).toContain('dump')
    const output = await qn(['run', 'output', runId, '--tail', '1'])
    expect(output.code).toBe(0)
    expect(output.stdout).toContain('done\n--- lastSeq=')
    expect(output.stdout).not.toContain('\x1b[')
  })

  it('qn status', async () => {
    const status = await qn(['status', '--json'])
    expect(JSON.parse(status.stdout)).toMatchObject({ cwd: root })
  })

  it('agent token 只能调用白名单，且不能收发 Agent 协议消息', async () => {
    const agent = await IpcClient.connectEndpoint(endpoint, qnEnv.QN_AGENT_TOKEN ?? '', 3000, 'e2e-agent')
    try {
      await expect(agent.request('run.start', { cwd: root, task: { type: 'command', target: 'echo hi' } })).rejects.toThrow('qn 不允许调用 run.start')
      await expect(agent.request('server.shutdown')).rejects.toThrow('qn 不允许调用')
      await expect(agent.request('codex.open', {})).rejects.toThrow('qn 不允许调用')
      await expect(agent.request('fs.write', { path: path.join(root, 'x'), content: '' })).rejects.toThrow('qn 不允许调用')
      let closed = false
      agent.onClose = () => { closed = true }
      agent.send({ t: 'codex.send', msg: { id: 'approval-1', result: { decision: 'accept' } } })
      await until(() => (closed ? true : undefined))
    } finally {
      agent.close()
    }
    // 主连接不受影响。
    expect(await desktop.request('ping')).toMatchObject({ serverVersion: expect.any(String) })
  })
})
