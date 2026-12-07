// 终端粘贴上传的共用纯逻辑与 I/O 编排：手机网关与电脑渲染端都把文件写到项目
// .qingcode/terminal-paste/<时间戳>/ 下，并把目标机绝对路径填进 CLI 输入框由用户决定是否发送。
// 本模块不依赖 Node 内置模块（浏览器端也要用），文件读写由调用方注入 req 完成。

/** 上传文件名只保留最后一段，并替换 Windows 与 Shell 中有特殊含义的字符。 */
export function safeUploadName(name: unknown): string {
  const base = typeof name === 'string' ? name.split(/[\\/]/).at(-1) ?? '' : ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*'`$!&;(){}[\]\s]+/g, '_').replace(/^[.\-_]+/, '').slice(-100)
  return cleaned || 'file'
}

export function uploadStamp(date: Date): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
}

/** 拼目标机路径：沿用项目根的分隔符，SFTP 风格 `/D:/x` 去掉前导斜杠。 */
export function joinTargetPath(root: string, ...parts: string[]): string {
  const base = root.replace(/^\/(?=[A-Za-z]:\/)/, '').replace(/[\\/]+$/, '')
  const sep = base.includes('\\') ? '\\' : '/'
  return [base, ...parts].join(sep)
}

/** 同一批次里的重名文件追加 -1、-2，保留扩展名，避免后写覆盖先写。 */
export function uniqueUploadNames(names: readonly string[]): string[] {
  const used = new Set<string>()
  return names.map((name) => {
    let candidate = name
    for (let index = 1; used.has(candidate.toLowerCase()); index += 1) {
      const dot = name.lastIndexOf('.')
      const stem = dot > 0 ? name.slice(0, dot) : name
      const extension = dot > 0 ? name.slice(dot) : ''
      candidate = `${stem}-${index}${extension}`
    }
    used.add(candidate.toLowerCase())
    return candidate
  })
}

export type TerminalPasteFile = {
  name: string
  /** 文件内容的 base64；每个文件单独一帧写入，单帧不超过 daemon 的 16 MiB 上限。 */
  data: string
}

/**
 * 目标机文件请求；通常是 (method, params) => serverCall(...) 或网关的 server.req。
 * fs.write 的 create:true 是覆盖语义：第二批上传时 .gitignore 已存在也不会报冲突。
 */
export type TerminalPasteRequest = (method: string, params: Record<string, unknown>) => Promise<unknown>

/** 同一毫秒内超过重试上限仍找不到空目录；调用方可据此映射成自己的错误码。 */
export class TerminalPasteConflictError extends Error {
  constructor() {
    super('Terminal paste upload directory already exists')
    this.name = 'TerminalPasteConflictError'
  }
}

/**
 * 把同一批文件写到项目 .qingcode/terminal-paste/<时间戳>/，返回目标机绝对路径（顺序与输入一致）。
 * 一批只建一次目录、写一次 .gitignore；文件逐个写入，单个文件过大由调用方按各自上限拦截。
 */
export async function uploadTerminalPaste(
  req: TerminalPasteRequest,
  root: string,
  files: readonly TerminalPasteFile[],
  now: Date = new Date(),
): Promise<string[]> {
  if (!files.length) return []
  const base = joinTargetPath(root, '.qingcode', 'terminal-paste')
  const stamp = uploadStamp(now)
  let directory = joinTargetPath(base, stamp)
  for (let attempt = 1; ; attempt++) {
    try {
      await req('fs.stat', { path: directory })
    } catch {
      break
    }
    // 同一毫秒的批次加序号，避免覆盖。
    if (attempt > 20) throw new TerminalPasteConflictError()
    directory = joinTargetPath(base, `${stamp}-${attempt}`)
  }
  await req('fs.mkdir', { path: directory, recursive: true })
  // 粘贴的临时文件不应进入版本库。create:true 允许在已存在的 .gitignore 上覆盖写，不会因二次上传失败。
  await req('fs.write', { path: joinTargetPath(base, '.gitignore'), content: '*\n', create: true })
  const names = uniqueUploadNames(files.map((file) => safeUploadName(file.name)))
  const paths: string[] = []
  for (const [index, file] of files.entries()) {
    const path = joinTargetPath(directory, names[index]!)
    await req('fs.write', { path, content: file.data, encoding: 'base64', create: true })
    paths.push(path)
  }
  return paths
}
