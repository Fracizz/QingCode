// Claude 的 SessionStart 只支持 command Hook（不发 HTTP Hook），而 /clear、/resume 后的新会话 id 最早由它带来。
// 做法参考 Orca（MIT）：src/main/claude/hooks 用 exec 形式（command + args，不经 Shell）登记 SessionStart，
// 由一个小脚本把 Hook 负载转发到本机回环服务。这里用 daemon 自己的 Node 运行转发脚本，不依赖 curl 或某种 Shell。
// 合规：脚本只转发、不输出任何内容（SessionStart 的 stdout 会进入模型上下文），失败也静默退出，不影响 CLI。
import path from 'node:path'
import { CLAUDE_HOOK_HEADER, CLAUDE_HOOK_TOKEN_ENV, type ClaudeCommandHook } from './claudeHookStatus'

/** Hook 等待上限（秒）；转发脚本自身 2 秒内一定退出。 */
const SESSION_START_TIMEOUT_S = 5

/** 转发脚本：读完 stdin，POST 到 `/claude/SessionStart`，令牌从环境变量取，任何失败都静默退出。 */
export function sessionStartForwarderScript(port: number): string {
  return [
    "'use strict'",
    "const http = require('node:http')",
    'const done = () => process.exit(0)',
    'setTimeout(done, 2000)',
    `const token = process.env.${CLAUDE_HOOK_TOKEN_ENV}`,
    'const chunks = []',
    "process.stdin.on('data', (chunk) => chunks.push(chunk))",
    "process.stdin.on('error', done)",
    "process.stdin.on('end', () => {",
    '  if (!token) return done()',
    '  const body = Buffer.concat(chunks)',
    `  const req = http.request({ host: '127.0.0.1', port: ${port}, path: '/claude/SessionStart', method: 'POST',`,
    `    headers: { '${CLAUDE_HOOK_HEADER}': token, 'content-type': 'application/json', 'content-length': body.length } }, (res) => {`,
    "    res.resume()",
    "    res.on('end', done)",
    '  })',
    "  req.on('error', done)",
    '  req.end(body)',
    '})',
    '',
  ].join('\n')
}

export interface SessionStartRuntime {
  platform: NodeJS.Platform
  /** 运行 daemon 的解释器：远程目标是 node，本机是以 node 模式运行的 Electron */
  execPath: string
  /** 本进程以 ELECTRON_RUN_AS_NODE=1 运行：子进程也要带上，否则会拉起 Electron 应用本身 */
  electronAsNode: boolean
  env: NodeJS.ProcessEnv
}

export interface SessionStartFiles {
  /** 转发脚本（.cjs）的内容与路径 */
  script: { file: string; content: string }
  /** Electron 以 node 模式运行时需要的启动包装（.cmd 或 .sh） */
  launcher?: { file: string; content: string }
  hook: ClaudeCommandHook
}

// cmd 的 /c 只在路径不含这些字符时才原样保留首尾引号（不加 /s），否则不登记 SessionStart。
const CMD_UNSAFE_RE = /[&|<>^%!()"]/

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * 规划 SessionStart Hook 的文件与命令；无法安全构造时返回 null（退回由下一个 HTTP 事件带来新会话 id）。
 * - 普通 node：`node <脚本>`；
 * - Windows 上的 Electron：`cmd.exe /d /c <包装.cmd>`，包装里设 ELECTRON_RUN_AS_NODE 后运行脚本；
 * - POSIX 上的 Electron：`/bin/sh <包装.sh>`。
 */
export function planSessionStartHook(dir: string, port: number, runtime: SessionStartRuntime): SessionStartFiles | null {
  const p = runtime.platform === 'win32' ? path.win32 : path.posix
  const base = p.join(dir, `session-start-${port}`)
  const script = { file: `${base}.cjs`, content: sessionStartForwarderScript(port) }
  const timeout = SESSION_START_TIMEOUT_S
  if (!runtime.electronAsNode) {
    return { script, hook: { type: 'command', command: runtime.execPath, args: [script.file], timeout } }
  }
  if (runtime.platform === 'win32') {
    const file = `${base}.cmd`
    if (CMD_UNSAFE_RE.test(file) || /["%]/.test(runtime.execPath) || /["%]/.test(script.file)) return null
    const root = runtime.env.SystemRoot ?? runtime.env.SYSTEMROOT ?? 'C:\\Windows'
    const content = ['@echo off', 'set ELECTRON_RUN_AS_NODE=1', `"${runtime.execPath}" "${script.file}"`, ''].join('\r\n')
    return { script, launcher: { file, content }, hook: { type: 'command', command: path.win32.join(root, 'System32', 'cmd.exe'), args: ['/d', '/c', file], timeout } }
  }
  const file = `${base}.sh`
  const content = ['#!/bin/sh', `ELECTRON_RUN_AS_NODE=1 exec ${shQuote(runtime.execPath)} ${shQuote(script.file)}`, ''].join('\n')
  return { script, launcher: { file, content }, hook: { type: 'command', command: '/bin/sh', args: [file], timeout } }
}
