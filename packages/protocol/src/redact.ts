const SECRET_FIELD = String.raw`(?:[\w-]*[_-])?(?:access[_-]?token|refresh[_-]?token|oauth[_-]?token|session[_-]?token|auth[_-]?token|id[_-]?token|token|password|passphrase|api[_-]?key|private[ _-]?key|secret[_-]?access[_-]?key|client[_-]?secret|authorization)`
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(\b${SECRET_FIELD}["']?[ \t]*[:=][ \t]*)(?:(?:Bearer|Basic)[ \t]+)?(\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)`,
  'gi',
)

/** 保留诊断原文并屏蔽常见凭据。 */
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
