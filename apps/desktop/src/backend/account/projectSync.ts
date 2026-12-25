// 节点启用的目标以 daemon 的项目表为准：比较快照得出操作，提交后用返回的列表更新本机。
import type { NodeProject } from '@qn/protocol'
import type { Project } from '../../shared/backendApi'
import { RouterError } from '../router'
import { createProjectId, readProjects, readSavedProjects, writeProjects } from '../projectStore'
import { syncTargetExtraDirs } from '../registerData'
import { pauseProjectSchedules, withProjectMutation } from '../scheduleProjects'
import type { AccountCore } from './core'
import { keyOf, localProjectViews, oneSidedProjects, planProjectOps, projectKeys, reconcileProjects } from './projectMerge'

const signature = (projects: readonly Project[], targetId: string): string =>
  JSON.stringify([...localProjectViews(projects, targetId)])

/** auto 为 true 时，以后新出现的项目自动添加 */
export type ProjectChoice = { add?: readonly string[]; forget?: readonly string[]; auto?: boolean }

export class ProjectSync {
  private readonly running = new Map<string, Promise<void>>()
  private readonly waiting = new Map<string, Promise<void>>()
  private readonly seen = new Map<string, string>()

  constructor(private readonly core: AccountCore) {}

  /** 同一目标串行执行；尚未开始的请求合并成一次。 */
  sync(targetId: string): Promise<void> {
    const queued = this.waiting.get(targetId)
    if (queued) return queued
    const next = this.enqueue(targetId, () => {
      this.waiting.delete(targetId)
      return this.run(targetId)
    })
    this.waiting.set(targetId, next)
    return next
  }

  private enqueue(targetId: string, action: () => Promise<void>): Promise<void> {
    const next = (this.running.get(targetId) ?? Promise.resolve()).catch(() => undefined).then(action)
    this.running.set(targetId, next)
    return next
  }

  /** 用户在「我的设备」里选择要用那台机器上的哪些项目。 */
  choose(targetId: string, memberId: string, choice: ProjectChoice): Promise<void> {
    return this.enqueue(targetId, async () => {
      if (choice.add?.length || choice.forget?.length) {
        if (!this.core.deps.targets.connectionOrigin(targetId)) throw new RouterError('not_connected', '设备未连接，请先打开它再试')
        await this.run(targetId, choice)
      }
      const { auto } = choice
      if (auto === undefined) return
      await this.core.store.updateState((state) => {
        if (auto) delete state.projectModes[memberId]
        else state.projectModes[memberId] = 'selected'
      })
    })
  }

  /** 从本机移除这个项目时，机器上的定时任务和附加目录是否还有别的电脑在用。 */
  async shared(targetId: string): Promise<boolean> {
    const account = await this.core.current()
    return !!account && !this.core.ownsProjects(account, targetId) && await this.memberOf(targetId) !== undefined
  }

  /** 只有明确不存在才算，读不到时当作还在。 */
  private async findMissing(targetId: string, paths: readonly string[]): Promise<Set<string>> {
    const missing = await Promise.all(paths.map((path) => this.core.deps.targets.request(targetId, 'fs.stat', { path })
      .then(() => false, (error: unknown) => (error as { code?: unknown } | null)?.code === 'not_found')))
    return projectKeys(paths.filter((_path, index) => missing[index]))
  }

  /** 本机列表丢失时清掉全部快照，各目标重新取并集，避免把丢失当成删除传给节点。 */
  async guard(): Promise<void> {
    if (await readSavedProjects(this.core.deps.userData)) return
    const { snapshots } = await this.core.store.readState()
    if (Object.keys(snapshots).length) await this.core.store.updateState((state) => { state.snapshots = {} })
  }

  private async memberOf(targetId: string): Promise<string | undefined> {
    const account = await this.core.current()
    if (!account) return
    const target = (await this.core.targets()).find((item) => item.id === targetId)
    if (!target) return
    const memberId = target.kind === 'direct' && target.node ? target.node.memberId : account.state.targets[targetId]
    return this.core.member(account, memberId)?.id
  }

  /** 本机项目列表写入后，只同步内容确实变化的目标。 */
  async localChanged(): Promise<void> {
    const projects = await readProjects(this.core.deps.userData)
    const changed = (await this.core.targets()).filter((target) =>
      this.core.deps.targets.connectionOrigin(target.id) !== null &&
      this.seen.get(target.id) !== signature(projects, target.id))
    await Promise.allSettled(changed.map((target) => this.sync(target.id)))
  }

  private async run(targetId: string, choice?: ProjectChoice): Promise<void> {
    const { core } = this
    const { userData, targets, router } = core.deps
    const origin = targets.connectionOrigin(targetId)
    if (!origin) return
    const memberId = await this.memberOf(targetId)
    const account = await core.current()
    if (!memberId || !account) return
    const generation = core.generation
    const owner = core.ownsProjects(account, targetId)
    // 直连会话提交的信任值会被节点忽略。
    const acceptsTrust = origin === 'ipc'
    await this.guard()
    const state = await core.store.readState()
    const saved = state.snapshots[targetId]
    // 换了节点身份后旧快照不再适用，按首次同步取并集。
    const base = saved?.memberId === memberId ? saved.entries : undefined
    const known = owner && !acceptsTrust && base ? { knownPaths: base.map((entry) => entry.path) } : undefined
    const listed = await targets.request(targetId, 'node.projects.list', known) as { projects: NodeProject[]; removedByMobile?: string[] }
    const planned = await withProjectMutation(async () => localProjectViews(await readProjects(userData), targetId))
    // 手机在节点上明确移除的项目，即使目录还在，所属电脑也不应从旧快照补回。其他电脑仍独立管理。
    const removed = projectKeys(owner ? listed.removedByMobile ?? [] : [])
    const oneSided = oneSidedProjects({ base, local: planned, remote: listed.projects, owner })
    const missing = await this.findMissing(targetId, oneSided.filter((path) => !removed.has(keyOf(path))))
    for (const path of oneSided) if (removed.has(keyOf(path))) missing.add(keyOf(path))
    const ops = planProjectOps({
      base, local: planned, remote: listed.projects, acceptsTrust, owner, missing, forget: projectKeys(choice?.forget ?? []),
    })
    const applied = ops.length > 0
      ? await targets.request(targetId, 'node.projects.apply', { ops }) as { projects: NodeProject[] }
      : listed

    // 添加项目组时带上它的成员。
    const adopt = projectKeys(choice?.add ?? [])
    for (const project of applied.projects) {
      if (project.groupPath !== undefined && adopt.has(keyOf(project.groupPath))) adopt.add(keyOf(project.path))
    }

    const outcome = await withProjectMutation(async () => {
      // 期间可能离开了账户或删掉了连接，不能把结果写回去。
      if (generation !== core.generation || !(await core.targets()).some((item) => item.id === targetId)) return
      const current = await readProjects(userData)
      const mode = (await core.store.readState()).projectModes[memberId]
      const result = reconcileProjects({
        targetId, projects: current, planned, base, remote: applied.projects, acceptsTrust, owner, missing, adopt,
        // 快照丢失后按首次同步恢复，选过的项目不会因此消失。
        addNew: mode === undefined || (mode === 'selected' && base === undefined),
        createId: createProjectId,
      })
      this.seen.set(targetId, signature(result.projects, targetId))
      const changed = signature(current, targetId) !== this.seen.get(targetId)
      if (changed) await writeProjects(userData, result.projects)
      await core.store.updateState((next) => {
        next.snapshots[targetId] = { memberId, entries: result.snapshot }
        // 那台电脑还没有项目，没什么可选的，以后有了直接添加。
        if (next.projectModes[memberId] === 'ask' && !applied.projects.length) delete next.projectModes[memberId]
      })
      return { ...result, changed }
    })
    if (!outcome?.changed) return
    router.emit('projects.changed', { targetId })
    for (const project of [...outcome.removed, ...outcome.revoked]) {
      if (project.trusted || project.hasSchedules) await pauseProjectSchedules(router, project).catch(() => undefined)
    }
    const cleared = outcome.removed.filter((project) => project.extraDirs).map((project) => ({ ...project, extraDirs: [] }))
    void syncTargetExtraDirs(router, targetId, [...outcome.projects, ...cleared])
  }

  forget(targetId?: string): void {
    if (targetId) this.seen.delete(targetId)
    else this.seen.clear()
  }
}
