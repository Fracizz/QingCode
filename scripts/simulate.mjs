// Linux 上仅给测试子进程开放回环网络。父进程负责清理，常驻时只转发 Hub 的 TLS 字节流。
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { buildServerBundle } from '../packages/server/build.mjs'

const { positionals: [mode, ...agents], values } = parseArgs({ allowPositionals: true, options: {
  repeat: { type: 'string', default: '1' }, report: { type: 'string' },
  port: { type: 'string', default: '0' }, help: { type: 'boolean' },
} })
const repeat = Number(values.repeat)
const port = Number(values.port)
const names = ['codex', 'claude', 'pi']
if (values.help || !['run', 'serve'].includes(mode) || agents.some((a) => !names.includes(a)) ||
    !Number.isSafeInteger(repeat) || repeat < 1 || !Number.isInteger(port) || port < 0 || port > 65535 ||
    (mode === 'run' ? port : agents.length || repeat !== 1 || values.report)) {
  console.log('node scripts/simulate.mjs run [codex claude pi] [--repeat 1] [--report file.json]\nnode scripts/simulate.mjs serve [--port 0]')
  process.exit(values.help ? 0 : 2)
}
if (process.platform !== 'linux') throw new Error('需要支持 unshare 的 Linux')
const repo = fileURLToPath(new URL('../', import.meta.url))
const disk = statfsSync(tmpdir())
const temp = disk.bavail * disk.bsize < 256 * 1024 ** 2 ? '/var/tmp' : tmpdir()
const dir = mkdtempSync(join(temp, 'qn-sim-'))
const sockets = new Set()
let child, listener, interrupted
function stop(signal) {
  interrupted = signal
  child?.kill('SIGTERM')
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop)

try {
  execFileSync('go', ['build', '-o', join(dir, 'hub'), '.'], { cwd: join(repo, 'apps/hub'), env: { ...process.env, TMPDIR: dir }, stdio: 'inherit' })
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
  const options = { mode, agents: agents.length ? [...new Set(agents)] : names, repeat, port: listener.address().port }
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
      const data = readFileSync(join(dir, 'report.json'))
      writeFileSync(report, data, { flag: 'wx', mode: 0o600 })
      console.log('报告', report)
    }
  }
} finally {
  if (listener?.listening) listener.close()
  for (const socket of sockets) socket.destroy()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
