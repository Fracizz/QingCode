import { describe, expect, it } from 'vitest'
import type { FsReadResult } from '@qn/protocol'
import type { OpenRequest, ReviewFile } from '../workspace/openers'
import {
  changedPaths,
  closeTab,
  createTab,
  diffModeLabel,
  errorCodeOf,
  errorMessage,
  failedTab,
  loadedLabel,
  mergeRead,
  pathWatchKey,
  sameReviewFiles,
  tabKeyOf,
  tabLabel,
  upsertTab,
  watchKey,
  watchPaths,
  type Tab,
} from './filesModel'

const fileReq = (path = '/repo/src/a.ts', targetId = 'local'): OpenRequest => ({
  kind: 'file',
  targetId,
  path,
  line: 12,
})

const diffReq = (mode: 'worktree' | 'staged' | 'commit' = 'worktree'): OpenRequest => ({
  kind: 'diff',
  targetId: 'local',
  path: '/repo/src/a.ts',
  cwd: '/repo',
  mode,
  ...(mode === 'commit' ? { commit: 'abcdef1234567890' } : {}),
})

const reviewReq = (turn: string, files: ReviewFile[], path?: string): OpenRequest =>
  ({ kind: 'review', targetId: 'local', cwd: '/repo', turn, files, path })

const readResult = (overrides: Partial<FsReadResult> = {}): FsReadResult => ({
  path: '/repo/src/a.ts',
  content: 'hello\n',
  encoding: 'utf8',
  size: 10,
  mtimeMs: 123,
  offset: 0,
  length: 6,
  truncated: true,
  binary: false,
  ...overrides,
})

it('同一目录只保留一个审阅标签，再次打开时换成新的内容并重新定位', () => {
  const previous = createTab(reviewReq('turn-1', [{ path: '/repo/a.ts', diff: 'old' }]), 'existing')
  const files: ReviewFile[] = [{ path: '/repo/b.ts', kind: 'add', diff: 'new' }]
  const result = upsertTab([previous], createTab(reviewReq('turn-2', files, '/repo/b.ts'), 'new'))
  expect(result).toMatchObject({
    id: 'existing', created: false,
    tabs: [{ review: { turn: 'turn-2', files, focusPath: '/repo/b.ts' }, locationRequestId: 'new' }],
  })
  // 读取自 HEAD 的差异跟着刷新。
  expect(result.tabs[0]!.revision).toBeGreaterThan(previous.revision)
  // 与同目录的普通差异、其他目录的审阅互不影响。
  expect(upsertTab([previous], createTab(diffReq(), 'diff')).created).toBe(true)
  expect(upsertTab([previous], createTab({ ...reviewReq('turn-1', files), cwd: '/other' } as OpenRequest, 'other')).created).toBe(true)
})

it('审阅内容没变时不算更新', () => {
  const files: ReviewFile[] = [{ path: '/repo/a.ts', kind: 'update', diff: 'x', numbered: true }]
  expect(sameReviewFiles(files, [{ ...files[0]! }])).toBe(true)
  for (const patch of [{ path: '/repo/b.ts' }, { kind: 'delete' }, { diff: 'y' }, { diff: undefined, partialDiff: 'x' }, { changes: 2 }, { numbered: undefined }] as Partial<ReviewFile>[]) {
    expect(sameReviewFiles(files, [{ ...files[0]!, ...patch }])).toBe(false)
  }
  expect(sameReviewFiles(files, [])).toBe(false)
})

describe('标签工厂与去重', () => {
  it('文件标签带行号、父目录 cwd；审阅标签直接就绪，以项目目录为路径', () => {
    const file = createTab(fileReq(), 'f1')
    expect(file).toMatchObject({ id: 'f1', kind: 'file', title: 'a.ts', cwd: '/repo/src', line: 12, status: 'loading' })
    const review = createTab(reviewReq('turn', []), 'f2')
    expect(review).toMatchObject({ kind: 'diff', status: 'ready', path: '/repo', cwd: '/repo', title: '本轮改动' })
    expect(tabLabel(review)).toEqual({ name: '本轮改动', directory: 'repo' })
    expect(tabLabel(file)).toEqual({ name: 'a.ts', directory: 'src' })
  })

  it.each(['/repo/index.HTML', '/repo/index.htm'])('%s 默认预览，跳转行号进入源码，重复打开保留视图', (path) => {
    const doc = { kind: 'file', targetId: 'ssh', path } as const
    const preview = createTab(doc, '1')
    expect(preview.view).toBe('preview')
    const source = createTab({ ...doc, line: 8 }, '2')
    expect(source.view).toBe('source')
    expect(upsertTab([preview], source).tabs[0]).toMatchObject({ view: 'source', line: 8 })
    expect(upsertTab([source], preview).tabs[0]?.view).toBe('source')
  })

  it.each([
    ['/repo/data.csv', 'preview'], ['C:\\repo\\DATA.TSV', 'preview'], ['/repo/package.json', 'source'], ['/repo/log.jsonl', 'source'],
  ] as const)('%s 默认打开 %s 视图，带行号时进入源码，重复打开保留手动切换', (path, view) => {
    const doc = { kind: 'file', targetId: 'ssh', path } as const
    const opened = createTab(doc, '1')
    expect(opened.view).toBe(view)
    const other = { ...opened, view: view === 'preview' ? 'source' as const : 'preview' as const }
    expect(upsertTab([other], createTab(doc, '2')).tabs[0]?.view).toBe(other.view)
    expect(upsertTab([{ ...opened, view: 'preview' }], createTab({ ...doc, line: 8 }, '3')).tabs[0]).toMatchObject({ view: 'source', line: 8 })
  })

  it('Markdown 在重新打开或跳转行号时恢复预览，保留未保存的编辑', () => {
    const doc = { kind: 'file', targetId: 'ssh', path: '/repo/README.MD' } as const
    const incoming = createTab({ ...doc, line: 8, column: 2 }, 'jump')
    expect(incoming).toMatchObject({ view: 'preview', line: 8, column: 2 })

    const source = { ...createTab(doc, 'existing'), view: 'source' as const, content: '# 草稿', dirty: true }
    const opened = upsertTab([source], incoming)
    expect(opened.tabs[0]).toMatchObject({
      id: 'existing', view: 'preview', content: '# 草稿', dirty: true, line: 8, column: 2, locationRequestId: 'jump',
    })
    expect(upsertTab(opened.tabs, createTab(doc, 'reopen')).tabs[0]).toMatchObject({
      view: 'preview', line: undefined, column: undefined, locationRequestId: undefined,
    })
  })

  it('差异标签标题带模式/短 hash', () => {
    expect(diffModeLabel('worktree')).toBe('与 HEAD 对比')
    expect(diffModeLabel('staged')).toBe('暂存区对比')
    expect(diffModeLabel('commit', 'abcdef1234567890')).toBe('提交 abcdef1')
    expect(createTab(diffReq('commit'), 'f3').title).toContain('abcdef1')
  })

  it('同 targetId+path+kind 复用；差异再区分 mode/commit', () => {
    expect(tabKeyOf(createTab(fileReq(), 'f1'))).toBe(tabKeyOf(createTab(fileReq(), 'f2')))
    expect(tabKeyOf(createTab(fileReq('/repo/src/a.ts', 'ssh-1'), 'f3'))).not.toBe(tabKeyOf(createTab(fileReq(), 'f1')))
    expect(tabKeyOf(createTab(diffReq(), 'd1'))).toBe(tabKeyOf(createTab(diffReq(), 'd2')))
    expect(tabKeyOf(createTab(diffReq('staged'), 'd3'))).not.toBe(tabKeyOf(createTab(diffReq(), 'd1')))
    expect(tabKeyOf(createTab(diffReq('commit'), 'd4'))).not.toBe(tabKeyOf(createTab(diffReq(), 'd1')))
    expect(tabKeyOf(createTab(fileReq(), 'f9'))).not.toBe(tabKeyOf(createTab(diffReq(), 'd9')))
  })

  it('复用时更新行号、保留内容与状态', () => {
    const existing: Tab = {
      ...createTab(fileReq('/repo/src/a.ts', 'local'), 'f1'),
      status: 'ready',
      content: 'kept',
      line: 3,
    }
    const result = upsertTab([existing], createTab({ ...fileReq(), line: 42, column: 5 } as OpenRequest, 'f2'))
    expect(result).toMatchObject({ id: 'f1', created: false, retry: false })
    expect(result.tabs[0]).toMatchObject({ content: 'kept', status: 'ready', line: 42, column: 5 })
    const repeated = upsertTab(result.tabs, createTab({ ...fileReq(), line: 42, column: 5 } as OpenRequest, 'f3'))
    expect(repeated.tabs[0]).toMatchObject({ id: 'f1', locationRequestId: 'f3', line: 42, column: 5 })
    const lineOnly = upsertTab(repeated.tabs, createTab({ ...fileReq(), line: 42 } as OpenRequest, 'f4'))
    expect(lineOnly.tabs[0]).toMatchObject({ id: 'f1', locationRequestId: 'f4', line: 42, column: undefined })
  })

  it('复用错误态标签时要求重试；新标签要求读取', () => {
    const broken: Tab = { ...createTab(fileReq(), 'f1'), status: 'error', error: '文件不存在' }
    const result = upsertTab([broken], createTab(fileReq(), 'f2'))
    expect(result).toMatchObject({ id: 'f1', created: false, retry: true })
    expect(result.tabs[0]).toMatchObject({ status: 'loading', revision: 2, error: undefined })
    expect(upsertTab([], createTab(fileReq(), 'f3')).created).toBe(true)
  })

  it('错误态但有未保存改动时不重试，避免丢编辑', () => {
    const broken: Tab = { ...createTab(fileReq(), 'f1'), status: 'error', content: 'local', dirty: true }
    const result = upsertTab([broken], createTab(fileReq(), 'f2'))
    expect(result.retry).toBe(false)
    expect(result.tabs[0]).toMatchObject({ content: 'local', dirty: true, status: 'error' })
  })

  it('关闭标签后把 activeId 挪到相邻标签', () => {
    const tabs = ['f1', 'f2', 'f3'].map((id) => createTab(fileReq(`/repo/${id}.ts`), id))
    expect(closeTab(tabs, 'f2', 'f2')).toMatchObject({ activeId: 'f3' })
    expect(closeTab(tabs, 'f3', 'f3')).toMatchObject({ activeId: 'f2' })
    expect(closeTab(tabs, 'nope', 'f9')).toMatchObject({ activeId: 'nope' })
    const last = closeTab([tabs[0]!], 'f1', 'f1')
    expect(last).toEqual({ tabs: [], activeId: null })
  })
})

describe('读取结果合并与错误文案', () => {
  it('首读与续读分别替换/拼接，并记录已读字节', () => {
    const tab = createTab(fileReq(), 'f1')
    const first = mergeRead(tab, readResult(), false)
    expect(first).toMatchObject({ status: 'ready', content: 'hello\n', loadedBytes: 6, truncated: true, busy: false })
    const second = mergeRead(first, readResult({ content: 'world\n', offset: 6, length: 6, size: 12, truncated: false }), true)
    expect(second).toMatchObject({ content: 'hello\nworld\n', loadedBytes: 12, truncated: false })
  })

  it('错误码转中文，未知错误带原始信息并截断', () => {
    expect(errorCodeOf({ code: 'not_found' })).toBe('not_found')
    expect(errorCodeOf(new Error('x'))).toBe('')
    expect(errorMessage({ code: 'not_found' })).toBe('文件不存在')
    expect(errorMessage({ code: 'git_missing' })).toBe('目标机器上未安装 git')
    expect(errorMessage({ code: 'not_repo' })).toBe('当前目录不是 Git 仓库')
    expect(errorMessage({ code: 'permission' })).toBe('没有权限读取该文件')
    expect(errorMessage({ code: 'git_failed' }, '读取失败')).toBe('git 命令执行失败')
    expect(errorMessage(new Error('网络断了'), '读取文件失败')).toBe('读取文件失败：网络断了')
    expect(errorMessage(null)).toBe('操作失败')
    expect(errorMessage(new Error('x'.repeat(500)), '读取失败').length).toBeLessThan(260)
  })

  it('failedTab 保留内容并写入 errorCode', () => {
    const tab = createTab(fileReq(), 'f1')
    const failed = failedTab(tab, { code: 'not_found' }, '读取文件失败')
    expect(failed).toMatchObject({ status: 'error', error: '文件不存在', errorCode: 'not_found', busy: false })
  })

  it('大文件提示在续读后显示已加载量', () => {
    expect(loadedLabel(0)).toBe('仅显示前 2 MiB')
    expect(loadedLabel(2 * 1024 * 1024)).toBe('仅显示前 2 MiB')
    expect(loadedLabel(3.5 * 1024 * 1024)).toBe('已加载 3.5 MiB')
    expect(loadedLabel(Number.NaN)).toBe('仅显示前 2 MiB')
  })
})

describe('编辑态字段（T25）', () => {
  it('新标签初始化 savedText / dirty / eol / diskChanged', () => {
    expect(createTab(fileReq(), 'f1')).toMatchObject({ savedText: '', dirty: false, eol: '\n', diskChanged: false })
  })

  it('mergeRead 检测 CRLF、归一编辑器文本并重置 dirty / mtime', () => {
    const dirty = { ...createTab(fileReq(), 'f1'), content: 'local edit\n', dirty: true, diskChanged: true, mtimeMs: 1 }
    const merged = mergeRead(dirty, readResult({ content: 'a\r\nb\r\n', mtimeMs: 999, truncated: false }), false)
    expect(merged).toMatchObject({
      content: 'a\nb\n',
      savedText: 'a\nb\n',
      eol: '\r\n',
      dirty: false,
      diskChanged: false,
      mtimeMs: 999,
      status: 'ready',
    })
  })

  it('mergeRead 续读拼接原文片段后统一换行', () => {
    const first = mergeRead(createTab(fileReq(), 'f1'), readResult({ content: 'a\r\n' }), false)
    const second = mergeRead(first, readResult({ content: 'b\r\n', offset: 3, length: 3, size: 6, truncated: false }), true)
    expect(second).toMatchObject({ content: 'a\nb\n', savedText: 'a\nb\n', eol: '\r\n', loadedBytes: 6, truncated: false })
  })
})

describe('监听路径', () => {
  it('fs.changed payload 只取字符串路径', () => {
    expect(changedPaths({ paths: ['/a.ts', 3, '', null, '/b.ts'] })).toEqual(['/a.ts', '/b.ts'])
    expect(changedPaths(null)).toEqual([])
    expect(changedPaths({})).toEqual([])
    expect(changedPaths('bad')).toEqual([])
  })

  it('getFileWatchPaths 的纯逻辑：只收集该目标已打开的文件标签并去重', () => {
    const tabs = [
      createTab(fileReq('/repo/a.ts', 'local'), 'f1'),
      createTab(fileReq('/repo/a.ts', 'local'), 'f2'),
      createTab(fileReq('/repo/b.ts', 'ssh-1'), 'f3'),
      createTab(diffReq(), 'd1'),
    ]
    expect(watchPaths(tabs, 'local')).toEqual(['/repo/a.ts'])
    expect(watchPaths(tabs, 'ssh-1')).toEqual(['/repo/b.ts'])
    expect(watchPaths(tabs, 'none')).toEqual([])
  })

  it('路径匹配忽略 Windows 大小写与分隔符差异，POSIX 仍区分大小写', () => {
    expect(pathWatchKey('C:\\Work\\A.ts')).toBe(pathWatchKey('c:/work/a.ts'))
    expect(pathWatchKey('/repo/A.ts')).not.toBe(pathWatchKey('/repo/a.ts'))
    expect(pathWatchKey('/repo/a.ts')).toBe('/repo/a.ts')
  })

  it('watchKey 只在文件标签集合增删时变化', () => {
    const file = createTab(fileReq('/repo/a.ts', 'local'), 'f1')
    const baseline = watchKey([file])
    expect(watchKey([file, { ...file, status: 'ready', content: 'x' }])).toBe(baseline)
    expect(watchKey([file, createTab(diffReq(), 'd1')])).toBe(baseline)
    expect(watchKey([file, createTab(fileReq('/repo/b.ts', 'local'), 'f2')])).not.toBe(baseline)
    expect(watchKey([{ ...file, targetId: 'ssh-1' }])).not.toBe(baseline)
    expect(watchKey([])).toBe('')
  })
})
