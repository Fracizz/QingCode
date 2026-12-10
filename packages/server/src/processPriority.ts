import os from 'node:os'

// 目标机 CPU 被构建、测试等任务占满时，普通优先级的 daemon 与终端桥接进程抢不到时间片，
// 终端按键要等很久才送到 CLI，表现为输入卡顿甚至“输不进去”。这两类进程平时几乎不占 CPU，
// 调到“高于正常”只保证按键转发及时，不会明显挤占其他程序。
// 仅 Windows：POSIX 提高优先级（负 nice）需要 root，普通用户调用必然失败。

type SetPriority = (pid: number, priority: number) => void

/** 调高进程优先级；不适用或失败时返回 false（权限不足等不影响功能）。 */
export function raiseInteractivePriority(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
  setPriority: SetPriority = os.setPriority,
): boolean {
  if (platform !== 'win32' || !pid) return false
  try {
    setPriority(pid, os.constants.priority.PRIORITY_ABOVE_NORMAL)
    return true
  } catch {
    return false
  }
}
