import { isAbsolutePath, joinPath, projectPathKey, type ItemView } from '@qn/codex-client'
import { parseShell, type ShellCommand, type ShellList } from './shellCommand'

type Command = Extract<ItemView, { kind: 'command' }>
/** 一项验证。status 为 null 表示运行过，但退出码不能说明它的结果。 */
export type CheckRun = { label: string; cwd: string; status: 'running' | 'passed' | 'failed' | null }
export type CommandActivity = { checks: CheckRun[]; written: string[]; removed: string[] }

const packageManager = /^(?:pnpm|npm|yarn|bun)(?:\.(?:cmd|exe))?(?:\s+(?:(?:--filter|-F|--workspace|-w|--prefix|--dir|-C)\s+\S+|-r|--recursive|--workspaces))*(?:\s+(?:run|exec|x))?\s+/
const runner = /^(?:(?:npx|bunx)(?:\.(?:cmd|exe))?(?:\s+(?:--yes|-y|--no-install))*|(?:uv|poetry|pdm|pipenv)\s+run)\s+/
const wrapper = /^(?:time|timeout(?:\s+-\S+)*\s+[\d.]+[smh]?)\s+/
const checkScript = /^(?:checks?|typecheck|lint|build|test)(?=[:\s]|$)/
const checkProgram = /^(?:vitest|jest|pytest|tsc|eslint|mypy|ruff\s+check|cargo\s+(?:check|clippy|test|build)|go\s+(?:test|vet|build)|dotnet\s+(?:test|build)|python(?:3)?\s+-m\s+(?:pytest|unittest)|node\s+--test)(?=\s|$)/
const nonRunningFlags = /(?:^|\s)(?:--help|-h|--version|--dry-run|--listTests|--list-only|--showConfig)(?=\s|$)/
/** 只准备环境或输出文字的命令，失败时可以认为是同一串里的验证没有通过。 */
const setupCommands = new Set(['cd', 'export', 'set', 'echo', 'printf', 'mkdir', 'source', '.', 'true', 'pwd', 'date'])
/** 开启 pipefail 后，这些只截取或转存输出的命令不影响对验证结果的判断。 */
const outputFilters = new Set(['tail', 'head', 'cat', 'tee', 'sed'])
const temporaryPath = /^(?:\/tmp|\/var\/tmp|\/private\/tmp|\/dev)(?:\/|$)|[\\/]AppData[\\/]Local[\\/]Temp[\\/]/i

function checkLabel(command: ShellCommand): string | undefined {
  const label = command.raw.join(' ')
  if (/`|\$\(/.test(label) || nonRunningFlags.test(label)) return undefined
  const program = label.replace(wrapper, '').replace(runner, '')
  const script = program.replace(packageManager, '')
  if (checkProgram.test(script) || (script !== program && checkScript.test(script))) return label
}

/** 脚本里先定义、再用字面路径调用的写入函数，例如 def edit(path, old, new)。 */
function helperWrites(code: string): string[] {
  const written: string[] = []
  for (const definition of code.matchAll(/^(?:def|(?:async\s+)?function)\s+(\w+)\(\s*(\w+)[^\n]*\n((?:[ \t]+[^\n]*(?:\n|$)|[ \t]*\n)+)/gm)) {
    const [, name, path, body] = definition
    // 函数内部还会拼接目录时，调用处的参数不是完整路径。
    if (!new RegExp(String.raw`\bPath\(\s*${path}\s*\)|\b(?:open|writeFileSync)\(\s*${path}\s*,`).test(body!) ||
      !/\.write_(?:text|bytes)\(|\bopen\([^)\n]*,\s*['"][wax]|writeFileSync\(/.test(body!)) continue
    for (const call of code.matchAll(new RegExp(String.raw`^[ \t]*${name}\(\s*(['"])([^'"\s]*[./][^'"\s]*)\1\s*,`, 'gm'))) written.push(call[2]!)
  }
  return written
}

/** 常见的内联 Python 和 Node 脚本写入。只认字面路径以及由字面路径赋值的变量。 */
function scriptWrites(code: string): string[] {
  // 脚本自己切换目录后，相对路径不再以命令所在目录为准。
  if (/\bchdir\(/.test(code)) return []
  const paths = new Map<string, string>()
  const written = helperWrites(code)
  const statement = new RegExp([
    String.raw`\b(?<joined>\w+)\s*=\s*(?<base>\w+)\s*\/\s*(?<q1>['"])(?<tail>[^'"\n]+)\k<q1>(?=\s*(?:[;\n]|$))`,
    String.raw`\bPath\(\s*(?<q2>['"])(?<direct>[^'"\n]+)\k<q2>\s*\)\.write_(?:text|bytes)\(`,
    String.raw`\b(?<name>\w+)\s*=\s*(?:(?:pathlib\.)?Path\(\s*)?(?<q3>['"])(?<path>[^'"\n]+)\k<q3>\s*\)?(?=\s*(?:[;\n]|$))`,
    String.raw`\b(?<alias>\w+)\s*=\s*(?:pathlib\.)?Path\(\s*(?<source>\w+)\s*\)`,
    String.raw`\b(?<target>\w+)\.write_(?:text|bytes)\(`,
    String.raw`\b(?:open|writeFileSync|appendFileSync)\(\s*(?:(?<q4>['"])(?<file>[^'"\n]+)\k<q4>|(?<variable>\w+))\s*,(?<mode>\s*(?:mode\s*=\s*)?['"][wax])?`,
    // 循环变量和其他赋值的值无法确定，不能沿用之前的路径。
    String.raw`\bfor\s+(?<loop>\w+)\s+in\b`,
    String.raw`\b(?<other>\w+)\s*=(?!=)`,
  ].join('|'), 'g')
  for (const match of code.matchAll(statement)) {
    const group = match.groups!
    const unknown = group.loop ?? group.other
    if (unknown) paths.delete(unknown)
    else if (group.joined) {
      const base = paths.get(group.base!)
      if (base) paths.set(group.joined, `${base}/${group.tail}`)
      else paths.delete(group.joined)
    } else if (group.name) paths.set(group.name, group.path!)
    else if (group.alias) {
      const source = paths.get(group.source!)
      if (source) paths.set(group.alias, source)
      else paths.delete(group.alias)
    } else if (group.mode || !match[0].startsWith('open')) {
      const path = group.direct ?? group.file ?? paths.get((group.target ?? group.variable)!)
      if (path) written.push(path)
    }
  }
  return written
}

/** scripts 记录同一条命令里刚写出的脚本，随后执行时按内联脚本识别。 */
function commandWrites({ args, outputs, heredoc }: ShellCommand, scripts: Map<string, string>): string[] {
  const program = args[0]?.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase() ?? ''
  const rest = args.slice(1)
  const written = [...outputs]
  if (program === 'cat' && heredoc !== undefined) for (const path of outputs) scripts.set(path, heredoc)
  const files = (values: (string | undefined)[]) => written.push(...values.filter((value) => value !== undefined))
  if (program === 'tee') files(rest.filter((value) => !value?.startsWith('-')))
  else if ((program === 'sed' && rest.some((value) => /^(?:-[a-zA-Z]*i|--in-place)/.test(value ?? ''))) ||
    (program === 'perl' && rest.some((value) => /^-[a-z0-9]*i/.test(value ?? '')))) {
    const operands: (string | undefined)[] = []
    let expression = false
    for (let index = 0; index < rest.length; index++) {
      const value = rest[index]
      if (value && /^(?:-[a-zA-Z0-9]*[ef]|--expression|--file)$/.test(value)) {
        expression = true
        index++
      } else if (value && /^(?:-e.|--expression=|--file=)/.test(value)) expression = true
      else if (!value?.startsWith('-')) operands.push(value)
    }
    files(expression ? operands : operands.slice(1))
  } else if (/^(?:python[\d.]*|node|uv|poetry)$/.test(program)) {
    const inline = rest.findIndex((value) => value === '-c' || value === '-e')
    const file = rest.find((value) => value && scripts.has(value))
    const code = heredoc ?? (inline >= 0 ? rest[inline + 1] : file && scripts.get(file))
    if (code) files(scriptWrites(code))
  } else if (/^(?:set-content|add-content|out-file)$/.test(program)) {
    const named = rest.findIndex((value) => /^-(?:literalpath|path|filepath)$/i.test(value ?? ''))
    files([named >= 0 ? rest[named + 1] : rest[0]?.startsWith('-') ? undefined : rest[0]])
  }
  return written
}

/** 决定整条命令退出码的语句。末尾常见 `结果=$?; tail 日志; exit $结果`，退出码仍属于前面的验证。 */
function resultList(lists: ShellList[]): number {
  const last = lists.at(-1)
  const only = last?.pipelines.length === 1 && last.pipelines[0]!.length === 1 ? last.pipelines[0]![0] : undefined
  if (only?.raw[0] !== 'exit') return lists.length - 1
  const value = only.raw[1]?.replace(/^"(.*)"$/, '$1')
  if (value === undefined || value === '$?') return lists.length - 2
  const name = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(value)?.[1]
  const saved = name ? lists.findLastIndex(({ pipelines }) => pipelines.some(([command]) => command?.assigns?.[name] !== undefined)) : -1
  const command = saved >= 0 && lists[saved]!.pipelines.length === 1 ? lists[saved]!.pipelines[0]![0] : undefined
  return command?.assigns?.[name!]?.replaceAll('"', '') === '$?' ? saved - 1 : -1
}

// 回复流式更新时卡片会反复汇总整轮命令，条目没有变化就沿用解析结果。
const parsed = new WeakMap<Command, { cwd: string; activity: CommandActivity }>()

/** 从一条命令识别验证和写入的文件。无法确认的写入不列出，无法归属的验证状态为 null。 */
export function commandActivity(item: Command, projectCwd: string): CommandActivity {
  const known = parsed.get(item)
  if (known?.cwd === projectCwd) return known.activity
  const activity = readActivity(item, projectCwd)
  parsed.set(item, { cwd: projectCwd, activity })
  return activity
}

function readActivity(item: Command, projectCwd: string): CommandActivity {
  const activity: CommandActivity = { checks: [], written: [], removed: [] }
  const startCwd = item.cwd || projectCwd
  const running = item.status === 'inProgress'
  const exitCode = item.status === 'failed' ? item.exitCode || 1
    : item.status === 'completed' && typeof item.exitCode === 'number' ? item.exitCode : undefined
  const { lists, complete } = parseShell(item.command)
  const roots = [projectCwd, startCwd].filter(Boolean).map((root) => `${projectPathKey(root).replace(/\/$/, '')}/`)
  const result = complete ? resultList(lists) : lists.length
  // cd 到变量或命令替换给出的目录后，相对路径和验证都无法归到当前项目。
  let cwd: string | undefined = startCwd
  const scripts = new Map<string, string>()
  let errexit = false
  let pipefail = false
  let chain: { program: string; check?: CheckRun; certain: boolean }[] = []

  lists.forEach((list, index) => {
    const options = list.pipelines.length === 1 && list.pipelines[0]![0]?.raw[0] === 'set' ? list.pipelines[0]![0].raw.slice(1) : []
    if (options.some((option) => /^-[a-z]*e/.test(option))) errexit = true
    if (options.includes('pipefail')) pipefail = true
    if (!errexit) chain = []
    for (const pipeline of list.pipelines) {
      pipeline.forEach((command, position) => {
        const program = command.args[0] ?? command.raw[0] ?? ''
        if (program === 'cd' && pipeline.length === 1) {
          const target = command.args[1]
          cwd = target === undefined || (cwd === undefined && !isAbsolutePath(target)) ? undefined
            : cwd ? joinPath(cwd, target) : target
        }
        const label = checkLabel(command)
        const certain = !list.or && !list.background && (position === pipeline.length - 1 ||
          (pipefail && pipeline.slice(position + 1).every(({ raw }) => outputFilters.has(raw[0] ?? ''))))
        let check: CheckRun | undefined
        if (label && cwd !== undefined) {
          check = { label, cwd, status: running ? 'running' : null }
          activity.checks.push(check)
        }
        const decides = pipefail ? position === 0 || !outputFilters.has(program) : position === pipeline.length - 1
        if (check || decides) chain.push({ program: command.assigns ? 'set' : program, check, certain })

        // 失败的命令只确认失败语句之前的写入；带 || 的写入未必执行。
        if (exitCode === undefined || list.or || (exitCode !== 0 && (errexit || index >= result))) return
        const resolve = (path: string): string | undefined => {
          if (/^(?:nul|\$null)$/i.test(path) || /[\r\n]/.test(path)) return undefined
          const full = isAbsolutePath(path) ? path : cwd ? joinPath(cwd, path) : undefined
          const key = full && projectPathKey(full)
          return key && !temporaryPath.test(path) && roots.some((root) => key.startsWith(root)) ? full : undefined
        }
        for (const path of commandWrites(command, scripts)) {
          const full = resolve(path)
          if (full) activity.written.push(full)
        }
        if (program === 'rm') {
          for (const path of command.args.slice(1)) {
            const full = path && !path.startsWith('-') ? resolve(path) : undefined
            if (!full) continue
            activity.removed.push(full)
            activity.written = activity.written.filter((value) => value !== full)
          }
        }
      })
    }
    if (index !== result || exitCode === undefined || running) return
    if (exitCode === 0) {
      for (const { check, certain } of chain) if (check && certain) check.status = 'passed'
    } else if (chain.every(({ program, check, certain }) => certain && (check || setupCommands.has(program)))) {
      for (const { check } of chain) if (check) check.status = 'failed'
    }
  })
  return activity
}
