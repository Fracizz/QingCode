// Linux 上仅给测试子进程开放回环网络。父进程负责清理，常驻时只转发 Hub 的 TLS 字节流。
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { parseNetworks } from '../packages/server/test/simulation/network.mjs'
import { buildServerBundle } from '../packages/server/build.mjs'

const { positionals: [mode, ...agents], values } = parseArgs({ allowPositionals: true, options: {
  phone: { type: 'string' }, desktop: { type: 'string' }, model: { type: 'string' },
  scenario: { type: 'string', default: 'delivery' },
  repeat: { type: 'string', default: '1' }, report: { type: 'string' },
  port: { type: 'string', default: '0' }, 'delay-ms': { type: 'string', default: '0' }, help: { type: 'boolean' },
} })
const repeat = Number(values.repeat)
const port = Number(values.port)
const delay = Number(values['delay-ms'])
const names = ['codex', 'claude', 'pi']
if (values.help || !['run', 'serve'].includes(mode) || agents.some((a) => !names.includes(a)) ||
    !['delivery', 'mesh'].includes(values.scenario) || !Number.isSafeInteger(repeat) || repeat < 1 || !Number.isInteger(port) || port < 0 || port > 65535 ||
    !Number.isInteger(delay) || delay < 0 || delay > 60_000 ||
    (mode === 'run' ? port || delay : agents.length || repeat !== 1 || values.report)) {
  console.log('node scripts/simulate.mjs run [codex claude pi] [--repeat 1] [--report file.json]\nnode scripts/simulate.mjs serve [--port 0] [--delay-ms 0]')
  console.log('可选 --scenario delivery|mesh --phone PROFILE --desktop PROFILE --model PROFILE')
  console.log('normal | mobile | weak | extreme | intermittent | switch (仅手机)')
  console.log('自定义示例 --phone weak,rtt=300,jitter=30,loss=2,up=512,down=1000')
  process.exit(values.help ? 0 : 2)
}
let network
try { network = parseNetworks(values) } catch (error) {
  console.error(error.message)
  process.exit(2)
}
if (process.platform !== 'linux') throw new Error('需要支持 unshare 的 Linux')
if (values.report && existsSync(values.report)) throw new Error('报告已存在，请指定新文件')
const repo = fileURLToPath(new URL('../', import.meta.url))
const disk = statfsSync(tmpdir())
const temp = disk.bavail * disk.bsize < 256 * 1024 ** 2 ? '/var/tmp' : tmpdir()
const dir = mkdtempSync(join(temp, 'qn-sim-'))
const sockets = new Set()
let child, listener, interrupted
function stop(signal) {
  interrupted = signal
  // unshare 等待 PID 1 时可能屏蔽 SIGTERM。这里只结束本次 detached 子进程组。
  if (child?.pid && child.exitCode === null && !child.signalCode) {
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop)

try {
  execFileSync('go', ['build', '-o', join(dir, 'hub'), '.'], {
    cwd: join(repo, 'apps/hub'), env: { ...process.env, TMPDIR: dir }, stdio: 'inherit',
  })
  const version = JSON.parse(readFileSync(join(repo, 'packages/server/package.json'))).version
  await buildServerBundle(dir, version)
  await build({ entryPoints: [join(repo, 'packages/server/test/simulation/platform.mjs')],
    outfile: join(dir, 'platform.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node22' })
  // 常驻时宿主和隔离网络用相同端口，加入链接可以原样用于本机或同端口的 USB 转发。
  listener = createServer((socket) => {
    const peer = connect(join(dir, 'relay.sock'))
    for (const s of [socket, peer]) {
      sockets.add(s)
      s.on('error', () => s.destroy())
      s.on('close', () => { sockets.delete(s); peer.destroy(); socket.destroy() })
    }
    socket.pipe(peer).pipe(socket)
  })
  listener.listen(port, '127.0.0.1')
  await once(listener, 'listening')
  const options = {
    mode, scenario: values.scenario, delay, network, hostNet: readlinkSync('/proc/self/ns/net'), agents: agents.length ? [...new Set(agents)] : names,
    repeat, port: listener.address().port,
  }
  if (mode === 'run') listener.close()
  if (!interrupted) {
    child = spawn('unshare', ['-Urnpf', '--mount-proc', '--kill-child', 'sh', '-ec',
      'ip link set lo up; exec "$1" platform.cjs "$2"', 'qn-sim', process.execPath, JSON.stringify(options)], {
      cwd: dir, stdio: 'inherit', detached: true, env: { PATH: process.env.PATH, HOME: dir, LANG: 'C.UTF-8' },
    })
    const [code] = await once(child, 'exit')
    process.exitCode = interrupted ? 130 : code ?? 1
    if (mode === 'run' && !interrupted) {
      const report = resolve(values.report ?? dir + '.json')
      const output = join(dir, 'report.json')
      const data = existsSync(output) ? readFileSync(output)
        : JSON.stringify({ ok: false, failure: { phase: 'platform', reason: 'unexpected exit', code } }) + '\n'
      if (!existsSync(output)) process.exitCode = 1
      writeFileSync(report, data, { flag: 'wx', mode: 0o600 })
      console.log('报告', report)
    }
  }
} finally {
  if (listener?.listening) listener.close()
  for (const socket of sockets) socket.destroy()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
