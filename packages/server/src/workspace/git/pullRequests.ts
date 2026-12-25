import { execFile } from 'node:child_process'
import { redact, type PullRequest, type PullStatus } from '@qn/protocol'
import { redactCredentials } from './errors'

type Check = { status?: string; conclusion?: string; state?: string; name?: string; context?: string; detailsUrl?: string; targetUrl?: string }
type Pull = {
  number: number; title: string; state: string; isDraft: boolean; headRefName: string; headRefOid: string
  headRepository?: { name?: string }; headRepositoryOwner?: { login?: string }; isCrossRepository?: boolean
  mergeable: string; reviewDecision?: string; statusCheckRollup?: Check[]
}

export function githubRepo(remote: string) {
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote.trim())?.[1]
}

export function summarizePull(rows: Pull[], repo: string, branch: string, head: string): PullRequest | undefined {
  const pr = rows.find((p) => p.headRefName === branch && !p.isCrossRepository &&
    (p.headRepositoryOwner?.login + '/' + p.headRepository?.name).toLowerCase() === repo.toLowerCase() &&
    Number.isSafeInteger(p.number) && (p.state === 'OPEN' || p.headRefOid === head))
  if (!pr) return
  const checks = pr.statusCheckRollup ?? []
  const failed = checks.filter((item) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']
    .includes(item.conclusion || item.state || ''))
  const running = checks.some((item) => ['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED'].includes(item.status || item.state || ''))
  return {
    number: pr.number, title: pr.title.slice(0, 200), url: `https://github.com/${repo}/pull/${pr.number}`,
    state: pr.isDraft && pr.state === 'OPEN' ? 'DRAFT' : pr.state, mergeable: pr.mergeable, review: pr.reviewDecision,
    ci: failed.length ? 'failed' : running ? 'pending' : !checks.length ? 'none'
      : checks.every((x) => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(x.conclusion || x.state || '')) ? 'passed' : 'unknown',
    running, failures: failed.slice(0, 8).map((item) => {
      const link = item.detailsUrl || item.targetUrl || ''
      return { name: (item.name || item.context || 'CI').slice(0, 120),
        url: /^https:\/\/github\.com\//i.test(link) ? link.slice(0, 512) : `https://github.com/${repo}/pull/${pr.number}/checks` }
    }),
  }
}

function gh(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    // 不在工作区解析 gh 或执行 shell，避免仓库内的同名脚本和交互式登录。
    execFile('gh', args, { timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', GH_HOST: 'github.com' } },
    (err, out, stderr) => {
      if (!err) return resolve(out)
      reject(new Error(err.code === 'ENOENT' || /gh auth login|not logged in|GH_TOKEN|HTTP 401|bad credentials/i.test(stderr)
        ? 'unavailable' : 'network'))
    })
  })
}

const fields = 'number,title,state,isDraft,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,mergeable,reviewDecision,statusCheckRollup'
type Cached = { value: PullStatus; until: number; head: string }

export class PullReader {
  private readonly cache = new Map<string, Cached>()
  private readonly pending = new Map<string, Promise<PullStatus>>()
  private paused = 0

  constructor(private run = gh, private now = Date.now) {}

  async read(cwd: string, repo: string, branch: string, head: string): Promise<PullStatus> {
    const key = JSON.stringify([cwd, repo, branch])
    const old = this.cache.get(key)
    if (this.paused > this.now()) return { error: 'unavailable' }
    if (old && old.until > this.now()) {
      if (old.head === head || !old.value.pr || ['OPEN', 'DRAFT'].includes(old.value.pr.state)) return old.value
      return {}
    }
    const current = this.pending.get(key)
    if (current) return current
    const task = this.run(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'all', '--limit', '30', '--json', fields])
      .then((raw): PullStatus => ({ pr: summarizePull(JSON.parse(raw), repo, branch, head), checkedAt: this.now() }))
      .catch((error): PullStatus => {
        if (error.message === 'unavailable') {
          this.paused = this.now() + 300_000
          return { error: 'unavailable' }
        }
        if (old?.value.pr && old.head !== head && !['OPEN', 'DRAFT'].includes(old.value.pr.state)) return { error: 'network' }
        return { ...old?.value, error: 'network' }
      }).then((value) => {
        const pr = value.pr
        const seconds = value.error ? 60 : !pr ? 120 : ['CLOSED', 'MERGED'].includes(pr.state) ? 600 : pr.running ? 30 : 60
        if (this.cache.size >= 500) this.cache.delete(this.cache.keys().next().value!)
        this.cache.set(key, { value, head, until: this.now() + seconds * 1000 })
        return value
      }).finally(() => this.pending.delete(key))
    this.pending.set(key, task)
    return task
  }

  async failure(pr: PullRequest) {
    const repo = pr.url.split('/').slice(3, 5).join('/')
    for (const item of pr.failures) {
      const prefix = 'https://github.com/' + repo + '/actions/runs/'
      if (!item.url.startsWith(prefix)) continue
      const run = /^(\d+)(?:\/|$)/.exec(item.url.slice(prefix.length))?.[1]
      if (!run) continue
      const raw = await this.run(['run', 'view', run, '--repo', repo, '--log-failed']).catch(() => '')
      return redact(redactCredentials(raw.replace(/\x1b\[[0-9;]*m/g, ''))).split(/\r?\n/).filter(Boolean).slice(-12).join('\n').slice(-1800)
    }
    return ''
  }
}
