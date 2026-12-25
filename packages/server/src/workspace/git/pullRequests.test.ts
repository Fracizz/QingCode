import { expect, it, vi } from 'vitest'
import { githubRepo, PullReader, summarizePull } from './pullRequests'

const row = {
  number: 7, title: 'test', headRefName: 'topic', state: 'OPEN', isDraft: false, headRefOid: 'abc',
  headRepositoryOwner: { login: 'org' }, headRepository: { name: 'repo' }, mergeable: 'MERGEABLE',
  statusCheckRollup: [{ status: 'IN_PROGRESS' }],
}
const repo = 'org/repo'

it('only accepts GitHub origins and rejects same-branch forks and old closed PRs', () => {
  expect(githubRepo('git@github.com:org/repo.git')).toBe(repo)
  expect(githubRepo('https://github.com/org/repo')).toBe(repo)
  expect(githubRepo('https://github.com.example/org/repo')).toBeUndefined()
  expect(summarizePull([{ ...row, headRepositoryOwner: { login: 'fork' } }, { ...row, state: 'MERGED' }], repo, 'topic', 'def')).toBeUndefined()
  expect(summarizePull([{ ...row, state: 'MERGED' }], repo, 'topic', 'abc')?.state).toBe('MERGED')
  expect(summarizePull([row], repo, 'other', 'abc')).toBeUndefined()
})

it('coalesces requests, respects cache lifetime, keeps stale results and pauses missing gh', async () => {
  let now = 0
  const call = vi.fn().mockResolvedValueOnce(JSON.stringify([row])).mockRejectedValueOnce(new Error('network'))
    .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue('[]')
  const reader = new PullReader(call, () => now)
  const read = (cwd = '/repo') => reader.read(cwd, repo, 'topic', 'abc')
  await Promise.all([read(), read()])
  now = 29_999
  expect((await read()).pr?.ci).toBe('pending')
  expect(call).toHaveBeenCalledTimes(1)
  now++
  expect(await read()).toMatchObject({ error: 'network', pr: { number: 7 }, checkedAt: 0 })
  now += 60_000
  expect(await read()).toEqual({ error: 'unavailable' })
  await read('/other')
  expect(call).toHaveBeenCalledTimes(3)
  now += 300_000
  await read()
  now += 119_999
  await read()
  expect(call).toHaveBeenCalledTimes(4)
})

it('bounds the untrusted log and reads only the run linked from this repository', async () => {
  const call = vi.fn().mockResolvedValue('x'.repeat(3000))
  const failed = { name: 'Check', conclusion: 'FAILURE', detailsUrl: 'https://github.com/org/repo/actions/runs/123/job/8' }
  const pr = summarizePull([{ ...row, statusCheckRollup: [failed, { state: 'PENDING' }] }], repo, 'topic', 'abc')!
  expect(pr).toMatchObject({ running: true, ci: 'failed' })
  expect(await new PullReader(call).failure(pr)).toHaveLength(1800)
  expect(call).toHaveBeenCalledExactlyOnceWith(['run', 'view', '123', '--repo', repo, '--log-failed'])
  expect(summarizePull([{ ...row, statusCheckRollup: [{ state: 'SUCCESS' }] }], repo, 'topic', 'abc')?.ci).toBe('passed')
})

it('keeps completed checks for one minute, removes a closed PR on a new HEAD and never reuses it after network errors', async () => {
  let now = 0
  const call = vi.fn().mockResolvedValueOnce(JSON.stringify([{ ...row, statusCheckRollup: [] }]))
    .mockResolvedValueOnce(JSON.stringify([{ ...row, state: 'CLOSED' }])).mockRejectedValue(new Error('network'))
  const reader = new PullReader(call, () => now)
  const read = (head = 'abc') => reader.read('/repo', repo, 'topic', head)
  expect((await read()).pr?.state).toBe('OPEN')
  now = 59_999
  expect((await read()).pr?.state).toBe('OPEN')
  now++
  expect((await read()).pr?.state).toBe('CLOSED')
  now += 599_999
  expect((await read('def')).pr).toBeUndefined()
  expect(call).toHaveBeenCalledTimes(2)
  now++
  expect((await read('def')).pr).toBeUndefined()
  expect(call).toHaveBeenCalledTimes(3)
})
