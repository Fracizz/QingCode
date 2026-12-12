import { watch, type FSWatcher } from 'node:fs'

// 监听只发失效提示，不携带正文和文件名。连接恢复、文件替换和不支持监听的文件系统仍靠游标补读。
export class TranscriptWatch {
  private handles: FSWatcher[] = []
  private expiry?: ReturnType<typeof setTimeout>
  private timer?: ReturnType<typeof setTimeout>
  private file?: string
  private children?: string

  constructor(private readonly notify: () => void) {}

  follow(file: string, children?: string): boolean {
    if (this.file !== file || this.children !== children) {
      this.close()
      this.file = file
      this.children = children
      try {
        for (const path of children ? [file, children] : [file]) {
          const handle = watch(path, { persistent: false }, (kind) => {
            if (!this.handles.includes(handle)) return
            // 子目录里经常增删文件。主文件被替换后必须重新校验路径并绑定新文件。
            if (kind === 'rename' && path === file) this.invalidate()
            else this.changed()
          })
          handle.on('error', () => {
            if (this.handles.includes(handle)) this.invalidate()
          })
          this.handles.push(handle)
        }
      } catch {
        this.close()
        return false
      }
      // 覆盖首次读取到监听建立之间的写入。
      this.changed()
    }
    clearTimeout(this.expiry)
    this.expiry = setTimeout(() => this.close(), 30_000)
    this.expiry.unref?.()
    return true
  }

  private changed() {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.notify()
    }, 120)
    this.timer.unref?.()
  }

  private invalidate() {
    this.close()
    this.notify()
  }

  close() {
    clearTimeout(this.timer)
    clearTimeout(this.expiry)
    this.timer = this.expiry = undefined
    this.file = this.children = undefined
    for (const handle of this.handles.splice(0)) handle.close()
  }
}
