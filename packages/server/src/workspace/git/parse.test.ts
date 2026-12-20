import { describe, expect, it } from 'vitest'
import {
  countAddedLines,
  parseBranchRefs,
  parseCommitRefs,
  parseLog,
  parseNameStatus,
  parseNumstat,
  parseStatus,
  splitNul,
} from './parse'

// 来自 git status --porcelain=v2 -z --branch --untracked-files=all 的真实字节布局。
const STATUS_OUTPUT =
  [
    '# branch.oid 399e91c799402e35598602368a92e5345a81e4fa',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -3',
    '1 .M N... 100644 100644 100644 78981922613b2afb602504 78981922613b2afb602504 a.txt',
    '2 R. N... 100644 100644 100644 61780798228d17af2d34fce4 61780798228d17af2d34fce4 R100 sub/c.txt',
    'sub/b.txt',
    'u UU N... 100644 100644 100644 100644 h1 h2 h3 conflict.txt',
    '? untracked space.txt',
    '! ignored.txt',
  ].join('\0') + '\0'

describe('splitNul', () => {
  it('去掉末尾空串，空输入返回空数组', () => {
    expect(splitNul('a\0b\0')).toEqual(['a', 'b'])
    expect(splitNul('')).toEqual([])
  })
})

describe('parseStatus', () => {
  it('解析分支头、ahead/behind 与全部条目类型', () => {
    const status = parseStatus(STATUS_OUTPUT)
    expect(status.branch).toBe('main')
    expect(status.head).toBe('399e91c799402e35598602368a92e5345a81e4fa')
    expect(status.upstream).toBe('origin/main')
    expect(status.ahead).toBe(2)
    expect(status.behind).toBe(3)
    expect(status.files).toEqual([
      { path: 'a.txt', index: '.', worktree: 'M', conflict: false },
      {
        path: 'sub/c.txt',
        origPath: 'sub/b.txt',
        index: 'R',
        worktree: '.',
        conflict: false,
      },
      { path: 'conflict.txt', index: 'U', worktree: 'U', conflict: true },
      { path: 'untracked space.txt', index: '?', worktree: '?', conflict: false },
      { path: 'ignored.txt', index: '!', worktree: '!', conflict: false },
    ])
  })

  it('空仓库与 detached HEAD', () => {
    expect(parseStatus('# branch.oid (initial)\0# branch.head main\0')).toMatchObject({
      branch: 'main',
      head: null,
      ahead: 0,
      behind: 0,
      files: [],
    })
    expect(parseStatus('# branch.oid abc\0# branch.head (detached)\0')).toMatchObject({
      branch: null,
      head: 'abc',
    })
  })

  it('pathspec 查询没有头部，未跟踪文件路径可含空格', () => {
    expect(parseStatus('? a b.txt\0? c.txt\0').files).toEqual([
      { path: 'a b.txt', index: '?', worktree: '?', conflict: false },
      { path: 'c.txt', index: '?', worktree: '?', conflict: false },
    ])
  })

  it('重命名记录是最后一条时不会越界', () => {
    const status = parseStatus('2 R. N... 100644 100644 100644 h h R100 new.txt\0')
    expect(status.files[0]).toMatchObject({ path: 'new.txt', index: 'R', worktree: '.' })
  })

  it('原路径文件名可以长得像新记录', () => {
    const status = parseStatus(
      '2 R. N... 100644 100644 100644 h h R100 new.txt\0? odd name.txt\0',
    )
    expect(status.files[0]).toMatchObject({
      path: 'new.txt',
      origPath: '? odd name.txt',
      index: 'R',
    })
  })
})

describe('parseLog', () => {
  // 用 \x00 而不是 \0：后接数字时 \017 会被解析成八进制转义。
  const LOG =
    'aaa\x00bbb ccc\x00Alice\x00a@x\x001795678025\x00second\x1e\n' +
    'bbb\x00\x00Bob\x00b@x\x001795678024\x00init\x1e\n'

  it('NUL 字段 + RS 记录分隔，秒级时间转毫秒', () => {
    expect(parseLog(LOG)).toEqual([
      {
        hash: 'aaa',
        parents: ['bbb', 'ccc'],
        author: 'Alice',
        email: 'a@x',
        date: 1_795_678_025_000,
        subject: 'second',
      },
      {
        hash: 'bbb',
        parents: [],
        author: 'Bob',
        email: 'b@x',
        date: 1_795_678_024_000,
        subject: 'init',
      },
    ])
  })

  it('空输出与非记录片段都忽略', () => {
    expect(parseLog('')).toEqual([])
    expect(parseLog('\n')).toEqual([])
    expect(parseLog('garbage\x1e\n')).toEqual([])
  })
})

describe('parseCommitRefs', () => {
  it('区分当前分支、本地分支、远端分支和标签，忽略远端 HEAD、暂存和嫁接标记', () => {
    expect(parseCommitRefs(
      'HEAD -> refs/heads/feat/界面, tag: refs/tags/v1.0, refs/heads/main, refs/remotes/origin/feat/x, refs/remotes/origin/HEAD, refs/stash, grafted',
    )).toEqual([
      { kind: 'branch', name: 'feat/界面', current: true },
      { kind: 'tag', name: 'v1.0' },
      { kind: 'branch', name: 'main' },
      { kind: 'remote', name: 'origin/feat/x' },
    ])
  })

  it('分离 HEAD 时同一提交上的分支不算当前分支', () => {
    expect(parseCommitRefs('HEAD, refs/heads/main')).toEqual([
      { kind: 'head', name: 'HEAD', current: true },
      { kind: 'branch', name: 'main' },
    ])
  })

  it('没有引用的提交省略 refs', () => {
    expect(parseCommitRefs('')).toEqual([])
    const [tagged, plain] = parseLog(
      'aaa\x00bbb\x00A\x00a@x\x001\x00s\x00tag: refs/tags/v1\x1e\nbbb\x00\x00A\x00a@x\x001\x00s\x00\x1e\n',
    )
    expect(tagged?.refs).toEqual([{ kind: 'tag', name: 'v1' }])
    expect(plain).not.toHaveProperty('refs')
  })
})

describe('parseNumstat', () => {
  it('解析重命名、二进制和含空格、中文、制表符的路径', () => {
    expect(parseNumstat(
      '1\t2\ta b/中文 文件.ts\x00-\t-\tlogo.png\x003\t0\t\x00src/旧 名.ts\x00src/新 名.ts\x00-\t-\t\x00old.bin\x00new.bin\x000\t4\ttab\there.txt\x00',
    )).toEqual([
      { path: 'a b/中文 文件.ts', added: 1, removed: 2 },
      { path: 'logo.png', added: null, removed: null },
      { path: 'src/新 名.ts', added: 3, removed: 0 },
      { path: 'new.bin', added: null, removed: null },
      { path: 'tab\there.txt', added: 0, removed: 4 },
    ])
  })

  it('冲突文件重复出现时取后一条，空输出与残缺记录不出错', () => {
    expect(parseNumstat('0\t0\tf\x005\t1\tf\x00')).toEqual([{ path: 'f', added: 5, removed: 1 }])
    expect(parseNumstat('')).toEqual([])
    expect(parseNumstat('1\t1\t\x00old.ts\x00')).toEqual([])
  })
})

describe('countAddedLines', () => {
  it('末尾没有换行的内容算一行，含 NUL 视为二进制', () => {
    const count = (text: string) => countAddedLines(Buffer.from(text))
    expect(count('')).toBe(0)
    expect(count('a\nb\n')).toBe(2)
    expect(count('a\r\n中文')).toBe(2)
    expect(count('a\0b')).toBeNull()
  })
})

describe('parseBranchRefs', () => {
  const REFS =
    [
      'refs/heads/main\0main\0hash1\0origin/main\0*',
      'refs/heads/feature/x\0feature/x\0hash2\0\0',
      'refs/remotes/origin/main\0origin/main\0hash3\0\0',
      'refs/remotes/origin/HEAD\0origin/HEAD\0hash3\0\0',
      'refs/remotes/origin/topic\0origin/topic\0hash4\0\0',
    ].join('\n') + '\n'

  it('分出本地/远端、排除 */HEAD、识别当前分支与 upstream', () => {
    expect(parseBranchRefs(REFS)).toEqual({
      current: 'main',
      local: [
        { name: 'main', head: 'hash1', upstream: 'origin/main' },
        { name: 'feature/x', head: 'hash2' },
      ],
      remote: [
        { name: 'origin/main', head: 'hash3' },
        { name: 'origin/topic', head: 'hash4' },
      ],
    })
  })

  it('空仓库 / detached 没有 HEAD 标记', () => {
    expect(parseBranchRefs('')).toEqual({ current: null, local: [], remote: [] })
    expect(parseBranchRefs('refs/heads/main\0main\0hash1\0\0\n')).toMatchObject({
      current: null,
      local: [{ name: 'main', head: 'hash1' }],
    })
  })
})

describe('parseNameStatus', () => {
  it('普通状态与重命名/复制（原路径在前，新路径在后）', () => {
    expect(
      parseNameStatus('A\0a.txt\0M\0b txt\0R100\0old.txt\0new.txt\0C75\0src.txt\0dst.txt\0D\0gone.txt\0'),
    ).toEqual([
      { path: 'a.txt', status: 'A' },
      { path: 'b txt', status: 'M' },
      { path: 'new.txt', origPath: 'old.txt', status: 'R100' },
      { path: 'dst.txt', origPath: 'src.txt', status: 'C75' },
      { path: 'gone.txt', status: 'D' },
    ])
  })

  it('空输出与残缺记录', () => {
    expect(parseNameStatus('')).toEqual([])
    expect(parseNameStatus('A\0')).toEqual([])
    expect(parseNameStatus('R100\0old.txt\0')).toEqual([])
    expect(parseNameStatus('\0A\0a.txt\0')).toEqual([{ path: 'a.txt', status: 'A' }])
  })
})
