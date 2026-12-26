import { describe, expect, it } from 'vitest'
import {
  parseSessionConfig,
  encodeCwdDir,
  listPiSessions,
  parseSessionLines,
  sameCwd,
  type SessionIo,
} from './sessions'

const header = (cwd: string) =>
  JSON.stringify({ type: 'session', version: 3, id: 's-1', timestamp: '2026-11-25T10:00:00.000Z', cwd })

describe('会话目录名与 cwd 过滤', () => {
  it('Windows / POSIX 路径都按官方格式编码', () => {
    expect(encodeCwdDir('D:\\code\\qingcode-next')).toBe('--D--code-qingcode-next--')
    expect(encodeCwdDir('/home/user/proj')).toBe('--home-user-proj--')
  })

  it('sameCwd 忽略大小写与分隔符差异（Windows）', () => {
    expect(sameCwd('D:\\code\\proj', 'd:/code/proj')).toBe(
      process.platform === 'win32' ? true : false,
    )
    expect(sameCwd('/work', '/work/')).toBe(true)
  })

  it('Windows 会话可匹配 SFTP 项目路径，保留 POSIX 路径原义', () => {
    expect(sameCwd('/D:/Code/demo', 'd:\\code\\demo', 'win32')).toBe(true)
    expect(sameCwd('D:\\Code\\demo', '/d:/code/demo/', 'win32')).toBe(true)
    expect(sameCwd('/D:/Code/demo', 'D:\\code\\other', 'win32')).toBe(false)
    expect(sameCwd('/D:/Code/demo', 'D:/Code/demo', 'linux')).toBe(false)
  })
})

describe('session-format 头部解析', () => {
  it.each(['/old/2026-11-25T10-00-00-000Z_root-1.jsonl', 'D:\\old\\2026-11-25T10-00-00-000Z_root-1.jsonl'])(
    '按公开文件名提取分支来源 %s', (parentSession) => {
      expect(parseSessionLines([JSON.stringify({ ...JSON.parse(header('/work')), parentSession })]))
        .toMatchObject({ id: 's-1', forkedFromId: 'root-1' })
    },
  )

  it('只读头部、首条用户消息与会话名', () => {
    const lines = [
      header('D:\\code\\proj'),
      JSON.stringify({ type: 'message', message: { role: 'system', content: '' } }),
      JSON.stringify({
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: '请重构登录模块' }] },
      }),
      JSON.stringify({ type: 'session_info', name: '登录重构' }),
    ]
    expect(parseSessionLines(lines)).toMatchObject({
      id: 's-1',
      cwd: 'D:\\code\\proj',
      preview: '请重构登录模块',
      name: '登录重构',
      createdAt: Math.floor(Date.parse('2026-11-25T10:00:00.000Z') / 1000),
    })
  })

  it('截断的最后一行不是完整 JSON 时忽略，不影响头部', () => {
    const parsed = parseSessionLines([header('/work'), '{"type":"message",'])
    expect(parsed?.id).toBe('s-1')
    expect(parsed?.preview).toBeUndefined()
  })

  it('没有 session 头或非 .jsonl 文件都不算会话', () => {
    expect(parseSessionLines(['{"type":"message"}'])).toBeNull()
    expect(parseSessionLines([JSON.stringify({ type: 'session', id: '', cwd: '/w' })])).toBeNull()
  })
})

describe('listPiSessions（只读会话文件）', () => {
  const cwd = process.platform === 'win32' ? 'D:\\code\\proj' : '/work/proj'
  const sub = encodeCwdDir(cwd)

  it('同时支持默认分组目录与平铺的自定义 session-dir，并按 header.cwd 过滤', () => {
    const files: Record<string, string> = {
      [`ROOT/${sub}/a.jsonl`]: `${header(cwd)}\n`,
      'ROOT/flat-b.jsonl': `${header(cwd)}\n`,
      'ROOT/other-c.jsonl': `${header('/somewhere/else')}\n`,
      'ROOT/not-session.jsonl': '{"type":"message"}\n',
      'ROOT/auth.json': '{"token":"must-not-be-read"}\n',
    }
    const io: SessionIo = {
      // Windows 下 path.join 用反斜杠，假 IO 统一按正斜杠查表。
      readDir: (rawDir) => {
        const dir = rawDir.replace(/\\/g, '/')
        return [...new Set(Object.keys(files)
          .filter((file) => file.startsWith(`${dir}/`))
          .map((file) => file.slice(dir.length + 1).split('/')[0]!))]
      },
      stat: () => ({ mtimeMs: 1_700_000_000_000 }),
      readHead: (file) => files[file.replace(/\\/g, '/')] ?? '',
    }
    const result = listPiSessions(cwd, io, 'ROOT')
    expect(result.map((info) => info.meta.id)).toEqual(['s-1', 's-1'])
    expect(result).toHaveLength(2)
    expect(result[0]?.sessionFile).toContain('.jsonl')
    expect(result[0]?.meta.updatedAt).toBe(1_700_000_000)
    // 认证文件从不在读取列表里。
    expect(Object.keys(files).filter((file) => file.endsWith('auth.json'))).toHaveLength(1)
    expect(result.some((info) => info.sessionFile.endsWith('auth.json'))).toBe(false)
    expect(listPiSessions([cwd, '/somewhere/else'], io, 'ROOT')).toHaveLength(3)
    expect(listPiSessions(undefined, io, 'ROOT')).toHaveLength(3)
  })

  it('会话目录不存在时返回空列表，不抛错', () => {
    const io: SessionIo = {
      readDir: () => {
        throw new Error('ENOENT')
      },
      stat: () => ({ mtimeMs: 0 }),
      readHead: () => '',
    }
    expect(listPiSessions(cwd, io, 'MISSING')).toEqual([])
  })
})

describe('parseSessionConfig', () => {
  const line = (value: unknown) => JSON.stringify(value)
  it('按条目顺序取最后一次的模型与思考档位，模型带 provider 前缀与 model/list 对齐', () => {
    expect(parseSessionConfig([
      line({ type: 'session', id: 's1' }),
      line({ type: 'model_change', provider: 'openai', modelId: 'gpt-5' }),
      line({ type: 'thinking_level_change', thinkingLevel: 'low' }),
      line({ type: 'message', message: { role: 'user', content: 'x' } }),
      line({ type: 'message', message: { role: 'assistant', provider: 'anthropic', model: 'claude-opus-5-5', thinkingLevel: 'high' } }),
      '{"type":"model_change", 截断',
    ])).toEqual({ model: 'anthropic/claude-opus-5-5', thinkingLevel: 'high' })
  })

  it('显式切换晚于回复时以切换为准；没有记录时为空', () => {
    expect(parseSessionConfig([
      line({ type: 'message', message: { role: 'assistant', provider: 'a', model: 'm1', thinkingLevel: 'high' } }),
      line({ type: 'model_change', provider: 'b', modelId: 'm2' }),
      line({ type: 'thinking_level_change', thinkingLevel: 'minimal' }),
    ])).toEqual({ model: 'b/m2', thinkingLevel: 'minimal' })
    expect(parseSessionConfig([line({ type: 'session', id: 's1' })])).toEqual({ model: null, thinkingLevel: null })
  })
})
