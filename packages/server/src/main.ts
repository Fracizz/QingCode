import path from 'node:path'
import { PROTOCOL_VERSION } from '@qn/protocol'
import { QnUsageError, runQn } from './agentctl/cli'
import { CliError, parseArgs } from './args'
import { runConnect } from './connect'
import { runDaemon } from './daemon'
import { ensure } from './ensure'
import { extendDaemonPath } from './nodePath'
import { runDirect, runServe } from './serve'
import { BUILT_AT, VERSION } from './version'
import { runClaudeHistoryWorker } from './claude/sessionReader'
import { publishClaudeStatusLine } from './claude/statusLineCli'
import { runProjectCli } from './projectBridge'

const USAGE = [
  // i18n-ignore: 命令行用法说明，只在终端打印
  '用法: qn-server.cjs version',
  '  | ensure [--state-dir D] [--replace | --force-replace]',
  '  | daemon [--state-dir D]',
  '  | node [--state-dir D]（账户节点网关，由 daemon 拉起）', // i18n-ignore: 命令行用法说明
  '  | connect --stdio [--state-dir D]',
  '  | projects --help',
  // i18n-ignore: 命令行用法说明，只在终端打印
  '  | claude-statusline [--state-dir D]（从 stdin 接收 Claude CLI 状态栏数据）',
  '  | direct enable --listen [host:]port [--allow-public] | direct disable',
  '  | direct grant [--name N] [--host H]... | direct revoke --id ID | direct status',
  '  | serve --listen [host:]port [--allow-public] [--name N] [--host H]...（= enable + grant）',
].join('\n')

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

/** qn 子命令有自己的参数与输出格式，不走 server 的 parseArgs。 */
async function mainQn(argv: string[]): Promise<void> {
  try {
    process.exitCode = await runQn(argv, {
      env: process.env,
      cwd: process.cwd(),
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`),
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // i18n-ignore: qn 命令输出给终端里的 Agent 读取，不随界面语言切换
    const hint = err instanceof QnUsageError ? '\n运行 qn guide 查看用法' : ''
    process.stderr.write(`qn: ${message}${hint}\n`)
    process.exitCode = err instanceof QnUsageError ? 2 : 1
  }
}

async function main(): Promise<void> {
  if (await runClaudeHistoryWorker()) return
  if (process.argv[2] === 'qn') return mainQn(process.argv.slice(3))
  if (process.argv[2] === 'projects') return runProjectCli(process.argv.slice(3))
  const args = parseArgs(process.argv.slice(2))
  switch (args.command) {
    case 'version':
      print({ version: VERSION, protocol: PROTOCOL_VERSION, ...(BUILT_AT !== undefined ? { builtAt: BUILT_AT } : {}) })
      return
    case 'ensure':
      print(await ensure({ stateDir: args.stateDir, replace: args.replace, forceReplace: args.forceReplace }))
      return
    case 'daemon':
      extendDaemonPath()
      await runDaemon({
        stateDir: args.stateDir, version: VERSION, prepareTerminalHost: true,
        ...(BUILT_AT !== undefined ? { builtAt: BUILT_AT } : {}),
        ...(process.argv[1] ? { nodeScript: path.resolve(process.argv[1]) } : {}),
      })
      return
    case 'node': {
      // 按需加载：daemon 主流程不需要网关代码。
      const { runNodeGateway } = await import('./account/nodeGateway')
      await runNodeGateway({ stateDir: args.stateDir, version: VERSION })
      return
    }
    case 'connect':
      await runConnect({ stateDir: args.stateDir })
      return
    case 'claude-statusline':
      await publishClaudeStatusLine(args.stateDir)
      return
    case 'direct':
      print(await runDirect(args))
      return
    case 'serve':
      print(await runServe(args))
      return
  }
}

export { sessionRuntime } from './sessionRuntime'

if (typeof require === 'undefined' || require.main === module) main().catch((err: unknown) => {
  const message = err instanceof CliError
    ? `${err.message}\n${USAGE}`
    : err instanceof Error
      ? err.message
      : String(err)
  process.stderr.write(`qn-server: ${message}\n`)
  process.exitCode = 1
})
