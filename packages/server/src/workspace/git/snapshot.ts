import path from 'node:path'
import { isProjectCredentialFile } from '@qn/protocol'
import { runGit } from './run'

export const excludedSnapshotPath = (name: string) =>
  name.endsWith('/') || isProjectCredentialFile(path.posix.basename(name))

/** 两种快照都只写指定的独立索引。迁移沿用原仓库的 Git 配置，代码回滚另有对象目录。 */
export async function writeSnapshotTree(root: string, env: NodeJS.ProcessEnv, skipped: readonly string[], timeoutMs: number) {
  const excludes = skipped.map((name) => `:(top,exclude,literal)${name.replace(/\/$/, '')}`)
  // 新文件可能在枚举之后才出现，凭据文件还要在 git add 处无条件排除。
  if (env.GIT_DIR) excludes.push(':(top,exclude,glob,icase)**/auth.json', ':(top,exclude,glob,icase)**/.credentials.json')
  const options = { env, timeoutMs }
  // 排除项可能多于 Windows 命令行所能容纳的数量。用 NUL 分隔，文件名可以有换行。
  if (!env.GIT_DIR) {
    await runGit(root, ['add', '-A', '--', '.', ...excludes], options)
  } else {
    await runGit(root, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      ...options, input: ['.', ...excludes, ''].join('\0'),
    })
  }
  return (await runGit(root, ['write-tree'], options)).stdout.trim()
}
