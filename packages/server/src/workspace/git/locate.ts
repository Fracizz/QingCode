import fs from 'node:fs/promises'
import path from 'node:path'
import { requireAbsolutePath } from '../fs/logic'
import { nativeAgentCwd } from '../paths'
import { gitRoot, runGit } from './run'

type Located = { path: string; root: string }

/** 文件所在目录也可能不存在，向上找到最近的现有目录。 */
async function existingDirectory(file: string): Promise<string> {
  let directory = path.dirname(file)
  while (path.dirname(directory) !== directory && !(await fs.stat(directory).catch(() => null))?.isDirectory()) {
    directory = path.dirname(directory)
  }
  return directory
}

async function locate(file: string): Promise<Located | null> {
  const directory = await existingDirectory(file)
  const current = await fs.realpath(await gitRoot(directory))
  const actual = path.join(await fs.realpath(directory), path.relative(directory, file))
  const relative = path.relative(current, actual)
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return null

  const { stdout } = await runGit(current, ['worktree', 'list', '--porcelain'], { readOnly: true })
  let latest: (Located & { mtimeMs: number }) | null = null
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue
    const root = path.resolve(line.slice('worktree '.length))
    const candidate = path.join(root, relative)
    const stat = await fs.stat(candidate).catch(() => null)
    // 多个工作区都有该文件时，最近修改的最可能是对话里提到的那份。
    if (stat?.isFile() && (!latest || stat.mtimeMs > latest.mtimeMs)) latest = { path: candidate, root, mtimeMs: stat.mtimeMs }
  }
  return latest && { path: latest.path, root: latest.root }
}

/** Agent 常在同仓库的另一个 worktree 里改文件，回复却只写相对路径。 */
export async function gitWorktreeLocate(params: Record<string, unknown>): Promise<Located | { path: null }> {
  const file = path.resolve(nativeAgentCwd(requireAbsolutePath(params.path)))
  // 不在仓库中或没有安装 git 时按找不到处理，由调用方保留原来的读取错误。
  return await locate(file).catch(() => null) ?? { path: null }
}
