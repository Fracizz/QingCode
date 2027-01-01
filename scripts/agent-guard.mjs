import { readFileSync } from 'node:fs'
import { normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const lockfile = resolve(root, 'pnpm-lock.yaml')
const protocol = resolve(root, 'vendor/codex-protocol')
const lockfileMessage = 'Update the workspace lockfile with pnpm. See docs/development.md.'
const protocolMessage = 'Regenerate the Codex protocol with the pinned upstream CLI. See docs/development.md.'
const pushMessage = 'Push a fast-forward update, or use a new branch or tag.'
const verifyMessage = 'Run the configured Git hooks and resolve any reported failures.'
const processMessage = 'Stop only your own foreground task or a single process whose PID and ownership you verified.'

const shellTools = new Set(['bash', 'powershell', 'run_shell_command'])
const writeTools = new Set(['edit', 'write', 'multiedit', 'write_file', 'replace'])
const shellExecutables = new Set(['bash', 'sh', 'zsh', 'powershell', 'pwsh', 'cmd'])
const shellDelimiters = new Set([';', '\n', '\r\n', '&&', '||', '|', '&', '(', ')'])
// Recognize direct commands and literal arguments. This is not a shell interpreter.
const shellTokens = /[ \t]+|#[^\r\n]*|\r?\n|&&|\|\||\d*>>?(?:&\d+)?|[;&|()]|(?:'[^']*'|"(?:\\.|[^"\\])*"|\\[ \t'";&|()<>]|[^\s'";&|()<>])+/g
const quotePieces = /'([^']*)'|"([^"]*)"|\\([ \t'";&|()<>])/g
const unquote = (token) => token.replace(quotePieces, (_, single, double, escaped) => single ?? double ?? escaped)
const gitValueOptions = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'])
const commitValueOptions = new Set([
  '-m', '-F', '-C', '-c', '-t', '--message', '--file', '--reuse-message', '--reedit-message',
  '--template', '--author', '--date', '--fixup', '--squash', '--trailer', '--cleanup',
])
const pushValueOptions = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec'])
const mutatePaths = new Set([
  'rm', 'mv', 'rmdir', 'touch', 'truncate', 'tee', 'chmod', 'unlink', 'del', 'erase', 'ren', 'rename',
  'remove-item', 'move-item', 'rename-item', 'set-content', 'add-content', 'clear-content', 'out-file',
])

function fileViolation(file, cwd, includesDescendants = false) {
  if (!file || typeof file !== 'string') return
  const absolute = normalize(resolve(cwd, file.replaceAll('\\', '/')))
  const path = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const lock = process.platform === 'win32' ? lockfile.toLowerCase() : lockfile
  const vendor = process.platform === 'win32' ? protocol.toLowerCase() : protocol
  if (path === lock || (includesDescendants && lock.startsWith(path + sep))) return lockfileMessage
  if (path === vendor || path.startsWith(vendor + sep) ||
      (includesDescendants && vendor.startsWith(path + sep))) return protocolMessage
}

function gitViolation(args) {
  let subcommand = 0
  while (args[subcommand]?.startsWith('-')) {
    subcommand += gitValueOptions.has(args[subcommand]) ? 2 : 1
  }
  const name = args[subcommand]
  if (name !== 'commit' && name !== 'push') return
  const valueOptions = name === 'commit' ? commitValueOptions : pushValueOptions
  const options = []
  const positionals = []
  for (let index = subcommand + 1; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--') {
      positionals.push(...args.slice(index + 1))
      break
    }
    if (valueOptions.has(arg)) index++
    else if (arg.startsWith('-')) options.push(arg)
    else positionals.push(arg)
  }
  if (options.includes('--no-verify') || (name === 'commit' &&
    options.some((arg) => /^-[aqvseunpS]*n[aqvseunpS]*(?:[mFCct].*)?$/.test(arg)))) return verifyMessage
  if (name === 'push' && (
    options.some((arg) => /^(?:-f|--force|--force-with-lease|--mirror)(?:=|$)/.test(arg)) ||
    options.some((arg) => /^-[46dnuqv]*f[46dnuqv]*$/.test(arg)) ||
    positionals.some((arg) => arg.startsWith('+'))
  )) return pushMessage
}

const pid = (value) => /^[1-9]\d*$/.test(value ?? '')

function processViolation(name, args) {
  if (name === 'killall' || name === 'pkill') return processMessage
  if (name === 'kill') {
    if (args[0] === '-l' || args[0] === '-L') return
    let targets = args
    if (args[0] === '-s' || args[0] === '-n') targets = args.slice(2)
    else if (/^-(?:\d+|[A-Z]+)$/i.test(args[0]) && args.length > 1) targets = args.slice(1)
    if (targets[0] === '--') targets = targets.slice(1)
    if (targets.length !== 1 || !pid(targets[0])) return processMessage
  }
  if (name === 'taskkill' || name === 'stop-process' || name === 'spps') {
    if (args.length === 1 && args[0] === '/?') return
    const query = name === 'taskkill' ? '/pid' : '-id'
    const force = name === 'taskkill' ? '/f' : '-force'
    const target = args.filter((arg) => arg.toLowerCase() !== force)
    if (target.length !== 2 || target[0].toLowerCase() !== query || !pid(target[1])) return processMessage
  }
}

function commandViolation(args, cwd, depth) {
  const redirects = args.flatMap((arg, index) => /^\d*>>?$/.test(arg) ? [args[index + 1]] : [])
  for (const destination of redirects) {
    const violation = destination && fileViolation(unquote(destination), cwd)
    if (violation) return violation
  }
  args = args.filter((arg, index) => !/^\d*>>?(?:&\d+)?$/.test(arg) && !/^\d*>>?$/.test(args[index - 1] ?? ''))
    .map(unquote)
  while (args.length && (/^\w+=/.test(args[0]) || ['command', 'exec', 'env', 'sudo'].includes(args[0]))) {
    args = args.slice(1)
  }
  const [executable, ...params] = args
  if (!executable) return
  const name = executable.split(/[\\/]/).at(-1).toLowerCase().replace(/\.exe$/, '')
  if (name === 'git') return gitViolation(params)
  if (shellExecutables.has(name) && depth < 3) {
    const commandFlag = params.findIndex((arg) => /^(?:-[a-z]*c|-command|\/c)$/i.test(arg))
    if (commandFlag !== -1) return shellViolation(params[commandFlag + 1] ?? '', cwd, depth + 1)
  }
  const processIssue = processViolation(name, params)
  if (processIssue) return processIssue

  const inPlace = ['sed', 'perl', 'ruby'].includes(name) && params.some((arg) => /^-[^-]*i(?:[a-z]*|$)|^--in-place(?:=|$)/i.test(arg))
  const copy = ['cp', 'copy', 'copy-item'].includes(name)
  if (!copy && !inPlace && !mutatePaths.has(name)) return
  const files = copy ? params.slice(-1) : params
  const includesDescendants = ['rm', 'rmdir', 'mv', 'remove-item', 'move-item'].includes(name)
  for (const file of files) {
    if (file.startsWith('-')) continue
    const violation = fileViolation(file, cwd, includesDescendants)
    if (violation) return violation
  }
}

function shellViolation(command, cwd, depth = 0) {
  const directories = []
  let args = []
  for (const [raw] of command.matchAll(shellTokens)) {
    if (raw.startsWith('#') || /^[ \t]+$/.test(raw)) continue
    if (shellDelimiters.has(raw)) {
      const violation = commandViolation(args, cwd, depth)
      if (violation) return violation
      if (raw === '(') directories.push(cwd)
      if (raw === ')' && directories.length) cwd = directories.pop()
      if (args.length === 2 && args[0] === 'cd' && [';', '&&', '\n', '\r\n'].includes(raw)) {
        cwd = resolve(cwd, unquote(args[1]))
      }
      args = []
    } else {
      args.push(raw)
    }
  }
  return commandViolation(args, cwd, depth)
}

function inspect({ tool_name, tool_input, cwd = root }) {
  if (typeof tool_name !== 'string' || !tool_input || typeof cwd !== 'string') return
  const name = tool_name.toLowerCase()
  if (shellTools.has(name) && typeof tool_input.command === 'string') {
    const workdir = tool_input.workdir ?? tool_input.dir_path
    return shellViolation(tool_input.command, typeof workdir === 'string' ? resolve(cwd, workdir) : cwd)
  }
  if (writeTools.has(name)) return fileViolation(tool_input.file_path, cwd)
  if (name === 'apply_patch') {
    const patch = tool_input.command ?? tool_input.patch
    if (typeof patch !== 'string') return
    for (const [, file] of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) {
      const violation = fileViolation(file.trim(), cwd)
      if (violation) return violation
    }
  }
}

const input = JSON.parse(readFileSync(0, 'utf8'))
const reason = inspect(input)
if (reason && input.hook_event_name === 'BeforeTool') {
  console.log(JSON.stringify({ decision: 'deny', reason }))
} else if (reason) {
  console.log(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }))
} else {
  console.log('{}')
}
