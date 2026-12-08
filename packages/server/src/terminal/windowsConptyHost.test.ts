import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PtyExit, PtyProcess } from './backend'
import { buildEnv } from './logic'
import { conptyHostFile, createConptyHost, type ConptyHost } from './windowsConptyHost'
import { createWindowsSystemPty } from './windowsSystemPty'

const dirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-conpty-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('Windows 终端宿主编译缓存', () => {
  it('并发准备只编译一次，经临时文件改名就位并清理旧版本', async () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'qn-conpty-0000000000000000.exe'), 'old')
    fs.writeFileSync(path.join(dir, 'other.txt'), 'keep')
    const compile = vi.fn(async (out: string) => {
      expect(out).not.toBe(conptyHostFile(dir))
      fs.writeFileSync(out, 'exe')
    })
    const host = createConptyHost({ dir, compile })
    expect(host.ready()).toBeNull()
    const [first, second] = await Promise.all([host.prepare(), host.prepare()])
    expect(first).toBe(conptyHostFile(dir))
    expect(second).toBe(first)
    expect(compile).toHaveBeenCalledOnce()
    expect(host.ready()).toBe(first)
    await vi.waitFor(() => expect(fs.readdirSync(dir).sort()).toEqual([path.basename(first!), 'other.txt'].sort()))
  })

  it('已有同版本 exe 时直接就绪，不再编译', async () => {
    const dir = tempDir()
    fs.writeFileSync(conptyHostFile(dir), 'exe')
    const compile = vi.fn(async () => {})
    const host = createConptyHost({ dir, compile })
    expect(host.ready()).toBe(conptyHostFile(dir))
    await expect(host.prepare()).resolves.toBe(conptyHostFile(dir))
    expect(compile).not.toHaveBeenCalled()
  })

  it('编译失败或产物为空时返回 null、不留临时文件，本进程不再重试', async () => {
    const dir = tempDir()
    const compile = vi.fn(async (out: string) => {
      fs.writeFileSync(out, '')
    })
    const host = createConptyHost({ dir, compile })
    await expect(host.prepare()).resolves.toBeNull()
    await expect(host.prepare()).resolves.toBeNull()
    expect(compile).toHaveBeenCalledOnce()
    expect(host.ready()).toBeNull()
    expect(fs.readdirSync(dir)).toEqual([])

    const failing = createConptyHost({ dir, compile: async () => { throw new Error('csc') } })
    await expect(failing.prepare()).resolves.toBeNull()
  })

  it('标记损坏后不再提供 exe', async () => {
    const dir = tempDir()
    fs.writeFileSync(conptyHostFile(dir), 'exe')
    const host = createConptyHost({ dir, compile: async () => {} })
    expect(host.ready()).not.toBeNull()
    host.markBroken()
    expect(host.ready()).toBeNull()
    await expect(host.prepare()).resolves.toBeNull()
  })
})

async function echoRoundTrip(proc: PtyProcess): Promise<void> {
  const chunks: Buffer[] = []
  proc.onData((data) => chunks.push(data))
  let exit: PtyExit | undefined
  proc.onExit((result) => { exit = result })
  try {
    await vi.waitFor(() => expect(Buffer.concat(chunks).toString('utf8')).toContain('QN_READY'), { timeout: 5_000 })
    proc.write(Buffer.from('中文输入\r'))
    await vi.waitFor(() => expect(exit).toEqual({ code: 7, signal: null }), { timeout: 5_000 })
    expect(Buffer.concat(chunks).toString('utf8')).toContain('QN_READ:中文输入')
  } finally {
    proc.kill()
  }
}

const echoOptions = () => ({
  cwd: process.cwd(),
  cols: 80,
  rows: 24,
  env: buildEnv(process.env, {}, 80, 24),
  shell: process.execPath,
  args: ['-e', [
    'if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(1)',
    'process.stdout.write("QN_READY\\n")',
    'require("node:readline").createInterface({ input: process.stdin }).once("line", (line) => {',
    '  process.stdout.write("QN_READ:" + line + "\\n", () => process.exit(7))',
    '})',
  ].join('\n')],
})

describe.skipIf(process.platform !== 'win32')('Windows 终端宿主 exe（真实编译）', () => {
  it('编译出的 exe 与 PowerShell 桥协议一致，且启动明显更快', async () => {
    const host = createConptyHost({ dir: tempDir() })
    const exe = await host.prepare()
    expect(exe).not.toBeNull()
    const backend = createWindowsSystemPty(() => host)
    const started = Date.now()
    const proc = await backend.spawn(echoOptions())
    const elapsed = Date.now() - started
    await echoRoundTrip(proc)
    expect(elapsed).toBeLessThan(1_500)
  }, 90_000)

  it('exe 无法运行时回退 PowerShell 桥并标记损坏', async () => {
    const dir = tempDir()
    fs.writeFileSync(conptyHostFile(dir), 'not an executable')
    const host: ConptyHost = createConptyHost({ dir, compile: async () => {} })
    const markBroken = vi.spyOn(host, 'markBroken')
    const proc = await createWindowsSystemPty(() => host).spawn(echoOptions())
    await echoRoundTrip(proc)
    expect(markBroken).toHaveBeenCalledOnce()
    expect(host.ready()).toBeNull()
  }, 60_000)
})
