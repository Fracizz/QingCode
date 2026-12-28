/**
 * POSIX 目标机的 Node 目录补全。
 *
 * daemon 经 SSH 非交互命令启动，拿不到 .bashrc / nvm 设置的 PATH；而 npm 安装的 Agent（codex、pi，
 * 旧版 claude）和 npm 本身都是 `#!/usr/bin/env node` 脚本，与 node 装在同一个 bin 目录。
 * 因此既要能在这些目录里找到它们，也要保证启动时 PATH 里有配套的 node，否则会以 127 退出。
 * Windows 的 npm 垫片自己会找同目录的 node.exe，不需要处理。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface NodePathFs {
  isExecutable(file: string): boolean
  /** 目录不存在时返回空数组 */
  list(dir: string): string[]
  realpath(file: string): string
  /** 文件开头的一小段，用于识别 shebang；读不到返回空串 */
  head(file: string): string
}

const HEAD_BYTES = 128

export const nodePathFs: NodePathFs = {
  isExecutable(file) {
    try {
      fs.accessSync(file, fs.constants.X_OK)
      return fs.statSync(file).isFile()
    } catch {
      return false
    }
  },
  list(dir) {
    try {
      return fs.readdirSync(dir)
    } catch {
      return []
    }
  },
  realpath(file) {
    try {
      return fs.realpathSync(file)
    } catch {
      return file
    }
  },
  head(file) {
    let fd: number | undefined
    try {
      fd = fs.openSync(file, 'r')
      const buffer = Buffer.alloc(HEAD_BYTES)
      return buffer.toString('latin1', 0, fs.readSync(fd, buffer, 0, HEAD_BYTES, 0))
    } catch {
      return ''
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  },
}

export interface NodeDirsInput {
  home: string
  env: NodeJS.ProcessEnv
  /** 仅用户安装的 Node 可以参与 PATH 补全。 */
  execPath: string
}

/** 新版本在前；无法识别的目录名排最后。 */
function byVersionDesc(a: string, b: string): number {
  const parse = (name: string): number[] => (/^v?(\d+)\.(\d+)\.(\d+)/.exec(name)?.slice(1) ?? [-1, -1, -1]).map(Number)
  const [left, right] = [parse(a), parse(b)]
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return right[i]! - left[i]!
  return 0
}

// 新版按哈希分目录，旧版「通过 SSH 安装」使用 installed。私有 Node 只用绝对路径启动
// QingCode 自身，不能让终端、开发脚本或 npm 垫片通过 PATH 意外选中它。
export function isPrivateRuntime(dir: string): boolean {
  return path.posix.normalize(dir).includes('/.qingcode-next/runtimes/')
}

/**
 * 可能装有 Agent 的目录，按优先级排列。用户级与系统级常规目录在前，与各 Agent 原有的候选顺序一致，
 * 避免版本管理器里遗留的旧 CLI 抢在官方安装器之前；随后是 daemon 自己的 Node，再到其他版本。
 */
export function nodeInstallDirs({ home, env, execPath }: NodeDirsInput, files: NodePathFs = nodePathFs): string[] {
  const p = path.posix
  const withNode = (dir: string): string[] => !isPrivateRuntime(dir) && files.isExecutable(p.join(dir, 'node')) ? [dir] : []
  const nvm = p.join(env.NVM_DIR || p.join(home, '.nvm'), 'versions', 'node')
  const fnm = p.join(env.FNM_DIR || p.join(env.XDG_DATA_HOME || p.join(home, '.local', 'share'), 'fnm'), 'node-versions')
  return [
    p.join(home, '.local', 'bin'),
    '/usr/local/bin',
    p.join(home, '.npm-global', 'bin'),
    ...withNode(p.dirname(execPath)),
    ...withNode(p.join(env.VOLTA_HOME || p.join(home, '.volta'), 'bin')),
    ...files.list(nvm).sort(byVersionDesc).flatMap((name) => withNode(p.join(nvm, name, 'bin'))),
    ...files.list(fnm).sort(byVersionDesc).flatMap((name) => withNode(p.join(fnm, name, 'installation', 'bin'))),
    ...withNode('/opt/homebrew/bin'),
  ]
}

/** 由本模块补进 PATH 的目录；用户原有 PATH 里的目录不在其中。 */
const addedDirs = new Set<string>()

/**
 * daemon 启动和私有运行时启动新任务时调用：把上述目录追加到 PATH 末尾，不改变用户已有目录的优先级。
 * Agent 解析、版本检测、npm 安装与升级都读这一份 PATH。
 */
export function extendDaemonPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  input: Omit<NodeDirsInput, 'env'> = { home: os.homedir(), execPath: process.execPath },
  files: NodePathFs = nodePathFs,
): void {
  if (platform === 'win32') return
  const current = (env.PATH ?? '').split(':').filter(Boolean)
  const seen = new Set(current)
  for (const dir of nodeInstallDirs({ ...input, env }, files)) {
    if (seen.has(dir)) continue
    seen.add(dir)
    current.push(dir)
    addedDirs.add(dir)
  }
  env.PATH = current.join(':')
}

/** npm 全局包真实路径 `<前缀>/lib/node_modules/…` 对应的 `<前缀>/bin`；不是 npm 全局包时返回 undefined。 */
export function npmGlobalBin(realPath: string): string | undefined {
  const index = realPath.indexOf('/lib/node_modules/')
  return index > 0 ? `${realPath.slice(0, index)}/bin` : undefined
}

/**
 * Node 脚本应搭配的 node 所在目录：脚本同目录，或它所属 npm 前缀的 bin。
 * 原生程序不需要；目录本来就在用户 PATH 里时沿用用户的顺序，返回 undefined。
 */
export function companionNodeDir(
  file: string,
  pathValue: string = process.env.PATH ?? '',
  platform: NodeJS.Platform = process.platform,
  files: NodePathFs = nodePathFs,
): string | undefined {
  // 裸名字由 spawn 按 PATH 查找，无从判断位置。
  if (platform === 'win32' || !file.includes('/')) return undefined
  if (!/^#!.*\bnode\b/.test(files.head(file))) return undefined
  const p = path.posix
  const absolute = p.resolve(file)
  const owner = npmGlobalBin(files.realpath(absolute))
  const dir = [p.dirname(absolute), ...(owner ? [owner] : [])].find((item) => !isPrivateRuntime(item) && files.isExecutable(p.join(item, 'node')))
  if (!dir) return undefined
  return pathValue.split(':').includes(dir) && !addedDirs.has(dir) ? undefined : dir
}

/** 启动 Agent 或 npm 用的环境：需要时把配套 node 的目录放到 PATH 最前，否则原样返回。 */
export function withCompanionNode<T extends string | undefined>(
  env: Record<string, T>,
  file: string,
  platform: NodeJS.Platform = process.platform,
  files: NodePathFs = nodePathFs,
): Record<string, T | string> {
  const current = env.PATH ?? ''
  const dir = companionNodeDir(file, current, platform, files)
  return dir ? { ...env, PATH: [dir, ...current.split(':').filter((item) => item && item !== dir)].join(':') } : env
}
