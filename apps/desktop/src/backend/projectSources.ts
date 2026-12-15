import { existsSync, statSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Project, ProjectSource, ProjectSourceCandidate, ProjectSourceScan } from '../shared/backendApi'
import { basenameOf, comparablePath, isPathWithin, normalizeProjectPath } from './projectStore'

// 列出本机 Codex 与 Cursor 用过的项目目录，供首次使用时批量添加。
// 只取目录、项目名称和时间：不读 auth.json、config.toml 和 Cursor 的 state.vscdb（其中含登录令牌）。

type Found = { path: string; source: ProjectSource; name?: string; usedAt: number }
type SourceResult = { found: Found[]; remote: number }

export type ProjectSourcePaths = { codexHome: string; cursorUser: string; home: string }

/** Agent 与 QingCode 自己管理的目录（独立工作区、预热目录等），不是用户的项目。 */
const MANAGED_DIRECTORY = /[\\/]\.(?:codex|cursor|claude|qingcode[^\\/]*)(?:[\\/]|$)/i

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

export function defaultProjectSourcePaths(configuredCodexHome?: string): ProjectSourcePaths {
  const home = homedir()
  const config = process.platform === 'win32' ? process.env['APPDATA'] || join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
      : process.env['XDG_CONFIG_HOME'] || join(home, '.config')
  return {
    home,
    codexHome: configuredCodexHome || process.env['CODEX_HOME'] || join(home, '.codex'),
    cursorUser: join(config, 'Cursor', 'User'),
  }
}

/** 统一 `\\?\` 前缀与盘符大小写，两个来源记录的同一目录才能合并。 */
function localPath(path: string): string {
  const plain = path.replace(/^\\\\\?\\(?=[a-z]:)/i, '')
  return normalizeProjectPath(plain).replace(/^[a-z](?=:)/, (drive) => drive.toUpperCase())
}

/** 网络路径断开时检查目录会长时间阻塞，与远程目录一样不列出。 */
const isNetworkPath = (path: string) => /^[\\/]{2}/.test(path)

async function readCodexRoots(codexHome: string): Promise<Found[]> {
  try {
    const state: unknown = JSON.parse(await readFile(join(codexHome, '.codex-global-state.json'), 'utf8'))
    const roots = isRecord(state) ? state['electron-saved-workspace-roots'] : undefined
    return Array.isArray(roots)
      ? roots.filter((path): path is string => typeof path === 'string').map((path) => ({ path, source: 'codex', usedAt: 0 }))
      : []
  } catch {
    return []
  }
}

async function readCodexState(codexHome: string): Promise<Found[]> {
  // 文件名带 schema 版本号，取最新的一份。
  const version = (await readdir(codexHome).catch(() => []))
    .map((name) => Number(/^state_(\d+)\.sqlite$/.exec(name)?.[1] ?? Number.NaN))
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0]
  const sqlite = version === undefined ? null : await import('node:sqlite').catch(() => null)
  if (!sqlite) return []
  const file = join(codexHome, `state_${version}.sqlite`)
  const url = pathToFileURL(file)
  // 没有未合并的 WAL 时按不可变文件打开，避免在 Codex 目录里留下 -wal、-shm。
  if (!existsSync(`${file}-wal`) || statSync(`${file}-wal`).size === 0) url.searchParams.set('immutable', '1')
  const found: Found[] = []
  const db = new sqlite.DatabaseSync(url, { readOnly: true })
  const collect = (sql: string) => {
    try {
      for (const row of db.prepare(sql).all()) {
        if (typeof row.path !== 'string') continue
        found.push({
          path: row.path, source: 'codex', usedAt: Number(row.usedAt) || 0,
          ...(typeof row.name === 'string' && row.name.trim() ? { name: row.name.trim() } : {}),
        })
      }
    } catch {
      // 旧版 Codex 没有项目表，缺表时只用另一处记录。
    }
  }
  try {
    // 项目含多个目录时名称不对应其中任何一个，改用目录名。
    collect(`SELECT r.path AS path, p.updated_at_ms AS usedAt,
      CASE WHEN (SELECT COUNT(*) FROM project_roots o WHERE o.project_id = r.project_id) = 1 THEN p.name END AS name
      FROM project_roots r JOIN projects p ON p.id = r.project_id`)
    collect('SELECT cwd AS path, MAX(updated_at) * 1000 AS usedAt FROM threads GROUP BY cwd')
  } finally {
    db.close()
  }
  return found
}

async function scanCodex(codexHome: string): Promise<SourceResult> {
  const [roots, state] = await Promise.all([readCodexRoots(codexHome), readCodexState(codexHome).catch(() => [])])
  return { found: [...state, ...roots], remote: 0 }
}

/** .code-workspace 允许注释和尾逗号。 */
function parseJsonc(text: string): unknown {
  const bare = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, '$1')
  return JSON.parse(bare.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[\]}])/g, '$1'))
}

async function cursorFolders(workspace: unknown): Promise<string[]> {
  if (!isRecord(workspace)) return []
  if (typeof workspace.folder === 'string') return [workspace.folder]
  const uri = workspace.workspace ?? workspace.configuration
  if (typeof uri !== 'string') return []
  if (!uri.startsWith('file:')) return [uri]
  const file = fileURLToPath(uri)
  if (isNetworkPath(file)) return [uri]
  const content = parseJsonc(await readFile(file, 'utf8'))
  if (!isRecord(content) || !Array.isArray(content.folders)) return []
  return content.folders.flatMap((folder: unknown) => {
    if (!isRecord(folder)) return []
    if (typeof folder.uri === 'string') return [folder.uri]
    return typeof folder.path === 'string' ? [pathToFileURL(resolve(dirname(file), folder.path)).href] : []
  })
}

async function scanCursor(cursorUser: string): Promise<SourceResult> {
  const storage = join(cursorUser, 'workspaceStorage')
  const entries = await readdir(storage).catch(() => [])
  const found: Found[] = []
  const remote = new Set<string>()
  await Promise.all(entries.map(async (id) => {
    const file = join(storage, id, 'workspace.json')
    try {
      const folders = await cursorFolders(JSON.parse(await readFile(file, 'utf8')))
      // workspace.json 只在首次打开时写入；同目录的状态库随使用更新，只看修改时间，不打开。
      const { mtimeMs } = await stat(join(storage, id, 'state.vscdb')).catch(() => stat(file))
      for (const uri of folders) {
        const path = uri.startsWith('file:') ? fileURLToPath(uri) : ''
        if (!path || isNetworkPath(path)) remote.add(uri)
        else found.push({ path, source: 'cursor', usedAt: mtimeMs })
      }
    } catch {
      // 空窗口没有 workspace.json，工作区文件也可能已被删除。
    }
  }))
  return { found, remote: remote.size }
}

export async function scanProjectSources(paths: ProjectSourcePaths, saved: readonly Project[]): Promise<ProjectSourceScan> {
  const results = await Promise.all([scanCodex(paths.codexHome), scanCursor(paths.cursorUser)])
  const savedPaths = new Set(saved.map((project) => comparablePath(project.path)))
  const home = comparablePath(paths.home)
  const merged = new Map<string, Omit<ProjectSourceCandidate, 'added' | 'isRepo' | 'name'> & { name?: string }>()
  for (const { path: raw, source, name, usedAt } of results.flatMap((result) => result.found)) {
    const path = localPath(raw)
    const key = comparablePath(path)
    // 主目录和磁盘根目录范围过大，一般只是在那里临时启动过 Agent。
    if (!isAbsolute(path) || isNetworkPath(path) || key === home || parse(path).root === path) continue
    if (MANAGED_DIRECTORY.test(path) || isPathWithin(paths.codexHome, path)) continue
    const current = merged.get(key)
    if (!current) {
      merged.set(key, { path, sources: [source], lastUsedAt: Math.round(usedAt), ...(name ? { name } : {}) })
      continue
    }
    if (!current.sources.includes(source)) current.sources.push(source)
    current.lastUsedAt = Math.max(current.lastUsedAt, Math.round(usedAt))
    if (name) current.name ??= name
  }
  const checked = await Promise.all([...merged].map(async ([key, item]): Promise<ProjectSourceCandidate | null> => {
    if (!await isDirectory(item.path)) return null
    const isRepo = await stat(join(item.path, '.git')).then(() => true, () => false)
    return { ...item, name: item.name ?? basenameOf(item.path), isRepo, added: savedPaths.has(key) }
  }))
  const projects = checked.filter((item) => item !== null)
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.path.localeCompare(b.path))
  return {
    projects,
    missing: checked.length - projects.length,
    remote: results.reduce((total, result) => total + result.remote, 0),
  }
}

export function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isDirectory(), () => false)
}
