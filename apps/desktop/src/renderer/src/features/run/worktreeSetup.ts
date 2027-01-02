import { t, translateMessage } from '@qn/codex-client'
import type { ManagedGitWorktree } from '@qn/protocol'
import { useCodex } from '../../store/codex'
import { loadRunConfigs } from './runConfigIo'
import { configTasksFor, runKey, taskLabel } from './runConfigModel'
import { useRunStore, waitForRunsExit } from './runStore'
import type { RunStartTask } from './types'

// Commands a project runs in each new worktree. They come from the source project's run.json,
// so the dialog can show exactly what will run before the worktree exists.

const WAIT_MS = 60 * 60_000

export type WorktreeSetupTask = { key: string; label: string; start: RunStartTask }

export async function loadWorktreeSetup(targetId: string, projectCwd: string): Promise<WorktreeSetupTask[]> {
  const { file, error } = await loadRunConfigs(targetId, projectCwd)
  if (error) throw new Error(error)
  const configs = file.configs.filter((config) => config.runOnWorktreeCreate)
  if (configs.length === 0) return []
  await useRunStore.getState().init(targetId)
  const target = useRunStore.getState().targets[targetId]
  if (!target?.platform) throw new Error(target?.error ?? t('尚未取得目标系统信息，请稍后重试'))
  const { platform } = target
  return configs.flatMap((config) => configTasksFor(config, platform).runnable.map(({ task, start }) => (
    { key: runKey(config.id, task.id), label: taskLabel(config, task), start })))
}

/** Runs next to the new chat. Output stays in the worktree's run panel, and a notice reports how it ended. */
export async function runWorktreeSetup(
  targetId: string, projectCwd: string, worktree: ManagedGitWorktree, tasks: WorktreeSetupTask[],
): Promise<void> {
  const notify = (notice: string) => useCodex.setState({ notice })
  const runs = new Map<string, string>()
  const failed: string[] = []
  await Promise.all(tasks.map(async ({ key, label, start }) => {
    try {
      const runId = await useRunStore.getState().start(targetId, {
        cwd: worktree.projectCwd ?? worktree.cwd, key, label,
        task: { ...start, env: { ...start.env, QN_PROJECT_ROOT: projectCwd } },
      })
      runs.set(runId, label)
    } catch (error) {
      failed.push(label)
      notify(t('启动「{name}」失败：{error}', { name: label, error: translateMessage(error instanceof Error ? error.message : String(error)) }))
    }
  }))
  if (runs.size === 0 || !await waitForRunsExit(targetId, [...runs.keys()], WAIT_MS)) return
  const state = useRunStore.getState()
  const ended = [...runs].map(([runId, label]) => ({ runId, label, run: state.targets[targetId]?.runs[runId] }))
  // A stopped run was the user's choice, and a missing record says nothing about the result.
  if (ended.some(({ runId, run }) => !run || state.stopped[runId])) return
  failed.push(...ended.filter(({ run }) => run!.exitCode !== 0).map(({ label }) => label))
  notify(failed.length > 0
    ? t('独立工作区初始化失败：{names}。请在该工作区的运行面板查看输出', { names: failed.join(t('、')) })
    : t('独立工作区初始化完成'))
}
