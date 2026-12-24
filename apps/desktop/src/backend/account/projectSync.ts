// 节点启用的目标以 daemon 的项目表为准：比较快照得出操作，提交后用返回的列表更新本机。
import type { NodeProject } from '@qn/protocol'
import type { Project } from '../../shared/backendApi'
import { createProjectId, readProjects, readSavedProjects, writeProjects } from '../projectStore'
import { syncTargetExtraDirs } from '../registerData'
import { pauseProjectSchedules, withProjectMutation } from '../scheduleProjects'
import type { AccountCore } from './core'
import { localProjectViews, planProjectOps, reconcileProjects } from './projectMerge'

const signature = (projects: readonly Project[], targetId: string): string =>
  JSON.stringify([...localProjectViews(projects, targetId)])

export class ProjectSync {
  private readonly running = new Map<string, Promise<void>>()
  private readonly waiting = new Map<string, Promise<void>>()
  private readonly seen = new Map<string, string>()

  constructor(private readonly core: AccountCore) {}

  /** 同一目标串行执行；尚未开始的请求合并成一次。 */
  sync(targetId: string): Promise<void> {
    const queued = this.waiting.get(targetId)
    if (queued) return queued
    const previous = this.running.get(targetId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => {
      this.waiting.delete(targetId)
      return this.run(targetId)
    })
    this.waiting.set(targetId, next)
    this.running.set(targetId, next)
    return next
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

  private async run(targetId: string): Promise<void> {
    const { core } = this
    const { userData, targets, router } = core.deps
    const origin = targets.connectionOrigin(targetId)
    if (!origin) return
    const memberId = await this.memberOf(targetId)
    if (!memberId) return
    const generation = core.generation
    // 直连会话提交的信任值会被节点忽略。
    const acceptsTrust = origin === 'ipc'
    await this.guard()
    const listed = await targets.request(targetId, 'node.projects.list') as { projects: NodeProject[] }
    const state = await core.store.readState()
    const saved = state.snapshots[targetId]
    // 换了节点身份后旧快照不再适用，按首次同步取并集。
    const base = saved?.memberId === memberId ? saved.entries : undefined
    const planned = await withProjectMutation(async () => localProjectViews(await readProjects(userData), targetId))
    const ops = planProjectOps({ base, local: planned, remote: listed.projects, acceptsTrust })
    const applied = ops.length > 0
      ? await targets.request(targetId, 'node.projects.apply', { ops }) as { projects: NodeProject[] }
      : listed

    const outcome = await withProjectMutation(async () => {
      // 期间可能离开了账户或删掉了连接，不能把结果写回去。
      if (generation !== core.generation || !(await core.targets()).some((item) => item.id === targetId)) return
      const current = await readProjects(userData)
      const result = reconcileProjects({
        targetId, projects: current, planned, base, remote: applied.projects, acceptsTrust, createId: createProjectId,
      })
      this.seen.set(targetId, signature(result.projects, targetId))
      const changed = signature(current, targetId) !== this.seen.get(targetId)
      if (changed) await writeProjects(userData, result.projects)
      await core.store.updateState((next) => { next.snapshots[targetId] = { memberId, entries: result.snapshot } })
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
