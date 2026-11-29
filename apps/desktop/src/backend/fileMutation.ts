import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const pending = new Map<string, Promise<unknown>>()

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
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}
