import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { offerServerUpdate } from '../../../apps/desktop/src/backend/serverUpgrade'
import pins from '../../../apps/desktop/src/shared/nodeRuntimes.json'
import { ensureRunDir, resolvePaths } from './paths'
import { UpdateRuntime } from './updateRuntime'

const pin = pins['linux-x64']
const file = 'node-' + pin.version + '-linux-x64.gz'
const asset = fileURLToPath(new URL('../../../apps/desktop/build/node-runtime/' + file, import.meta.url))
const supported = process.platform === 'linux' && process.arch === 'x64' && existsSync(asset) &&
  !!(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime

it.runIf(supported)('旧 Node 离线时经桌面分块补传，校验可执行文件并复用私有缓存', async ({ skip }) => {
  const dir = await mkdtemp(join(tmpdir(), 'qn-private-'))
  const paths = resolvePaths(join(dir, 'target'))
  const pathBefore = process.env.PATH
  const download = vi.fn().mockRejectedValue(new Error('offline'))
  vi.stubGlobal('fetch', download)
  try {
    ensureRunDir(paths)
    const runtime = new UpdateRuntime(paths, 18)
    expect(await runtime.resolve(18)).toBe(process.execPath)
    expect(download).not.toHaveBeenCalled()
    const bad = { data: 'YmFk', last: true, gzip: true }
    await expect(runtime.resolve(22, { ...bad, offset: 42 })).rejects.toThrow('invalid chunk')
    await expect(runtime.resolve(22, { ...bad, offset: 0 })).rejects.toThrow('invalid runtime archive')
    const bundled = join(dir, 'node-runtime')
    await mkdir(bundled)
    await copyFile(asset, join(bundled, file))
    await writeFile(join(bundled, 'manifest.json'), JSON.stringify({
      version: pin.version,
      targets: { 'linux-x64': { file, sha256: pin.sha256, archiveSha256: pin.gzipSha256 } },
    }))
    await mkdir(join(dir, 'server'))
    const payload = JSON.stringify({ runtimeVersion: '1.2.0', minNode: 22 })
    await writeFile(join(dir, 'server', 'qn-server-update.json'), JSON.stringify({ payload }))
    let chunks = 0
    let program = ''
    const link = {
      async request(method: string, params: unknown) {
        expect(method).toBe('server.update')
        const chunk = (params as { runtime?: unknown }).runtime
        if (chunk) chunks++
        const result = await runtime.resolve(22, chunk)
        if (typeof result !== 'string') return result
        program = result
        return { status: 'queued' }
      },
      codexSend() {}, close() {},
    }
    expect(await offerServerUpdate(link, dir, '1.2.0', () => true, dir)).toBe('queued')
    expect(chunks).toBeGreaterThan(1)
    expect(program).toBe(join(paths.stateDir, '.qingcode-next', 'runtimes', 'node-' + pin.sha256.slice(0, 16), 'bin', 'node'))
    expect(execFileSync(program, ['--version'], { encoding: 'utf8' }).trim()).toBe(pin.version)
    expect(process.env.PATH).toBe(pathBefore)
    download.mockClear()
    expect(await runtime.resolve(22)).toBe(program)
    expect(download).not.toHaveBeenCalled()
    expect(await runtime.verifyProgram(program)).toBe(true)
    await writeFile(program, 'changed')
    expect(await runtime.verifyProgram(program)).toBe(false)
  } catch (error) {
    // The pinned Node links against libatomic, which minimal Linux installs do not include.
    if (/libatomic\.so\.1: cannot open shared object file/.test(String(error))) skip('libatomic.so.1 is not installed')
    throw error
  } finally {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
