import { describe, expect, it } from 'vitest'
import { TerminalPasteConflictError, joinTargetPath, safeUploadName, uniqueUploadNames, uploadStamp, uploadTerminalPaste } from './terminalPaste'

type Call = { method: string; params: Record<string, unknown> }

/** 复刻 server 的 fs 语义：stat 缺失报错、mkdir 建模目录、write 的 create:true 覆盖已存在文件。 */
function fakeFs(existing: readonly string[] = []) {
  const present = new Set(existing)
  const calls: Call[] = []
  const writes = new Map<string, string>()
  const req = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params })
    const path = String(params.path)
    if (method === 'fs.stat') {
      if (!present.has(path)) throw Object.assign(new Error('not_found'), { code: 'not_found' })
      return { size: 0 }
    }
    if (method === 'fs.mkdir') {
      present.add(path)
      return {}
    }
    if (method === 'fs.write') {
      // 严格版本：覆盖已存在的文件必须显式带 create:true，用来验证共用逻辑没有漏掉覆盖语义。
      if (present.has(path) && params.create !== true) throw Object.assign(new Error('exists'), { code: 'exists' })
      present.add(path)
      writes.set(path, String(params.content))
      return { mtimeMs: 1 }
    }
    return {}
  }
  return { req, calls, writes, present }
}

describe('终端粘贴路径纯逻辑', () => {
  it('清理文件名、生成时间戳、按目标机风格拼路径', () => {
    expect(safeUploadName('../截图 (1).png')).toBe('截图_1_.png')
    expect(safeUploadName('..\\..\\a$b.txt')).toBe('a_b.txt')
    expect(safeUploadName('')).toBe('file')
    expect(safeUploadName(42)).toBe('file')
    expect(uploadStamp(new Date(2026, 11, 7, 9, 5, 3, 42))).toBe('20261207-090503-042')
    expect(joinTargetPath('D:\\code\\demo\\', '.qingcode', 'x')).toBe('D:\\code\\demo\\.qingcode\\x')
    expect(joinTargetPath('/D:/code/demo', 'a')).toBe('D:/code/demo/a')
    expect(joinTargetPath('/work/demo/', 'a')).toBe('/work/demo/a')
  })

  it('同批次重名文件追加序号并保留扩展名', () => {
    expect(uniqueUploadNames(['a.png', 'a.png', 'A.PNG', 'b'])).toEqual(['a.png', 'a-1.png', 'A-2.PNG', 'b'])
    expect(uniqueUploadNames([])).toEqual([])
  })
})

describe('uploadTerminalPaste', () => {
  const now = new Date(2026, 11, 7, 9, 5, 3, 42)

  it('单文件按 stat → mkdir → .gitignore → 文件 顺序写入并返回绝对路径', async () => {
    const fs = fakeFs()
    const paths = await uploadTerminalPaste(fs.req, '/work/demo', [{ name: '../截图 (1).png', data: 'aGVsbG8=' }], now)
    expect(paths).toEqual(['/work/demo/.qingcode/terminal-paste/20261207-090503-042/截图_1_.png'])
    expect(fs.calls.map((call) => call.method)).toEqual(['fs.stat', 'fs.mkdir', 'fs.write', 'fs.write'])
    expect(fs.calls[2]!.params).toEqual({ path: '/work/demo/.qingcode/terminal-paste/.gitignore', content: '*\n', create: true })
    expect(fs.calls[3]!.params).toEqual({
      path: paths[0], content: 'aGVsbG8=', encoding: 'base64', create: true,
    })
  })

  it('同一批多文件共用一个时间戳目录，只写一次 .gitignore', async () => {
    const fs = fakeFs()
    const paths = await uploadTerminalPaste(fs.req, 'D:\\code\\demo', [
      { name: 'a.png', data: 'YQ==' },
      { name: 'a.png', data: 'Yg==' },
      { name: 'note.txt', data: 'Yw==' },
    ], now)
    expect(paths).toEqual([
      'D:\\code\\demo\\.qingcode\\terminal-paste\\20261207-090503-042\\a.png',
      'D:\\code\\demo\\.qingcode\\terminal-paste\\20261207-090503-042\\a-1.png',
      'D:\\code\\demo\\.qingcode\\terminal-paste\\20261207-090503-042\\note.txt',
    ])
    expect(fs.calls.filter((call) => String(call.params.path).endsWith('.gitignore'))).toHaveLength(1)
    expect(fs.calls.filter((call) => call.params.encoding === 'base64')).toHaveLength(3)
  })

  it('第二次上传时 .gitignore 已存在也能覆盖写，不会失败', async () => {
    const fs = fakeFs(['/work/demo/.qingcode/terminal-paste/.gitignore'])
    const first = await uploadTerminalPaste(fs.req, '/work/demo', [{ name: 'a.txt', data: 'YQ==' }], now)
    const second = await uploadTerminalPaste(fs.req, '/work/demo', [{ name: 'b.txt', data: 'Yg==' }], new Date(2026, 11, 7, 9, 5, 4, 43))
    expect(first).toHaveLength(1)
    expect(second).toEqual(['/work/demo/.qingcode/terminal-paste/20261207-090504-043/b.txt'])
    expect(fs.writes.get('/work/demo/.qingcode/terminal-paste/.gitignore')).toBe('*\n')
    // 覆盖写必须显式带 create:true，否则严格版 fs.write 会报 exists。
    for (const call of fs.calls.filter((item) => String(item.params.path).endsWith('.gitignore'))) {
      expect(call.params.create).toBe(true)
    }
  })

  it('同毫秒目录冲突时加序号，超过次数放弃', async () => {
    const base = '/work/demo/.qingcode/terminal-paste'
    const fs = fakeFs([`${base}/20261207-090503-042`])
    const paths = await uploadTerminalPaste(fs.req, '/work/demo', [{ name: 'a.txt', data: 'YQ==' }], now)
    expect(paths).toEqual([`${base}/20261207-090503-042-1/a.txt`])
    expect(fs.calls[0]!.params.path).toBe(`${base}/20261207-090503-042`)
    expect(fs.calls[1]!.params.path).toBe(`${base}/20261207-090503-042-1`)
  })

  it('超过重试上限抛 TerminalPasteConflictError 供网关映射错误码', async () => {
    const base = '/work/demo/.qingcode/terminal-paste'
    const stamp = '20261207-090503-042'
    const existing = [`${base}/${stamp}`, ...Array.from({ length: 20 }, (_, index) => `${base}/${stamp}-${index + 1}`)]
    const fs = fakeFs(existing)
    await expect(uploadTerminalPaste(fs.req, '/work/demo', [{ name: 'a.txt', data: 'YQ==' }], now))
      .rejects.toBeInstanceOf(TerminalPasteConflictError)
  })

  it('空批次不产生任何 I/O', async () => {
    const fs = fakeFs()
    expect(await uploadTerminalPaste(fs.req, '/work/demo', [], now)).toEqual([])
    expect(fs.calls).toEqual([])
  })
})
