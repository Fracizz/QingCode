import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  AGENT_CAPABILITIES, PROJECT_BRIDGE, PROJECT_BRIDGE_TIMEOUT_MS, isTerminalDelegationStatus, parseDelegationBridgeAction, parseDelegationTask,
  type AgentKind, type DelegationBridgeAction,
} from '@qn/protocol'
import { asRecord } from '../agentV2'
import { IpcClient } from '../client'
import { resolvePaths } from '../paths'
import { compareVersions } from '../workspace/agents/updatesLogic'
import type { AgentLaunchExtras } from './agentLaunch'

export const TERMINAL_DELEGATION_ENV = 'QINGCODE_TERMINAL_DELEGATION'
const MCP_NAME = 'qingcode_delegation'
const MAX_RPC_MS = PROJECT_BRIDGE_TIMEOUT_MS + 1500
const MAX_TOOL_OUTPUT = 48_000
const MAX_WAIT_SECONDS = 20
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

const id = { type: 'string', description: 'QingCode task ID.' }
const prompt = { type: 'string', description: 'Self-contained instructions. Omit credentials and local-only paths.' }
const tool = (name: string, description: string, properties: Record<string, unknown> = {}, required = Object.keys(properties)) => ({
  name: `qingcode_${name}`, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
})
const TOOLS = [
  tool('targets', 'Find ready QingCode workers and their trusted project paths before starting a task.'),
  tool('start', 'Delegate work requested by the user. Use an independent worktree when the worker will edit files.', {
    target: { type: 'string', description: 'Worker target ID from qingcode_targets.' },
    agent: { enum: ['codex', 'claude', 'pi'], type: 'string' },
    cwd: { type: 'string', description: 'Absolute project path on the worker host.' },
    prompt,
    title: { type: 'string', maxLength: 80, description: 'Short task name shown to the user and used as the worker conversation name, e.g. "Add order export API".' },
    model: { type: 'string', maxLength: 200, description: 'Worker model ID. Omit to use the worker agent default. Pass only when the user asked for a model.' },
    effort: { type: 'string', maxLength: 200, description: 'Worker reasoning effort such as low, medium or high. Omit to use the model default.' },
    serviceTier: { type: 'string', maxLength: 200, description: 'Codex service tier ID such as fast. Pass only when the user asked for it; other agents ignore it.' },
    operationId: { type: 'string', maxLength: 128, description: 'Unique ID chosen before start. Keep it to query the receipt if the reply is lost. Repeating the same request with this ID returns the original task.' },
    expectPatch: { type: 'boolean', description: 'Set true with a worktree when a non-empty patch is required. Check completion.patch after wait.' },
    worktree: { type: 'object', properties: {
      base: { type: 'string', description: 'Git ref available on both targets.' },
      delivery: { enum: ['worker'], description: 'Review and apply on the worker using its current branch. Omit base in this mode.' },
    }, additionalProperties: false },
  }, ['target', 'agent', 'cwd', 'prompt']),
  tool('list', 'List recent QingCode tasks started from this terminal.'),
  tool('receipt', 'Recover a task and its delivery state using the operation ID supplied to start.', {
    operationId: { type: 'string', maxLength: 128 },
  }),
  tool('read', 'Read a task, its latest result and any pending approval visible to this coordinator.', { id }),
  tool('wait', 'Wait briefly for a task result or pending approval. If it is still running, wait again by task ID.', {
    id, seconds: { type: 'integer', minimum: 1, maximum: MAX_WAIT_SECONDS },
  }, ['id']),
  tool('send', 'Send follow-up instructions to a QingCode worker in its existing task.', { id, prompt }),
  tool('stop', 'Stop a QingCode task started from this terminal.', { id }),
  tool('diff', 'Read a small worktree patch. Large patches can be opened in the QingCode review view.', { id }),
  tool('approve', 'Resolve one pending worker tool approval only when the user enabled coordinator approval in QingCode. User questions stay with the user.', {
    id, requestId: { type: 'string', description: 'Value of pendingApproval.requestId as a string.' },
    decision: { type: 'string', enum: ['accept', 'decline'] },
  }),
]

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true }
type ToolClient = Pick<IpcClient, 'request' | 'close'>
type ToolScope = { stateDir: string; terminal: string }
const connect = (stateDir: string): Promise<ToolClient> => IpcClient.connect(resolvePaths(stateDir))

function result(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

/** 工具只从本次进程取终端身份，模型输入不能覆盖来源。 */
export async function callTerminalDelegationTool(
  scope: ToolScope, name: unknown, params: unknown, open = connect,
): Promise<ToolResult> {
  const definition = TOOLS.find((item) => item.name === name)
  if (!definition) return result('Unknown QingCode terminal delegation tool.', true)
  const operation = definition.name.slice('qingcode_'.length)
  const args = asRecord(params) ?? {}
  const wireOperation = operation === 'start' && (args.operationId !== undefined || args.expectPatch === true) ? 'startTracked' : operation
  const action = parseDelegationBridgeAction({ ...args, operation: operation === 'wait' ? 'read' : wireOperation })
  const seconds = args.seconds ?? MAX_WAIT_SECONDS
  if (!action || (operation === 'wait' && (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > MAX_WAIT_SECONDS))) {
    return result('Invalid QingCode task arguments.', true)
  }
  let client: ToolClient | undefined
  try {
    client = await open(scope.stateDir)
    const deadline = Date.now() + Number(seconds) * 1000
    let latest: unknown
    do {
      const timeout = operation === 'wait' ? Math.max(1, deadline - Date.now()) : MAX_RPC_MS
      const reply = asRecord(await requestAction(client, scope.terminal, action, timeout).catch((error: unknown) => {
        if (operation !== 'wait' || Date.now() < deadline || latest === undefined) throw error
        return { ok: true, data: latest }
      }))
      if (reply?.ok !== true) return result(String(asRecord(reply?.error)?.message ?? 'QingCode delegation failed.'), true)
      latest = reply.data
      if (operation !== 'wait') break
      const task = parseDelegationTask(latest)
      if (!task) return result('QingCode returned an invalid task.', true)
      if (task.status === 'waiting' || isTerminalDelegationStatus(task.status)) break
      await sleep(Math.max(0, Math.min(3000, deadline - Date.now())))
    } while (Date.now() < deadline)
    const data = action.operation === 'list' && Array.isArray(latest)
      ? latest.map((entry: unknown) => {
        const task = asRecord(entry)
        return task && { id: task.id, status: task.status, workerTargetId: task.workerTargetId, updatedAt: task.updatedAt }
      }) : latest
    const text = JSON.stringify(data ?? null)
    if (text.length > MAX_TOOL_OUTPUT || (action.operation === 'diff' && asRecord(data)?.truncated === true)) {
      return result(action.operation === 'diff' ? 'The patch is too large for this tool. Open it in the QingCode review view.'
        : 'This response is too large. Request a specific task by ID or use the QingCode delegation view.', true)
    }
    return result(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'QingCode delegation failed.'
    return result(action.operation === 'startTracked' && action.operationId
      ? `${message} If the reply was lost, call qingcode_receipt with operationId ${action.operationId}.` : message, true)
  } finally {
    client?.close()
  }
}

function requestAction(client: ToolClient, terminal: string, action: DelegationBridgeAction, timeout: number): Promise<unknown> {
  return client.request(PROJECT_BRIDGE.call, { kind: 'delegation', terminal, action }, timeout)
}

function readScope(args: readonly string[]): ToolScope | undefined {
  if (args[0] !== '--state-dir' || !args[1] || args.length !== 2) return
  const terminal = process.env[TERMINAL_DELEGATION_ENV]
  if (terminal && terminal.length <= 128 && terminal.trim() && !terminal.includes('\0')) return { stateDir: args[1], terminal }
}

/** 交互式 Claude/Codex 使用 MCP 的 stdio 传输。pi 扩展也复用这组工具和请求校验。 */
export async function runTerminalDelegationMcp(args: readonly string[]): Promise<void> {
  const scope = readScope(args)
  if (!scope) throw new Error('Missing QingCode terminal delegation binding.')
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const respond = (frame: Record<string, unknown>) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  for await (const line of lines) {
    let request: Record<string, unknown> | null
    try {
      if (line.length > 256_000) throw new Error('Oversized request.')
      request = asRecord(JSON.parse(line))
    } catch {
      respond({ id: null, error: { code: -32700, message: 'Invalid MCP JSON.' } })
      continue
    }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      respond({ id: null, error: { code: -32600, message: 'Invalid MCP request.' } })
      continue
    }
    if (request.id === undefined) continue
    const responseId = request.id
    const params = asRecord(request.params)
    switch (request.method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
        const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0]
        respond({ id: responseId, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: MCP_NAME, version: '1' } } })
        break
      }
      case 'ping':
        respond({ id: responseId, result: {} })
        break
      case 'tools/list':
        respond({ id: responseId, result: { tools: TOOLS } })
        break
      case 'tools/call':
        respond({ id: responseId, result: await callTerminalDelegationTool(scope, params?.name, params?.arguments) })
        break
      default:
        respond({ id: responseId, error: { code: -32601, message: 'Unknown MCP method.' } })
    }
  }
}

/** Shell 在 Agent 正常退出后回收身份，异常退出仍由 daemon 侧收尾。 */
export async function runTerminalDelegationRelease(args: readonly string[]): Promise<void> {
  const scope = readScope(args)
  if (!scope) return
  let client: ToolClient | undefined
  try {
    client = await connect(scope.stateDir)
    await client.request(PROJECT_BRIDGE.call, { kind: 'terminalDelegationRelease', terminal: scope.terminal })
  } catch {
    // 退出时连接可能已经被关闭，不打断正常 Shell 切换。
  } finally {
    client?.close()
  }
}

function runtimeCommand(subcommand: string, stateDir: string): { argv: [string, ...string[]]; env: Record<string, string> } {
  return {
    argv: [process.execPath, process.argv[1]!, subcommand, '--state-dir', stateDir],
    env: process.env.ELECTRON_RUN_AS_NODE === '1' ? { ELECTRON_RUN_AS_NODE: '1' } : {},
  }
}

export function terminalDelegationReleaseCommand(stateDir: string) {
  return runtimeCommand('agents-release', stateDir)
}

async function nativeFile(stateDir: string, name: string, data: string): Promise<string> {
  const { runDir } = resolvePaths(stateDir)
  const path = join(runDir, name)
  const tmp = join(runDir, randomUUID())
  await mkdir(runDir, { recursive: true, mode: 0o700 })
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined)
  }
  return path
}

function tomlString(value: string): string {
  // 避免 Windows PowerShell 向原生命令传参时吃掉内嵌的双引号。
  if (!/[\u0000-\u001f'\u007f]/.test(value)) return "'" + value + "'"
  if (!/[\u0000-\u001f\u007f]/.test(value) && !value.includes("'''")) return "'''" + value + "'''"
  return JSON.stringify(value)
}

/** 只改变被选中的交互式进程。受管配置仍可禁用附加的 MCP。 */
export async function createTerminalDelegationTools(stateDir: string, kind: AgentKind, handle: string, version?: string): Promise<AgentLaunchExtras> {
  const { argv: [command, ...args], env: runtimeEnv } = runtimeCommand('agents-mcp', stateDir)
  const env = { [TERMINAL_DELEGATION_ENV]: handle }
  const support = AGENT_CAPABILITIES[kind].terminalDelegationTools
  // 只启用已核对支持进程级配置的版本。
  if (!support || (support.since && (compareVersions(version ?? '', support.since) ?? -1) < 0)) return { args: [], env }
  try {
    if (support.via === 'extension') {
      const file = await nativeFile(stateDir, 'terminal-delegation-pi.mjs', piToolSource(command, args, runtimeEnv))
      return { args: ['--extension', file], env }
    }
    if (kind === 'codex') {
      if (process.platform === 'win32' && [command, ...args].some((part) => /[\u0000-\u001f%!?"&|<>^]/.test(part) || part.includes("'''"))) {
        return { args: [], env }
      }
      const key = 'mcp_servers.' + MCP_NAME
      return { args: [
        '--no-daemon', '-c', key + '.command=' + tomlString(command),
        '-c', key + '.args=[' + args.map(tomlString).join(', ') + ']',
        '-c', key + '.env_vars=[' + tomlString(TERMINAL_DELEGATION_ENV) + ']',
        ...(Object.keys(runtimeEnv).length ? ['-c', key + ".env.ELECTRON_RUN_AS_NODE='1'"] : []),
      ], env }
    }
    const profile = JSON.stringify({ mcpServers: { [MCP_NAME]: {
      type: 'stdio', command, args, env: { ...runtimeEnv, [TERMINAL_DELEGATION_ENV]: '${QINGCODE_TERMINAL_DELEGATION}' },
    } } })
    const file = await nativeFile(stateDir, 'terminal-delegation-mcp.json', profile)
    return { args: ['--mcp-config', file], env }
  } catch {
    // 生成的辅助文件无法写入时，正常启动终端，交给用户显式插入派发说明。
    return { args: [], env }
  }
}

function piToolSource(command: string, args: string[], env: Record<string, string>): string {
  return `import { spawn } from 'node:child_process'
import { Type } from '@sinclair/typebox'

const tools = ${JSON.stringify(TOOLS)}
const command = ${JSON.stringify(command)}
const args = ${JSON.stringify(args)}
const runtimeEnv = ${JSON.stringify(env)}
const toType = (schema) => {
  const { enum: values, properties, required = [], type, ...options } = schema
  if (values) return Type.Union(values.map((value) => Type.Literal(value)), options)
  if (type === 'string') return Type.String(options)
  if (type === 'integer') return Type.Integer(options)
  if (type === 'boolean') return Type.Boolean(options)
  return Type.Object(Object.fromEntries(Object.entries(properties).map(([name, field]) => {
    const child = toType(field)
    return [name, required.includes(name) ? child : Type.Optional(child)]
  })), options)
}

function call(name, parameters, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...runtimeEnv }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, signal })
    let output = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stdin.on('error', reject)
    child.once('error', reject)
    child.once('close', (code) => {
      try {
        if (code !== 0) throw new Error()
        const result = output.trim().split('\\n').map((line) => JSON.parse(line)).find((frame) => frame.id === 2)?.result
        if (!result || !Array.isArray(result.content)) throw new Error()
        resolve(result)
      } catch {
        reject(new Error('The QingCode terminal delegation helper did not return a result.'))
      }
    })
    const send = (method, params, id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })
    child.stdin.end([
      send('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'qingcode-pi', version: '1' }, capabilities: {} }, 1),
      send('notifications/initialized'),
      send('tools/call', { name, arguments: parameters }, 2),
    ].join('\\n') + '\\n')
  })
}

export default function (pi) {
  if (!process.env.${TERMINAL_DELEGATION_ENV}) return
  for (const { name, description, inputSchema } of tools) {
    pi.registerTool({ name, label: name, description, parameters: toType(inputSchema),
      async execute(_id, params, signal) {
        const reply = await call(name, params, signal)
        if (reply.isError) throw new Error(reply.content[0].text)
        return { content: reply.content, details: {} }
      },
    })
  }
}
`
}
