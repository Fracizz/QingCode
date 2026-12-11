import { open } from 'node:fs/promises'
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

const HELP = [
  'Use the QingCode command prefix from this conversation and append one of the following commands.',
  '  skill | targets | list',
  '  start --target <name-or-id> --agent codex|claude|pi --cwd <absolute-worker-path> (--prompt <text> | --prompt-file <file>)',
  '  read <id> | wait <id> [--timeout <seconds>] | stop <id>',
  '  send <id> (--prompt <text> | --prompt-file <file>)',
  'All commands accept --json. Run targets first to see ready workers, available agents, and trusted projects.',
  'Give each worker a self-contained task. Hand off code across machines by Git branch or commit. Do not include credentials or paths from your own machine in the task.',
  'Use wait instead of frequent polling. It checks every 3 seconds, defaults to 300 seconds and accepts at most 1800.',
  'Users handle approvals and questions in QingCode. Agents must never answer on their behalf.',
].join('\n')

type Command = {
  operation: string
  stateDir?: string
  route?: string
  thread?: string
  json: boolean
  timeout: number
  action?: unknown
  promptFile?: string
}

const GLOBAL_FLAGS = ['--state-dir', '--route', '--thread']
const PROMPT_FLAGS = ['--prompt', '--prompt-file']
const FLAGS: Readonly<Record<string, readonly string[]>> = {
  skill: [], targets: [], list: [],
  start: ['--target', '--agent', '--cwd', ...PROMPT_FLAGS],
  read: [], wait: ['--timeout'], send: PROMPT_FLAGS, stop: [],
}

export function parseDelegationCli(args: readonly string[]): Command {
  const fields = new Map<string, string>()
  const positional: string[] = []
  const readId = new Set(['read', 'send', 'stop', 'wait'])
  let json = false
  let operation: string | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--json') {
      json = true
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
  if (operation !== 'skill' && (!stateDir || !route)) {
    throw new Error('Missing QingCode connection. Use the command provided in the chat.')
  }
  if (thread !== undefined && (!thread.trim() || thread.length > 4096 || thread.includes('\0'))) {
    throw new Error('Invalid coordinator thread id.')
  }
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
  const action = operation === 'skill' ? undefined : {
    operation: operation === 'wait' ? 'read' : operation,
    id: positional[0],
    target: fields.get('--target'),
    agent: fields.get('--agent'),
    cwd: fields.get('--cwd'),
    prompt: promptFile ? 'file' : prompt,
  }
  if (action && !parseDelegationBridgeAction(action)) throw new Error('Invalid task id, worker, project path or prompt.')
  return { operation, stateDir, route, thread, json, timeout, action, promptFile }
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
  io: { stdout(line: string): void; stderr(line: string): void } = {
    stdout: (line) => process.stdout.write(line + '\n'), stderr: (line) => process.stderr.write(line + '\n'),
  },
  connect = defaultConnect,
  pause: (ms: number) => Promise<unknown> = sleep,
): Promise<number> {
  let client: CliClient | undefined
  let json = args.includes('--json')
  const print = (reply: Reply) => {
    if (json) io.stdout(JSON.stringify(reply))
    else if (reply.ok === true) io.stdout(typeof reply.data === 'string' ? reply.data : JSON.stringify(reply.data, null, 2))
    else io.stderr(String(asRecord(reply.error)?.message ?? 'The agents command failed.'))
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
        kind: 'delegation', route: command.route, thread: command.thread, action: value,
      }, timeout))
      return reply?.ok === true ? { ok: true, data: reply.data } : { ok: false, error: reply?.error }
    }
    if (command.operation !== 'wait') {
      const reply = await request(action)
      print(reply)
      return reply.ok ? 0 : 1
    }
    const deadline = Date.now() + command.timeout * 1000
    let last: unknown
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      const reply = await request(action, Math.min(remaining, PROJECT_BRIDGE_TIMEOUT_MS + 1500)).catch((error: unknown) => {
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
      const delay = Math.min(3000, deadline - Date.now())
      if (delay > 0) await pause(delay)
    }
    print({ ok: false, data: last, error: { code: 'timeout', message: 'Task is still running. Run wait again to check its result.' } })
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
