import fs from 'node:fs'
import path from 'node:path'
import type { FsChangedEvt } from '@qn/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceError } from '../registry'
import { fsHandlers } from './index'
import { cleanupAll, fakeCtx, tempDir, waitFor, type FakeCtx } from './testUtils'

function watch(p: Record<string, unknown>, ctx: FakeCtx['ctx']): Promise<unknown> {
  return fsHandlers['fs.watch']!(p, ctx)
}

function changedEvents(fake: FakeCtx): FsChangedEvt[] {
  return fake.events
    .filter((event) => event.name === 'fs.changed')
    .map((event) => event.payload as FsChangedEvt)
}

afterEach(() => cleanupAll())

describe('fs.watch', () => {
  it('监听目录变化，去抖后推送绝对路径', async () => {
    const fake = fakeCtx()
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x')
    await watch({ paths: [dir] }, fake.ctx)
    await new Promise((resolve) => setTimeout(resolve, 30))
    fs.writeFileSync(path.join(dir, 'b.txt'), 'y')
    expect(await waitFor(() => changedEvents(fake).length > 0, 3000)).toBe(true)
    const paths = changedEvents(fake).flatMap((event) => event.paths)
    expect(paths.length).toBeGreaterThan(0)
    expect(paths.every((item) => path.isAbsolute(item))).toBe(true)
    expect(paths.some((item) => item === path.join(dir, 'b.txt') || item === dir)).toBe(true)
  })

  it('再次调用全量替换，空数组即取消全部监听', async () => {
    const fake = fakeCtx()
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x')
    await watch({ paths: [dir] }, fake.ctx)
    await watch({ paths: [] }, fake.ctx)
    const before = changedEvents(fake).length
    fs.writeFileSync(path.join(dir, 'c.txt'), 'z')
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(changedEvents(fake)).toHaveLength(before)
  })

  it('连接断开时清理所有 watcher', async () => {
    const fake = fakeCtx()
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x')
    await watch({ paths: [dir] }, fake.ctx)
    expect(fake.cleanupCount).toBeGreaterThan(0)
    fake.close()
    const before = changedEvents(fake).length
    fs.writeFileSync(path.join(dir, 'd.txt'), 'w')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(changedEvents(fake)).toHaveLength(before)
  })

  it('全量替换取消尚未完成的监听登记', async () => {
    const fake = fakeCtx()
    const dir = tempDir()
    await Promise.all([watch({ paths: [dir] }, fake.ctx), watch({ paths: [] }, fake.ctx)])
    fs.writeFileSync(path.join(dir, 'after-replace.txt'), 'x')
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(changedEvents(fake)).toHaveLength(0)
  })

  it('连接断开后，尚未完成的监听登记不会再推送变化', async () => {
    const fake = fakeCtx()
    const emit = vi.spyOn(fake.ctx, 'emit')
    const dir = tempDir()
    const opening = watch({ paths: [dir] }, fake.ctx)
    fake.close()
    await opening
    fs.writeFileSync(path.join(dir, 'after-close.txt'), 'x')
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(emit).not.toHaveBeenCalled()
  })

  it('超过 500 个路径时截断并记日志', async () => {
    const fake = fakeCtx()
    const dir = tempDir()
    const paths = Array.from({ length: 501 }, (_, i) => path.join(dir, `p${i}`))
    expect(await watch({ paths }, fake.ctx)).toEqual({})
    expect(fake.logs.some((line) => line.includes('超过上限'))).toBe(true)
  })

  it.skipIf(!['win32', 'darwin'].includes(process.platform))(
    'Windows/macOS 递归监听项目根，子目录变化也能收到',
    async () => {
      const fake = fakeCtx()
      const dir = tempDir()
      const nested = path.join(dir, 'nested')
      fs.mkdirSync(nested)
      await watch({ paths: [dir] }, fake.ctx)
      fs.writeFileSync(path.join(nested, 'deep.txt'), 'x')
      expect(
        await waitFor(
          () =>
            changedEvents(fake)
              .flatMap((event) => event.paths)
              .some((item) => item.toLowerCase().endsWith('deep.txt')),
          4000,
        ),
      ).toBe(true)
    },
  )

  it('大小写不同的同一目录不会重复推送变化路径', async () => {
    const fake = fakeCtx()
    const dir = tempDir()
    const alt = process.platform === 'win32' ? dir.toUpperCase() : dir
    await watch({ paths: [dir, alt] }, fake.ctx)
    fs.writeFileSync(path.join(dir, 'same.txt'), 'x')
    expect(await waitFor(() => changedEvents(fake).length > 0, 3000)).toBe(true)
    const paths = changedEvents(fake).flatMap((event) => event.paths)
    const keys = new Set(
      paths.map((item) => (process.platform === 'win32' ? item.toLowerCase() : item)),
    )
    expect(keys.size).toBe(paths.length)
  })

  it('文件被替换或删除后重建，仍能持续收到变化，同目录其他文件不推送', async () => {
    const fake = fakeCtx()
    const dir = tempDir()
    const file = path.join(dir, 'a.txt')
    fs.writeFileSync(file, '1')
    await watch({ paths: [file] }, fake.ctx)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const expectChange = async (change: () => void): Promise<void> => {
      const before = changedEvents(fake).length
      change()
      expect(await waitFor(() => changedEvents(fake).length > before, 3000)).toBe(true)
    }
    await expectChange(() => {
      fs.writeFileSync(path.join(dir, 'a.tmp'), '2')
      fs.renameSync(path.join(dir, 'a.tmp'), file)
    })
    await expectChange(() => fs.appendFileSync(file, '3'))
    await expectChange(() => fs.rmSync(file))
    await expectChange(() => fs.writeFileSync(file, '4'))
    expect(new Set(changedEvents(fake).flatMap((event) => event.paths))).toEqual(new Set([file]))
  })

  it('监听暂不存在的文件，创建后推送', async () => {
    const fake = fakeCtx()
    const file = path.join(tempDir(), 'later.txt')
    await watch({ paths: [file] }, fake.ctx)
    await new Promise((resolve) => setTimeout(resolve, 30))
    fs.writeFileSync(file, 'x')
    expect(await waitFor(() => changedEvents(fake).length > 0, 3000)).toBe(true)
    expect(changedEvents(fake).flatMap((event) => event.paths)).toEqual([file])
  })

  it.skipIf(process.platform === 'win32')('符号链接与实际文件同时打开时，两个路径都推送', async () => {
    const fake = fakeCtx()
    const real = path.join(fs.realpathSync(tempDir()), 'real.txt')
    const link = path.join(tempDir(), 'link.txt')
    fs.writeFileSync(real, 'x')
    fs.symlinkSync(real, link)
    await watch({ paths: [link, real] }, fake.ctx)
    await new Promise((resolve) => setTimeout(resolve, 30))
    fs.appendFileSync(real, 'y')
    expect(await waitFor(() => changedEvents(fake).length > 0, 3000)).toBe(true)
    expect(new Set(changedEvents(fake).flatMap((event) => event.paths))).toEqual(new Set([link, real]))
  })

  it('非绝对路径报 params', async () => {
    const fake = fakeCtx()
    const err = await watch({ paths: ['relative'] }, fake.ctx).then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(err).toBeInstanceOf(WorkspaceError)
    expect((err as WorkspaceError).code).toBe('params')
  })
})
