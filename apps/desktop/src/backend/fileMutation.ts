import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { platform } from 'node:os'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const pending = new Map<string, Promise<unknown>>()
const windowsRenameRetryDelays = [25, 75, 150, 250, 500]

/** 同一文件的读取、修改和写回必须排在同一个队列里。 */
export function withFileMutation<T>(file: string, mutate: () => Promise<T>): Promise<T> {
  const key = resolve(file)
  const previous = pending.get(key) ?? Promise.resolve()
  const task = previous.then(mutate, mutate)
  pending.set(key, task)
  const release = () => {
    if (pending.get(key) === task) pending.delete(key)
  }
  void task.then(release, release)
  return task
}

async function replaceFile(temporary: string, file: string): Promise<void> {
  const retryDelays = platform() === 'win32' ? windowsRenameRetryDelays : []
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, file)
      return
    } catch (error) {
      const retryDelay = retryDelays[attempt]
      const code = (error as NodeJS.ErrnoException).code
      if (retryDelay === undefined || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error
      // Windows 上文件可能被短暂占用，保留原文件，等待后再原子替换。
      await delay(retryDelay)
    }
  }
}

export async function writeFileAtomically(file: string, text: string): Promise<void> {
  const temporary = `${file}.tmp-${randomUUID()}`
  await mkdir(dirname(file), { recursive: true })
  const handle = await open(temporary, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(text, 'utf8')
    } finally {
      await handle.close()
    }
    await replaceFile(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}
