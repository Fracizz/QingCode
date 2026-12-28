import { execFile } from 'node:child_process'
import { basename, resolve } from 'node:path'

const uploadTimeoutSeconds = 1800

/** Gitee v5 Release 接口。错误只报告不含令牌的路径。 */
export function giteeReleaseClient(repository, token) {
  const api = `https://gitee.com/api/v5/repos/${repository}`

  async function request(path, { json, method = json ? 'POST' : 'GET', allowMissing = false } = {}) {
    const url = new URL(api + path)
    // 沿用归档发行流程使用的 Gitee v5 认证和表单格式，错误仅报告不含令牌的路径。
    url.searchParams.set('access_token', token)
    const response = await fetch(url, {
      method, headers: { Accept: 'application/json' },
      body: json ? new URLSearchParams(Object.entries(json)) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(30_000),
    })
    if (response.status === 404 && allowMissing) return undefined
    if (!response.ok) throw new Error(`Gitee ${method} ${path} failed (HTTP ${response.status})`)
    return method === 'DELETE' || response.status === 204 ? undefined : response.json()
  }

  async function upload(path, file) {
    // 沿用 Rust 发布流程的 curl multipart 上传。通过标准输入传递令牌，避免令牌进入进程参数。
    const localPath = resolve(file).replaceAll('\\', '/').replaceAll('"', '\\"')
    const config = [
      `url = ${JSON.stringify(api + path)}`,
      `form-string = ${JSON.stringify(`access_token=${token}`)}`,
      `form = ${JSON.stringify(`file=@"${localPath}"`)}`,
    ].join('\n') + '\n'
    const { error, output } = await new Promise((resolve) => {
      const curl = execFile(process.platform === 'win32' ? 'curl.exe' : 'curl', [
        '--config', '-', '--silent', '--connect-timeout', '25', '--max-time', String(uploadTimeoutSeconds),
        '--speed-limit', '1024', '--speed-time', '45', '--write-out', '\n%{http_code} %{size_upload} %{time_total}',
      ], { encoding: 'utf8', timeout: (uploadTimeoutSeconds + 10) * 1000 }, (error, output) => resolve({ error, output }))
      curl.stdin?.on('error', () => undefined)
      curl.stdin?.end(config)
    })
    const trailer = /\n(\d{3}) (\d+) ([\d.]+)$/.exec(output)
    if (!trailer || error || !['200', '201'].includes(trailer[1])) {
      let detail = ''
      if (trailer) {
        try {
          const body = JSON.parse(output.slice(0, trailer.index))
          if (typeof body?.message === 'string') detail = `: ${body.message.replaceAll(token, '***').replace(/\s+/g, ' ').slice(0, 200)}`
        } catch {
          // 部分错误返回 HTML，只记录 HTTP 状态和传输统计。
        }
      }
      throw new Error(`Gitee upload failed for ${basename(file)} (HTTP ${trailer?.[1] ?? 'unavailable'}, curl ${error?.code ?? 'failed'}, sent ${trailer?.[2] ?? '?'} bytes in ${trailer?.[3] ?? '?'} seconds)${detail}`)
    }
    return JSON.parse(output.slice(0, trailer.index))
  }

  return { request, upload }
}

export async function listGiteeReleaseItems(request, path) {
  const items = new Map()
  for (let page = 1; ; page++) {
    const batch = await request(`${path}?per_page=100&page=${page}`)
    if (!Array.isArray(batch)) throw new Error(`Invalid Gitee list at ${path}`)
    for (const item of batch) {
      if (!Number.isSafeInteger(item?.id) || item.id <= 0 || items.has(item.id)) {
        throw new Error(`Invalid or repeated Gitee ID at ${path}`)
      }
      items.set(item.id, item)
    }
    if (batch.length < 100) return [...items.values()]
  }
}
