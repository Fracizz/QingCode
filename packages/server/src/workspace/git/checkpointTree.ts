import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { WorkspaceError } from '../registry'
import { runGit } from './run'
import { excludedSnapshotPath, writeSnapshotTree } from './snapshot'

const LIMIT = 20_000
const MAX_SIZE = 8 * 1024 * 1024
const MAX_OUTPUT = 32 * 1024 * 1024
const invalid = () => new WorkspaceError('conflict', '文件快照不完整或已失效')
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
export type Snapshot = { tree: string; skipped: string[] }
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')

async function stat(file: string) {
  return fs.lstat(file).catch((error: unknown) => {
    if (!missing(error)) throw error
    return null
  })
}

function entries(data: Awaited<ReturnType<typeof runGit>>) {
  if (data.truncated || !Buffer.from(data.stdout).equals(data.stdoutRaw)) throw invalid()
  return data.stdout.split('\0').filter(Boolean)
}

function parents(name: string) {
  const dirs: string[] = []
  for (let index = name.indexOf('/'); index >= 0; index = name.indexOf('/', index + 1)) dirs.push(name.slice(0, index))
  return dirs
}

// Git 可将目录替换为链接。逐层检查，绝不透过父路径上的链接访问工作区之外的文件。
async function blockedDirectories(root: string, names: Iterable<string>) {
  const seen = new Set<string>()
  const blocked = new Set<string>()
  for (const name of names) {
    for (const dir of parents(name)) {
      if (blocked.has(dir)) break
      if (seen.has(dir)) continue
      seen.add(dir)
      const folder = path.join(root, dir)
      const info = await stat(folder)
      if (info && (!info.isDirectory() || await stat(path.join(folder, '.git')))) {
        blocked.add(dir)
        break
      }
    }
  }
  return blocked
}

export class CheckpointTree {
  readonly env: NodeJS.ProcessEnv
  constructor(readonly root: string, readonly dir: string) {
    this.env = {
      GIT_DIR: dir, GIT_WORK_TREE: root, GIT_INDEX_FILE: path.join(dir, 'index'),
      GIT_COMMON_DIR: dir, GIT_OBJECT_DIRECTORY: path.join(dir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: '',
      GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ATTR_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: path.join(dir, 'no-hooks'),
      GIT_CONFIG_KEY_2: 'gc.auto', GIT_CONFIG_VALUE_2: '0',
    }
  }

  private git(args: string[], input?: string, timeoutMs = 20_000) {
    return runGit(this.root, args, { env: this.env, maxStdout: MAX_OUTPUT, input, timeoutMs })
  }

  private async prepare(timeoutMs: number) {
    const { root, dir } = this
    // 外部 Git 工具可能通过环境变量改写仓库、索引或对象位置。无法确认边界时跳过。
    if (['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_WORK_TREE'].some((name) => process.env[name])) throw invalid()
    const git = await runGit(root, ['rev-parse', '--show-object-format', '--path-format=absolute', '--git-path', 'objects',
      '--git-path', 'info/exclude'], { readOnly: true, timeoutMs })
    const [format, objects, exclude, extra] = git.stdout.split(/\r?\n/)
    if ((format !== 'sha1' && format !== 'sha256') || !objects || !exclude || extra !== '' || !path.isAbsolute(objects)) throw invalid()
    if (!await stat(path.join(dir, 'HEAD'))) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 })
      await runGit(root, ['init', '--bare', '--template=', `--object-format=${format}`, '--', dir], { timeoutMs })
      await fs.mkdir(path.join(dir, 'info'), { recursive: true })
      // 存储原始字节，关闭 .gitattributes 指定的转换，包括外部过滤命令。
      await fs.writeFile(path.join(dir, 'info/attributes'), '* -text -crlf -ident -filter -working-tree-encoding\n')
    }
    await fs.writeFile(path.join(dir, 'objects/info/alternates'), objects + '\n')
    const ignore = path.join(dir, 'info/exclude')
    const rules = await stat(exclude)
    if (rules && !rules.isFile()) throw invalid()
    await fs.copyFile(exclude, ignore).catch(async (error: unknown) => {
      if (!missing(error)) throw error
      await fs.rm(ignore, { force: true })
    })
  }

  async capture(timeoutMs: number): Promise<Snapshot> {
    const { root, dir } = this
    const deadline = Date.now() + timeoutMs
    const checkTime = () => { if (Date.now() >= deadline) throw invalid() }
    const stateDir = path.dirname(path.dirname(dir))
    if (stateDir === root) throw invalid()
    await this.prepare(timeoutMs)
    const list = async (...args: string[]) => entries(await runGit(root, ['ls-files', '-z', ...args],
      { readOnly: true, timeoutMs, maxStdout: MAX_OUTPUT }))
    const untracked = await list('--others', '--exclude-standard')
    if (untracked.length > LIMIT) throw new WorkspaceError('too_large', '未跟踪文件超过 2 万个')
    const tracked = await list('--stage')
    const ignored = await list('--others', '--ignored', '--exclude-standard', '--directory')
    const skipped = new Set<string>()
    const allowed = new Set<string>()
    const initial: string[] = []
    for (const line of tracked) {
      const tab = line.indexOf('\t')
      const name = line.slice(tab + 1)
      if (tab < 0 || !line.slice(0, tab).endsWith(' 0')) throw invalid()
      if (excludedSnapshotPath(name) || line.startsWith('160000 ')) skipped.add(name)
      else {
        initial.push(line)
        allowed.add(name)
      }
    }
    for (const name of untracked) {
      checkTime()
      if (excludedSnapshotPath(name)) {
        skipped.add(name.replace(/\/$/, ''))
        continue
      }
      const info = await stat(path.join(root, name))
      if (info?.isSymbolicLink() || (info?.isFile() && info.size <= MAX_SIZE)) allowed.add(name)
      else skipped.add(name)
    }
    for (const folder of await blockedDirectories(root, allowed)) skipped.add(folder)
    // 项目包含 daemon 状态目录时，运行数据和影子仓库本身均不得进入快照。
    if (stateDir.startsWith(root + path.sep)) skipped.add(path.relative(root, stateDir).split(path.sep).join('/'))
    checkTime()
    // 只继承原索引中受支持的条目，保留已跟踪但后来被忽略的文件。清掉 stat 缓存，保证 CRLF 原样重读。
    await fs.rm(path.join(dir, 'index'), { force: true })
    await fs.rm(path.join(dir, 'index.lock'), { force: true })
    const seed = initial.filter((line) => !parents(line.slice(line.indexOf('\t') + 1)).some((part) => skipped.has(part)))
    if (seed.length) await this.git(['update-index', '-z', '--index-info'], seed.join('\0') + '\0', timeoutMs)
    checkTime()
    const tree = await writeSnapshotTree(root, this.env, [...skipped].filter((name) => !excludedSnapshotPath(name)), timeoutMs)
    // 新出现的文件不能绕过大小和凭据检查，也不能作为删除依据。
    for (const name of entries(await this.git(['ls-files', '-z'], undefined, timeoutMs))) {
      if (!allowed.has(name) || skipped.has(name) || parents(name).some((part) => skipped.has(part))) throw invalid()
    }
    // 当 .gitignore 在两次快照间变化时，不能把原本被忽略的文件当成新文件删除。
    const trackedDirs = new Set([...allowed].flatMap(parents))
    for (const name of ignored) {
      const exclude = name.replace(/\/$/, '')
      if (!trackedDirs.has(exclude)) skipped.add(exclude)
    }
    if (Buffer.byteLength(JSON.stringify([...skipped])) > 128 * 1024) throw invalid()
    return { tree, skipped: [...skipped] }
  }

  private async files(tree: string) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree)) throw invalid()
    const names = new Set<string>()
    for (const line of entries(await this.git(['ls-tree', '-r', '-l', '-z', tree]))) {
      const tab = line.indexOf('\t')
      const name = line.slice(tab + 1)
      // 缺失 blob 的大小显示为 BAD，原仓库 gc 后须在写文件前拒绝。
      if (!/^(?:100644|100755|120000) blob [a-f0-9]+ +\d+$/.test(line.slice(0, tab)) ||
          excludedSnapshotPath(name) || path.isAbsolute(name) || name.split('/').some((part) => !part || /^\.\.?$|^\.git$/i.test(part))) throw invalid()
      names.add(name)
    }
    return names
  }

  async preview(now: Snapshot, to: Snapshot) {
    const target = await this.files(to.tree)
    const current = await this.files(now.tree)
    const diff = entries(await this.git(['diff', '--no-ext-diff', '--no-textconv', '--numstat', '--no-renames', '-z', now.tree, to.tree]))
    let insertions = 0
    let deletions = 0
    const filesChanged = new Set<string>()
    const blocked = new Set([...now.skipped, ...to.skipped])
    for (const row of diff) {
      const [added, removed, ...parts] = row.split('\t')
      const name = parts.join('\t')
      if ((!current.has(name) && !target.has(name)) || blocked.has(name) || parents(name).some((part) => blocked.has(part))) throw invalid()
      filesChanged.add(name)
      insertions += Number(added) || 0
      deletions += Number(removed) || 0
    }
    if ((await blockedDirectories(this.root, filesChanged)).size) throw invalid()
    for (const name of filesChanged) {
      // 当前树没有的路径可能已有被忽略的大文件或私有数据。绝不覆盖。
      if (!current.has(name) && await stat(path.join(this.root, name))) throw invalid()
    }
    return { filesChanged: [...filesChanged], insertions, deletions }
  }

  async restore(from: Snapshot, to: Snapshot) {
    // 双树合并只改差异路径。索引与本地文件不再匹配时拒绝覆盖，不使用 reset --hard。
    await this.git(['read-tree', '-m', '-u', from.tree, to.tree])
  }

  async prune(trees: string[]) {
    const ids = [...new Set(trees)].filter((id) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id))
    if (ids.length) await this.git(['prune', '--expire=now', ...ids])
  }
}
