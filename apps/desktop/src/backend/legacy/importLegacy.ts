import type {
  LegacyDetectResult,
  LegacyImportResult,
  LegacySkipped,
} from '../../shared/backendApi'
import { backendConfig } from '../config'
import { withKnownHostsMutation } from '../hostKeys'
import {
  createProjectId,
  projectKey,
  readProjects,
  upsertProject,
  writeProjects,
} from '../projectStore'
import {
  defaultSecretCipher,
  parseStoredSecret,
  readSecretStore,
  updateSecret,
  type SecretCipher,
} from '../secretStore'
import { readTargets, upsertTarget, withTargetMutation } from '../targetStore'
import { decryptLegacySecrets } from './dpapi'
import { readKnownHostsFile } from './knownHosts'
import {
  countLegacy,
  planLegacyImport,
  type ExistingLegacyState,
  type LegacySnapshot,
} from './mapLegacy'
import {
  defaultLegacyDbPath, discardLegacyWindowsProfile, isDefaultWindowsLegacyDb, legacyDbExists, readLegacySnapshot,
} from './readLegacyDb'

export type LegacyDeps = {
  userData: string
  platform: NodeJS.Platform
  cipher: SecretCipher
  readDb: (path: string) => Promise<LegacySnapshot>
  dbExists: (path: string) => Promise<boolean>
  decrypt: (entries: Record<string, string>) => Promise<Record<string, string | null>>
}

export type LegacyImportParams = {
  path?: string
  includeSecrets?: boolean
}

const emptyCounts = (): LegacyDetectResult['counts'] => ({
  connections: 0,
  localProjects: 0,
  sshProjects: 0,
  secrets: 0,
})

function defaultDeps(): LegacyDeps {
  return {
    userData: backendConfig.userData,
    platform: process.platform,
    cipher: defaultSecretCipher(),
    readDb: readLegacySnapshot,
    dbExists: legacyDbExists,
    decrypt: decryptLegacySecrets,
  }
}

function resolvePath(path?: string): string {
  return typeof path === 'string' && path.trim() !== '' ? path.trim() : defaultLegacyDbPath()
}

export async function detectLegacy(
  path?: string,
  deps: Partial<Pick<LegacyDeps, 'readDb' | 'dbExists'>> = {}
): Promise<LegacyDetectResult> {
  const dbPath = resolvePath(path)
  const readDb = deps.readDb ?? readLegacySnapshot
  const dbExists = deps.dbExists ?? legacyDbExists
  const notFound: LegacyDetectResult = { found: false, path: dbPath, counts: emptyCounts() }
  if (!(await dbExists(dbPath))) return notFound
  try {
    const snapshot = await readDb(dbPath)
    return { found: true, path: dbPath, counts: countLegacy(snapshot) }
  } catch {
    // 只读预览不应因为旧库损坏而让 UI 报错。
    return notFound
  }
}

export async function importLegacyData(
  params: LegacyImportParams = {},
  deps: Partial<LegacyDeps> = {}
): Promise<LegacyImportResult> {
  const d: LegacyDeps = { ...defaultDeps(), ...deps }
  const dbPath = resolvePath(params.path)
  if (!(await d.dbExists(dbPath))) throw new Error(`旧版数据库不存在：${dbPath}`)
  const snapshot = await d.readDb(dbPath)

  const projects = await readProjects(d.userData)
  const hosts = await readKnownHostsFile(d.userData)
  const plan = await withTargetMutation(d.userData, async (targets, write) => {
    const storedSecrets = await readSecretStore(d.userData)
    const current: ExistingLegacyState = {
      targetIds: new Set(targets.map((t) => t.id)),
      projectKeys: new Set(projects.map((p) => projectKey(p.targetId, p.path))),
      hostKeys: new Set(Object.keys(hosts)),
      secretTargetIds: new Set(Object.keys(storedSecrets)),
    }
    const plan = planLegacyImport(snapshot, current, params.includeSecrets === true)
    let nextTargets = targets
    for (const target of plan.targets) nextTargets = upsertTarget(nextTargets, target, target.id).targets
    if (plan.targets.length > 0) await write(nextTargets)
    return plan
  })
  const skipped: LegacySkipped[] = [...plan.skipped]

  let nextProjects = projects
  for (const project of plan.projects) {
    // 旧版项目都是用户亲手添加的，迁移为已信任；已存在的项目保留当前信任状态。
    const key = projectKey(project.targetId, project.path)
    const exists = nextProjects.some((item) => projectKey(item.targetId, item.path) === key)
    nextProjects = upsertProject(nextProjects, exists ? project : { ...project, trusted: true }, createProjectId()).projects
  }
  if (plan.projects.length > 0) await writeProjects(d.userData, nextProjects)

  const importedHostKeys = plan.hostKeys.length ? await withKnownHostsMutation(d.userData, async (current, write) => {
    const next = { ...current }
    let count = 0
    for (const item of plan.hostKeys) {
      if (Object.hasOwn(next, item.key)) skipped.push({ kind: 'hostKey', name: item.key, reason: '已存在' })
      else {
        next[item.key] = item.fingerprint
        count++
      }
    }
    if (count > 0) await write(next)
    return count
  }) : 0

  let importedSecrets = 0
  let credentialsFailed = params.includeSecrets === true && snapshot.secretsReadFailed === true
  if (plan.secretIds.length > 0) {
    const entries: Record<string, string> = {}
    for (const item of plan.secretIds) {
      const encoded = snapshot.secrets[item.legacyId]
      if (encoded) entries[item.legacyId] = encoded
    }
    const plaintexts = await d.decrypt(entries)
    for (const item of plan.secretIds) {
      const secret = parseStoredSecret(plaintexts[item.legacyId] ?? null)
      if (!secret) {
        credentialsFailed = true
        skipped.push({ kind: 'secret', name: item.legacyId, reason: '解密失败或明文格式不支持' })
        continue
      }
      try {
        const previous = await updateSecret(item.targetId, (current) => current ?? secret, { userData: d.userData, cipher: d.cipher })
        if (previous) skipped.push({ kind: 'secret', name: item.legacyId, reason: '已存在' })
        else importedSecrets++
      } catch {
        credentialsFailed = true
        // safeStorage 不可用时不应让已导入的连接/项目整体失败。
        skipped.push({ kind: 'secret', name: item.legacyId, reason: '保存凭据失败' })
      }
    }
  }

  let sourceCleanup: LegacyImportResult['sourceCleanup']
  if (isDefaultWindowsLegacyDb(dbPath, d.platform)) {
    if (credentialsFailed) {
      sourceCleanup = 'retained'
    } else {
      try {
        const protectedPaths = nextProjects.filter((item) => item.targetId === 'local').map((item) => item.path)
        for (const target of await readTargets(d.userData)) {
          if (target.kind === 'ssh' && target.auth.kind === 'key') protectedPaths.push(target.auth.keyPath)
        }
        await discardLegacyWindowsProfile(d.userData, protectedPaths)
        sourceCleanup = 'removed'
      } catch {
        sourceCleanup = 'failed'
      }
    }
  }

  return {
    imported: {
      targets: plan.targets.length,
      projects: plan.projects.length,
      hostKeys: importedHostKeys,
      secrets: importedSecrets,
    },
    skipped,
    sourceCleanup,
  }
}
