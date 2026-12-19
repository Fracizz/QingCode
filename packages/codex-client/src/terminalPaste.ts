// 终端粘贴上传的共用纯逻辑与 I/O 编排：手机网关与电脑渲染端都把文件写到项目
// .qingcode/terminal-paste/<时间戳>/ 下，并把目标机绝对路径填进 CLI 输入框由用户决定是否发送。
// 本模块不依赖 Node 内置模块（浏览器端也要用），文件读写由调用方注入 req 完成。

/** 文件名主体（不含扩展名）的最大长度：粘贴进终端的路径在手机上要尽量短。 */
const UPLOAD_STEM_MAX = 24

/**
 * 上传文件名只保留最后一段，并替换 Windows 与 Shell 中有特殊含义的字符。
 * 同批文件已放进带时间戳的独立目录，名字只需可辨认：去掉截图等文件名里的长哈希，主体截到 24 个字符。
 * 末尾的重名序号不截掉，否则同名图片保存后又变回同一个名字，与正文里的标签对不上。
 */
export function safeUploadName(name: unknown): string {
  const base = typeof name === 'string' ? name.split(/[\\/]/).at(-1) ?? '' : ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*'`$!&;(){}[\]\s]+/g, '_').replace(/^[.\-_]+/, '')
  const dot = cleaned.lastIndexOf('.')
  const extension = dot > 0 && cleaned.length - dot <= 10 ? cleaned.slice(dot) : ''
  const full = (extension ? cleaned.slice(0, dot) : cleaned).replace(/[_\-.]?[0-9a-f]{16,}/gi, '')
  const numbered = full.replace(/-\d{1,2}$/, '').length <= UPLOAD_STEM_MAX
  const stem = (numbered ? full : full.slice(0, UPLOAD_STEM_MAX)).replace(/[.\-_]+$/, '')
  return stem ? stem + extension : extension ? `file${extension}` : 'file'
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

/** 同时在途的写入数：小文件一轮往返即可完成，大文件也不会一次把多帧堆进内存。 */
const PASTE_WRITE_CONCURRENCY = 4
const MAX_BATCH_ATTEMPTS = 20

function errorCode(err: unknown): string | undefined {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : undefined
}

/**
 * 原子地占用一个批次目录：直接非递归 mkdir，已存在就换序号，父目录缺失时补建一次。
 * 常见情况只需一次往返，取代原先「stat 探测 → mkdir」两次串行往返。
 */
export async function createPasteBatchDir(
  req: TerminalPasteRequest,
  base: string,
  candidate: (attempt: number) => string,
): Promise<string> {
  let baseReady = false
  for (let attempt = 0; attempt <= MAX_BATCH_ATTEMPTS;) {
    const directory = candidate(attempt)
    try {
      await req('fs.mkdir', { path: directory, recursive: false })
      return directory
    } catch (err) {
      const code = errorCode(err)
      if (code === 'exists') {
        attempt++
      } else if (code === 'not_found' && !baseReady) {
        await req('fs.mkdir', { path: base, recursive: true })
        baseReady = true
      } else {
        throw err
      }
    }
  }
  throw new TerminalPasteConflictError()
}

/**
 * 并发写入一批文件，同时尽力写 .gitignore（失败不影响附件本身）。
 * 结果顺序与输入一致；任一文件失败即整体失败。
 */
export async function writePasteFiles(
  req: TerminalPasteRequest,
  gitignore: string,
  entries: ReadonlyArray<{ path: string; data: string }>,
): Promise<void> {
  // 粘贴的临时文件不应进入版本库。create:true 是覆盖语义，已存在时不会报冲突。
  const ignore = req('fs.write', { path: gitignore, content: '*\n', create: true }).catch(() => undefined)
  let next = 0
  const worker = async () => {
    while (next < entries.length) {
      const entry = entries[next++]!
      await req('fs.write', { path: entry.path, content: entry.data, encoding: 'base64', create: true })
    }
  }
  await Promise.all([ignore, ...Array.from({ length: Math.min(PASTE_WRITE_CONCURRENCY, entries.length) }, worker)])
}

/**
 * 把同一批文件写到项目 .qingcode/terminal-paste/<时间戳>/，返回目标机绝对路径（顺序与输入一致）。
 * 远程目标每次请求都是一次网络往返，所以只做两轮：建批次目录，再并发写 .gitignore 与全部文件。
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
  // 同一毫秒的批次加序号，避免覆盖。
  const directory = await createPasteBatchDir(req, base, (attempt) => joinTargetPath(base, attempt ? `${stamp}-${attempt}` : stamp))
  const names = uniqueUploadNames(files.map((file) => safeUploadName(file.name)))
  const entries = files.map((file, index) => ({ path: joinTargetPath(directory, names[index]!), data: file.data }))
  await writePasteFiles(req, joinTargetPath(base, '.gitignore'), entries)
  return entries.map((entry) => entry.path)
}
