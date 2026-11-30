import fs from 'node:fs'

const LOG_MAX_BYTES = 5 * 1024 * 1024
const SECRET_FIELD = String.raw`(?:[\w-]*[_-])?(?:access[_-]?token|refresh[_-]?token|oauth[_-]?token|session[_-]?token|auth[_-]?token|id[_-]?token|token|password|passphrase|api[_-]?key|private[ _-]?key|secret[_-]?access[_-]?key|client[_-]?secret|authorization)`
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(\b${SECRET_FIELD}["']?[ \t]*[:=][ \t]*)(?:(?:Bearer|Basic)[ \t]+)?(\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)`,
  'gi',
)

/** 在诊断信息中屏蔽常见的凭据格式。官方 Agent 的原始 stderr 不进日志。 */
export function redact(message: string): string {
  return message
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/\b(Bearer[ \t]+)(?:\[redacted\]|[^\s"',;&}\]]+)/gi, '$1[redacted]')
    .replace(SECRET_ASSIGNMENT, (_match, field: string, value: string) => {
      const first = value[0]
      const quote = first === '"' || first === "'" ? first : ''
      return `${field}${quote}[redacted]${quote}`
    })
}

export class Logger {
  private readonly rotationFile: string

  constructor(
    private readonly file: string,
    private readonly maxBytes = LOG_MAX_BYTES,
  ) {
    this.rotationFile = `${file}.1`
  }

  info(message: string): void {
    this.write('INFO', message)
  }

  warn(message: string): void {
    this.write('WARN', message)
  }

  private write(level: string, message: string): void {
    try {
      this.rotate()
      const line = `${new Date().toISOString()} [${process.pid}] ${level} ${redact(message)}\n`
      fs.appendFileSync(this.file, line, 'utf8')
    } catch {
      // 日志失败不能让 daemon 退出；stderr 已被 detach 的 daemon 丢弃，只能忽略。
    }
  }

  private rotate(): void {
    let size: number
    try {
      size = fs.statSync(this.file).size
    } catch {
      return
    }
    if (size <= this.maxBytes) return
    try {
      fs.rmSync(this.rotationFile, { force: true })
      fs.renameSync(this.file, this.rotationFile)
    } catch {
      // 保留 1 份即可，滚动失败继续追加。
    }
  }
}
