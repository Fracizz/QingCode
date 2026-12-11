import { open, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { Buffer } from 'node:buffer'
import {
  PROJECT_BRIDGE, PROJECT_BRIDGE_TIMEOUT_MS, isTerminalDelegationStatus, parseDelegationBridgeAction, parseDelegationTask,
  type DelegationBridgeAction,
} from '@qn/protocol'
import { asRecord } from '../agentV2'
import { IpcClient, IpcRequestError } from '../client'
import { resolvePaths } from '../paths'
import { TERMINAL_DELEGATION_ENV } from '../terminal/delegationTools'

const HELP = [
  'Use the QingCode command prefix provided by the chat or terminal and append one of the following commands.',
  '  skill | targets | list',
  '  start --target <name-or-id> --agent codex|claude|pi --cwd <absolute-worker-path> (--prompt <text> | --prompt-file <file>) [--title <short task name>] [--model <model>] [--effort <effort>] [--service-tier <tier>] [--worktree worker | --worktree new [--base <ref>]] [--wait [--timeout <seconds>]]',
  '  read <id> | wait <id> [--timeout <seconds>] | stop <id>',
  '  send <id> (--prompt <text> | --prompt-file <file>)',
  '  diff <id> [--out <file>]',
  '  approve <id> --request <request-id> --decision accept|decline',
  'All commands accept --json. Run targets to see ready workers, available agents, trusted projects and which projects are Git repositories. You can delegate to the same target and the same agent in a new session.',
  'For file edits, use --worktree worker to review in QingCode and apply on the worker. It uses the worker project branch and its current commit as the baseline.',
  'To bring changes back, use --worktree new and retrieve the full Git patch with diff <id> --out <file>. Review it in your own repository with git apply --3way and follow its committing rules. The patch includes uncommitted and untracked edits.',
  'Set --base to a commit available on both machines. A shared remote ref such as origin/test also works when it resolves to the same commit on both sides. Avoid refs that exist only on your machine.',
  'If repository rules permit, you can also ask the worker to commit and push its qn/<id> branch to a shared remote for review.',
  'Without a worktree, both sessions use the same project directory. Use that mode for review, analysis or queries and configure the worker for read-only or plan access where supported.',
  'Give the worker self-contained instructions. Keep credentials, coordinator-local paths and files available only on your machine out of the task.',
  'Use start --wait to combine dispatch and waiting. Use wait to resume checking an existing task. Both check every 3 seconds by default, wait for 300 seconds unless specified and accept at most 1800 seconds.',
  'Users handle approvals and questions in QingCode. Agents must never answer questions on their behalf.',
  'Only when the user has enabled coordinator approvals, read and wait show a pendingApproval ({ requestId, kind, summary }) on a waiting task, and wait/start --wait exit with code 4 so you can decide. Run approve once per request with accept or decline, then wait again. Approve only what the task itself clearly needs, decline anything else, and never approve on behalf of the user for questions or access changes. Approvals are one-time; there is no session-wide allow. If the user answers first, approve fails with already_resolved.',
].join('\n')

type Command = {
  operation: string
  stateDir?: string
  route?: string
  thread?: string
  terminal?: string
  json: boolean
  wait: boolean
  timeout: number
  action?: unknown
  promptFile?: string
  out?: string
}

const GLOBAL_FLAGS = ['--state-dir', '--route', '--thread']
const PROMPT_FLAGS = ['--prompt', '--prompt-file']
const FLAGS: Readonly<Record<string, readonly string[]>> = {
  skill: [], targets: [], list: [],
  start: ['--target', '--agent', '--cwd', ...PROMPT_FLAGS, '--title', '--model', '--effort', '--service-tier', '--worktree', '--base', '--timeout'],
  read: [], wait: ['--timeout'], send: PROMPT_FLAGS, stop: [], diff: ['--out'], approve: ['--request', '--decision'],
}

export function parseDelegationCli(args: readonly string[], terminalHandle = process.env[TERMINAL_DELEGATION_ENV]): Command {
  const fields = new Map<string, string>()
  const positional: string[] = []
  const readId = new Set(['read', 'send', 'stop', 'wait', 'diff', 'approve'])
  let json = false
  let wait = false
  let currentTerminal = false
  let operation: string | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--json') {
      json = true
    } else if (arg === '--current-terminal' && !currentTerminal) {
      currentTerminal = true
    } else if (arg === '--wait' && operation === 'start' && !wait) {
      wait = true
    } else if (arg === '--help' && !operation) {
      operation = 'skill'
    } else if (arg.startsWith('--')) {
      const allowed = GLOBAL_FLAGS.includes(arg) || (operation && FLAGS[operation]?.includes(arg))
      const value = args[++index]
      if (!allowed || !value || (arg !== '--prompt' && value.startsWith('--')) || fields.has(arg)) {
        throw new Error('Invalid command flags. Run agents --help for usage.')
      }
      fields.set(arg, value)
    } else if (!operation) {
      operation = arg
    } else {
      positional.push(arg)
    }
  }
  if (!operation || !Object.hasOwn(FLAGS, operation) || positional.length !== (readId.has(operation) ? 1 : 0)) {
    throw new Error('Invalid agents command. Run agents --help for usage.')
  }
  const stateDir = fields.get('--state-dir')
  const route = fields.get('--route')
  const thread = fields.get('--thread')
  const terminal = currentTerminal ? terminalHandle : undefined
  if (currentTerminal && (!terminal?.trim() || terminal.length > 128 || terminal.includes('\0') || route || thread)) {
    throw new Error('The current process has no QingCode terminal binding. Use the terminal where this guide was shown.')
  }
  if (operation !== 'skill' && (!stateDir || (!route && !terminal))) {
    throw new Error('Missing QingCode connection. Use the command provided by the chat or terminal.')
  }
  if (thread !== undefined && (!thread.trim() || thread.length > 4096 || thread.includes('\0'))) {
    throw new Error('Invalid coordinator thread id.')
  }
  wait ||= operation === 'wait'
  if (fields.has('--timeout') && !wait) throw new Error('--timeout requires wait or start --wait.')
  const timeoutValue = fields.get('--timeout') ?? '300'
  const timeout = Number(timeoutValue)
  if (!/^\d+$/.test(timeoutValue) || timeout < 1 || timeout > 1800) {
    throw new Error('--timeout must be a whole number of seconds from 1 to 1800.')
  }
  const promptFile = fields.get('--prompt-file')
  const prompt = fields.get('--prompt')
  if ((operation === 'start' || operation === 'send') && (prompt === undefined) === (promptFile === undefined)) {
    throw new Error('Provide exactly one of --prompt and --prompt-file.')
  }
  const worktree = fields.get('--worktree')
  const base = fields.get('--base')
  if ((worktree !== undefined && worktree !== 'new' && worktree !== 'worker') || (base !== undefined && worktree !== 'new')) {
    throw new Error('Use --worktree new [--base <ref>] or --worktree worker.')
  }
  const action = operation === 'skill' ? undefined : {
    operation: operation === 'wait' ? 'read' : operation,
    id: positional[0],
    target: fields.get('--target'),
    agent: fields.get('--agent'),
    cwd: fields.get('--cwd'),
    prompt: promptFile ? 'file' : prompt,
    ...(fields.has('--title') ? { title: fields.get('--title') } : {}),
    ...(fields.has('--model') ? { model: fields.get('--model') } : {}),
    ...(fields.has('--effort') ? { effort: fields.get('--effort') } : {}),
    ...(fields.has('--service-tier') ? { serviceTier: fields.get('--service-tier') } : {}),
    requestId: fields.get('--request'),
    decision: fields.get('--decision'),
    ...(worktree ? { worktree: worktree === 'worker' ? { delivery: 'worker' } : { base } } : {}),
  }
  if (operation === 'approve' && (!fields.has('--request') || !fields.has('--decision'))) {
    throw new Error('approve requires --request and --decision accept|decline.')
  }
  if (action && !parseDelegationBridgeAction(action)) throw new Error('Invalid task id, worker, project path, prompt or approval decision.')
  return { operation, stateDir, route, thread, ...(terminal ? { terminal } : {}), json, wait, timeout, action, promptFile, out: fields.get('--out') }
}

async function filePrompt(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const size = 32000 * 4 + 1
    const stat = await file.stat()
    if (!stat.isFile() || stat.size >= size) throw new Error('Expected a prompt file with at most 32000 characters.')
    const buffer = Buffer.alloc(size)
    let length = 0
    while (length < size) {
      const { bytesRead } = await file.read(buffer, length, size - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    if (length === size) throw new Error('Expected a prompt file with at most 32000 characters.')
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))
  } finally {
    await file.close()
  }
}

type Reply = Record<string, unknown>
type CliClient = Pick<IpcClient, 'request' | 'close'>
const defaultConnect = (stateDir: string): Promise<CliClient> => IpcClient.connect(resolvePaths(stateDir))

export async function runDelegationCli(
  args: readonly string[],
  io: { stdout(text: string | Uint8Array): void; stderr(line: string): void } = {
    stdout: (text) => process.stdout.write(text), stderr: (line) => process.stderr.write(line + '\n'),
  },
  connect = defaultConnect,
  pause: (ms: number) => Promise<unknown> = sleep,
): Promise<number> {
  let client: CliClient | undefined
  let json = args.includes('--json')
  const print = (reply: Reply) => {
    if (json) io.stdout(JSON.stringify(reply) + '\n')
    else if (reply.ok === true) io.stdout((typeof reply.data === 'string' ? reply.data : JSON.stringify(reply.data, null, 2)) + '\n')
    else io.stderr(String(asRecord(reply.error)?.message ?? 'The agents command failed.'))
  }
  // 主控代批开启时，等待中的任务停在待审批项上：退出码 4，让主控有机会决定后再次 wait。
  const needsApproval = (reply: Reply): number => {
    print(reply)
    io.stderr('The task is waiting for an approval. Run approve with the pendingApproval requestId, then wait again.')
    return 4
  }
  try {
    const command = parseDelegationCli(args)
    json = command.json
    if (command.operation === 'skill') {
      print({ ok: true, data: HELP })
      return 0
    }
    const action = parseDelegationBridgeAction(command.promptFile
      ? { ...asRecord(command.action), prompt: await filePrompt(command.promptFile) } : command.action)
    if (!action) throw new Error('Prompt must contain 1 to 32000 characters.')
    client = await connect(command.stateDir!)
    const request = async (value: DelegationBridgeAction, timeout = PROJECT_BRIDGE_TIMEOUT_MS + 1500) => {
      const reply = asRecord(await client!.request(PROJECT_BRIDGE.call, {
        kind: 'delegation',
        ...(command.terminal ? { terminal: command.terminal } : { route: command.route, thread: command.thread }),
        action: value,
      }, timeout))
      return reply?.ok === true ? { ok: true, data: reply.data } : { ok: false, error: reply?.error }
    }
    let last: unknown
    let id = 'id' in action ? action.id : undefined
    if (command.operation !== 'wait') {
      const reply = await request(action)
      if (!reply.ok) {
        print(reply)
        return 1
      }
      if (action.operation === 'diff') {
        const data = asRecord(reply.data)
        if (typeof data?.patch !== 'string') throw new Error('The desktop returned an invalid patch.')
        if (data.truncated === true) {
          print({ ok: false, data, error: { code: 'too_large', message: 'The patch exceeds the transfer limit.' } })
          return 1
        }
        if (!data.patch) {
          // 实测：无改动时写出空文件，git apply 报 No valid patches，主控会误判为交接失败。
          if (json) print(reply)
          else io.stdout(`No changes relative to base ${typeof data.base === 'string' ? data.base : ''}; no patch was written.\n`)
          return 0
        }
        // base64 是含非 UTF-8 文本的补丁，按原始字节写出，git apply 才能对上原文件。
        const bytes = data.encoding === 'base64' ? Buffer.from(data.patch, 'base64') : data.patch
        if (command.out) await writeFile(command.out, bytes, { mode: 0o600 })
        if (json) print(reply)
        else if (!command.out) io.stdout(bytes)
        return 0
      }
      if (!command.wait) {
        print(reply)
        return 0
      }
      const task = parseDelegationTask(reply.data)
      if (!task) throw new Error('The desktop returned an invalid task.')
      if (isTerminalDelegationStatus(task.status)) {
        print(reply)
        return 0
      }
      if (task.pendingApproval) return needsApproval(reply)
      id = task.id
      last = reply.data
    }
    const deadline = Date.now() + command.timeout * 1000
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      const reply = await request({ operation: 'read', id: id! }, Math.min(remaining, PROJECT_BRIDGE_TIMEOUT_MS + 1500)).catch((error: unknown) => {
        if (Date.now() < deadline) throw error
        return undefined
      })
      if (!reply) break
      if (!reply.ok) {
        print(reply)
        return 1
      }
      last = reply.data
      const task = parseDelegationTask(last)
      if (!task) throw new Error('The desktop returned an invalid task.')
      if (isTerminalDelegationStatus(task.status)) {
        print(reply)
        return 0
      }
      if (task.pendingApproval) return needsApproval(reply)
      const delay = Math.min(3000, deadline - Date.now())
      if (delay > 0) await pause(delay)
    }
    print({ ok: false, data: last, error: { code: 'timeout', message: `Task ${id} is still running. Run wait again with this task ID to check its result.` } })
    return 3
  } catch (error) {
    print({ ok: false, error: {
      code: error instanceof IpcRequestError ? error.code : 'agents_cli',
      message: error instanceof Error ? error.message : 'The agents command failed.',
    } })
    return 1
  } finally {
    client?.close()
  }
}
