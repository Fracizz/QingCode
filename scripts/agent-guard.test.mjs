import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const guard = join(root, 'scripts', 'agent-guard.mjs')

function runHook(tool, input, event = 'PreToolUse', cwd = root) {
  return JSON.parse(execFileSync(process.execPath, [guard], {
    encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: event, tool_name: tool, tool_input: input, cwd }),
  }))
}

const denied = (reply) => reply.hookSpecificOutput?.permissionDecision === 'deny'

test('the shell hook denies force flags, non-fast-forward refspecs and skipped Git checks', () => {
  for (const command of [
    'git push --force origin test',
    'git -C . push --force-with-lease=test:abc',
    'git push -qf origin test',
    'git push --mirror origin',
    'git push origin "+refs/heads/test:refs/heads/test"',
    'git push --no-verify origin test',
    'git -c user.name=Fixture commit --no-verify -m test',
    'git commit -anm test',
    'echo ready && git push -f',
    'bash -lc "git push --force"',
  ]) assert.ok(denied(runHook('Bash', { command })), command)

  for (const command of [
    'git push origin test',
    'git push -o=foo origin test',
    'git commit -m "--no-verify"',
    'git status # git push --force',
    'printf "git push --force"',
  ]) assert.deepEqual(runHook('Bash', { command }), {}, command)
})

test('the shell hook denies ambiguous process selection and permits inspecting or stopping one owned PID', async (t) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill()
    await closed
  })
  await once(child, 'spawn')

  for (const command of [
    'pkill electron',
    'killall node',
    'kill 0',
    'kill -9 -- -12',
    'kill 12 34',
    'taskkill.exe /IM electron.exe /F',
    'Get-Process electron | Stop-Process',
    'Stop-Process -Name electron',
  ]) assert.ok(denied(runHook('PowerShell', { command })), command)

  assert.deepEqual(runHook('Bash', { command: 'kill -l' }), {})
  for (const command of [
    'kill -TERM ' + child.pid,
    'taskkill /PID ' + child.pid + ' /F',
    'Stop-Process -Id ' + child.pid,
  ]) assert.deepEqual(runHook('PowerShell', { command }), {}, command)
  assert.equal(process.kill(child.pid, 0), true)
})

test('the shell hook recognizes direct writes while allowing reads and generation in temporary directories', () => {
  for (const command of [
    'sed -i "s/foo/bar/" pnpm-lock.yaml',
    'printf example >pnpm-lock.yaml',
    'tee vendor/codex-protocol/schema/fixture.json',
    'rm -r vendor',
    'cd vendor && Set-Content codex-protocol/schema/fixture.json sample',
    'cmd /c "del pnpm-lock.yaml"',
    'cp /tmp/fixture pnpm-lock.yaml',
    '(cd vendor && git status); rm pnpm-lock.yaml',
  ]) assert.ok(denied(runHook('Bash', { command })), command)

  for (const command of [
    'git diff -- pnpm-lock.yaml',
    'rg token vendor/codex-protocol',
    'sed -n 1p pnpm-lock.yaml',
    'cp pnpm-lock.yaml /tmp/lock-copy.yaml',
    'printf ">" pnpm-lock.yaml',
    'pnpm install --lockfile-only --frozen-lockfile --offline --ignore-scripts',
    'codex app-server generate-ts --out /tmp/protocol',
    'cd apps && touch pnpm-lock.yaml',
  ]) assert.deepEqual(runHook('Bash', { command }), {}, command)

  assert.ok(denied(runHook('run_shell_command', {
    command: 'touch codex-protocol/schema/fixture.json', dir_path: 'vendor',
  })))
  assert.ok(denied(runHook('Bash', { command: 'touch ../../pnpm-lock.yaml', workdir: 'apps/desktop' })))
})

test('Codex patch inspection includes the original and destination paths', () => {
  for (const command of [
    '*** Begin Patch\n*** Update File: pnpm-lock.yaml\n@@\n-old\n+new\n*** End Patch',
    '*** Begin Patch\n*** Update File: fixture.ts\n*** Move to: vendor/codex-protocol/ts/fixture.ts\n*** End Patch',
  ]) assert.ok(denied(runHook('apply_patch', { command })))
  assert.deepEqual(runHook('apply_patch', { command: '*** Add File: docs/fixture.md\n+pnpm-lock.yaml' }), {})
})

test('native file tools return the Claude and Gemini decision formats', () => {
  assert.ok(denied(runHook('Edit', { file_path: '../../pnpm-lock.yaml' }, 'PreToolUse', join(root, 'apps', 'desktop'))))
  assert.ok(denied(runHook('Write', { file_path: join(root, 'vendor', 'codex-protocol', 'ts', 'fixture.ts') })))
  const reply = runHook('replace', { file_path: 'vendor/codex-protocol/schema/fixture.json' }, 'BeforeTool')
  assert.equal(reply.decision, 'deny')
  assert.match(reply.reason, /pinned upstream CLI/)
  assert.deepEqual(runHook('write_file', { file_path: 'docs/fixture.md' }, 'BeforeTool'), {})
  assert.deepEqual(runHook('read_file', { file_path: 'pnpm-lock.yaml' }, 'BeforeTool'), {})
})

test('the Git pre-push hook permits new refs and fast-forwards and rejects existing ref rewrites', (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'qn-git-hook-'))
  t.after(() => rmSync(fixture, { recursive: true, force: true }))
  const local = join(fixture, 'local')
  const remote = join(fixture, 'remote.git')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(fixture, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const localGit = (...args) => git('-C', local, ...args)
  const remoteGit = (...args) => git('--git-dir', remote, ...args)

  git('init', '--bare', remote)
  git('init', '--initial-branch=test', local)
  localGit('config', 'core.hooksPath', join(root, '.githooks'))
  localGit('config', 'user.name', 'Hook Fixture')
  localGit('config', 'user.email', 'hook@example.invalid')
  localGit('remote', 'add', 'origin', remote)

  localGit('commit', '--allow-empty', '-m', 'first')
  const first = localGit('rev-parse', 'HEAD')
  localGit('tag', 'v-fixture')
  localGit('push', 'origin', 'test', 'v-fixture')
  localGit('commit', '--allow-empty', '-m', 'second')
  const second = localGit('rev-parse', 'HEAD')
  localGit('push', 'origin', 'test')
  assert.equal(remoteGit('rev-parse', 'refs/heads/test'), second)

  function rejected(...args) {
    const result = spawnSync('git', ['-C', local, 'push', ...args], { encoding: 'utf8', env })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /Push blocked:/)
  }
  rejected('--force-with-lease', 'origin', first + ':refs/heads/test')
  rejected('origin', '+' + second + ':refs/tags/v-fixture')
  assert.equal(remoteGit('rev-parse', 'refs/heads/test'), second)
  assert.equal(remoteGit('rev-parse', 'refs/tags/v-fixture'), first)
})
