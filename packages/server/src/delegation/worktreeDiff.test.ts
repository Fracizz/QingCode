import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { MAX_FRAME_BYTES } from '@qn/protocol'
import { runGit } from '../workspace/git/run'
import { countWorktreeChanges, diffWorktree, packPatch, parseShortstat } from './worktreeDiff'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function repo(): Promise<{ cwd: string; base: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'qn-wtdiff-'))
  dirs.push(cwd)
  await runGit(cwd, ['init', '-q'])
  await runGit(cwd, ['config', 'user.email', 'test@example.com'])
  await runGit(cwd, ['config', 'user.name', 'test'])
  await runGit(cwd, ['config', 'core.autocrlf', 'false'])
  await writeFile(join(cwd, 'file.txt'), 'original\n')
  await writeFile(join(cwd, '.gitignore'), '*.tmp\n')
  await runGit(cwd, ['add', '-A'])
  await runGit(cwd, ['commit', '-q', '-m', 'base'])
  return { cwd, base: (await runGit(cwd, ['rev-parse', 'HEAD'])).stdout.trim() }
}

it('解析 --shortstat 的文件数', () => {
  expect(parseShortstat(' 3 files changed, 5 insertions(+), 1 deletion(-)\n')).toBe(3)
  expect(parseShortstat(' 1 file changed, 1 insertion(+)\n')).toBe(1)
  expect(parseShortstat('')).toBe(0)
})

it('UTF-8 补丁原样传输，其他编码按字节 base64，超出一帧时省略', () => {
  const meta = { base: 'b', head: 'h', files: 1 }
  expect(packPatch(Buffer.from('diff --git a/x b/x\n+内容\n'), meta)).toEqual({ ...meta, patch: 'diff --git a/x b/x\n+内容\n' })
  // “中文”的 GBK 字节不是合法 UTF-8。
  const gbk = Buffer.concat([Buffer.from('diff --git a/x b/x\n+'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\n')])
  const packed = packPatch(gbk, meta)
  expect(packed.encoding).toBe('base64')
  expect(Buffer.from(packed.patch, 'base64')).toEqual(gbk)
  expect(packPatch(Buffer.alloc(MAX_FRAME_BYTES, 'a'), meta)).toEqual({ ...meta, patch: '', truncated: true })
})

it('未跟踪文件进入补丁，但内容不写入仓库对象库，真实索引不变', async () => {
  const { cwd, base } = await repo()
  await writeFile(join(cwd, 'new.txt'), 'untracked content that must not be stored\n')
  await writeFile(join(cwd, 'skip.tmp'), 'ignored\n')
  const index = await readFile(join(cwd, '.git', 'index'))
  const diff = await diffWorktree(cwd, base)
  expect(diff).toMatchObject({ base, head: base, files: 1 })
  expect(diff.patch).toContain('untracked content that must not be stored')
  expect(diff.patch).not.toContain('skip.tmp')
  const hash = (await runGit(cwd, ['hash-object', 'new.txt'])).stdout.trim()
  expect((await runGit(cwd, ['cat-file', '-e', hash], { okCodes: [0, 1, 128] })).code).not.toBe(0)
  expect(await readFile(join(cwd, '.git', 'index'))).toEqual(index)
  expect(await countWorktreeChanges(cwd, base)).toBe(1)
})

it('非 UTF-8 文本的补丁按原始字节还原后可以应用', async () => {
  const { cwd, base } = await repo()
  await writeFile(join(cwd, 'gbk.txt'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]))
  const diff = await diffWorktree(cwd, base)
  expect(diff.encoding).toBe('base64')
  const patchFile = join(cwd, '..', `${base}.patch`)
  dirs.push(patchFile)
  await writeFile(patchFile, Buffer.from(diff.patch, 'base64'))
  await rm(join(cwd, 'gbk.txt'))
  await expect(runGit(cwd, ['apply', '--check', patchFile])).resolves.toMatchObject({ code: 0 })
})

it('改动文件很多时照常计数，不因文件列表过长报错', async () => {
  const { cwd, base } = await repo()
  await Promise.all(Array.from({ length: 1500 }, (_, i) => writeFile(join(cwd, `generated-file-with-a-long-name-${i}.txt`), `${i}\n`)))
  expect(await countWorktreeChanges(cwd, base)).toBe(1500)
  expect(await diffWorktree(cwd, base)).toMatchObject({ files: 1500 })
}, 20_000)
