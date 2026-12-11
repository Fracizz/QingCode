import { expect, it } from 'vitest'
import { splitPatch, unquoteGitPath } from './delegationReview'

const modify = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@',
  ' keep',
  '-old',
  '+new',
  '+extra',
  ' tail',
  '',
].join('\n')
const added = ['diff --git a/new file.txt b/new file.txt', 'new file mode 100644', 'index 0000000..3333333', '--- /dev/null', '+++ b/new file.txt', '@@ -0,0 +1,2 @@', '+a', '+b', ''].join('\n')
const deleted = ['diff --git a/gone.txt b/gone.txt', 'deleted file mode 100644', 'index 4444444..0000000', '--- a/gone.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye', ''].join('\n')
const renamed = ['diff --git a/old name.txt b/new name.txt', 'similarity index 90%', 'rename from old name.txt', 'rename to new name.txt', 'index 5555555..6666666 100644', '--- a/old name.txt', '+++ b/new name.txt', '@@ -1 +1 @@', '-x', '+y', ''].join('\n')
const binary = ['diff --git a/logo.png b/logo.png', 'new file mode 100644', 'index 0000000..7777777', 'GIT binary patch', 'literal 5', 'Mc${NkU0001', '', 'literal 0', 'HcmV?d00001', '', ''].join('\n')

it('按文件拆分并统计增删，识别新增、删除、重命名和二进制', () => {
  const files = splitPatch(modify + added + deleted + renamed + binary)
  expect(files.map(({ path, oldPath, status, binary: isBinary, additions, deletions }) => ({ path, oldPath, status, isBinary, additions, deletions }))).toEqual([
    { path: 'src/app.ts', oldPath: undefined, status: 'modified', isBinary: false, additions: 2, deletions: 1 },
    { path: 'new file.txt', oldPath: undefined, status: 'added', isBinary: false, additions: 2, deletions: 0 },
    { path: 'gone.txt', oldPath: undefined, status: 'deleted', isBinary: false, additions: 0, deletions: 1 },
    { path: 'new name.txt', oldPath: 'old name.txt', status: 'renamed', isBinary: false, additions: 1, deletions: 1 },
    { path: 'logo.png', oldPath: undefined, status: 'added', isBinary: true, additions: 0, deletions: 0 },
  ])
  expect(files[0]!.diff).toBe(modify)
  expect(files[1]!.diff).toBe(added)
  // 二进制只保留头部，不含 base85 数据。
  expect(files[4]!.diff).toBe(['diff --git a/logo.png b/logo.png', 'new file mode 100644', 'index 0000000..7777777', ''].join('\n'))
})

it('内容里以 +++ 或 diff --git 开头的行不会被误当作文件头', () => {
  const tricky = ['diff --git a/doc.md b/doc.md', '--- a/doc.md', '+++ b/doc.md', '@@ -1 +1,3 @@', ' x', '+++ b/fake', '+diff --git a/z b/z', ''].join('\n')
  const files = splitPatch(tricky)
  expect(files).toHaveLength(1)
  expect(files[0]).toMatchObject({ path: 'doc.md', additions: 2 })
})

it('base64 补丁按字节还原：UTF-8 路径与内容正常，非 UTF-8 的文件标为 binary', () => {
  const utf = ['diff --git a/中文.txt b/中文.txt', '--- a/中文.txt', '+++ b/中文.txt', '@@ -1 +1 @@', '-旧', '+新', ''].join('\n')
  const gbk = Buffer.concat([
    Buffer.from('diff --git a/gbk.txt b/gbk.txt\n--- a/gbk.txt\n+++ b/gbk.txt\n@@ -1 +1 @@\n-a\n+'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\n'),
  ])
  const patch = Buffer.concat([Buffer.from(utf), gbk, Buffer.from(modify)])
  const files = splitPatch(patch.toString('base64'), 'base64')
  expect(files.map((file) => [file.path, file.binary, file.additions])).toEqual([['中文.txt', false, 1], ['gbk.txt', true, 0], ['src/app.ts', false, 2]])
  expect(files[0]!.diff).toBe(utf)
  expect(files[1]!.diff).not.toContain('@@')
  expect(splitPatch(utf).map((file) => file.path)).toEqual(['中文.txt'])
})

it('git 引号路径还原八进制转义', () => {
  expect(unquoteGitPath('"\\344\\270\\255.txt"')).toBe('中.txt')
  expect(unquoteGitPath('"a\\"b\\tc"')).toBe('a"b\tc')
  expect(unquoteGitPath('plain.txt')).toBe('plain.txt')
  const quoted = ['diff --git "a/\\344\\270\\255.txt" "b/\\344\\270\\255.txt"', 'new file mode 100644', 'Binary files /dev/null and "b/\\344\\270\\255.txt" differ', ''].join('\n')
  expect(splitPatch(quoted)[0]).toMatchObject({ path: '中.txt', status: 'added', binary: true })
})

it('空补丁没有文件', () => {
  expect(splitPatch('')).toEqual([])
})
