import { expect, it } from 'vitest'
import { ClaudeProcess } from './process'

function start(script: string): ClaudeProcess {
  return ClaudeProcess.spawn({ command: process.execPath, args: ['-e', script], env: process.env, signal: new AbortController().signal }, () => {})
}

const ready = (cli: ClaudeProcess) => new Promise((resolve) => { cli.child.stdout!.once('data', resolve) })

it('CLI 忽略 stdin 关闭和 SIGTERM 时，强制结束并确认退出', async () => {
  const cli = start(`process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('ready')`)
  await ready(cli)
  cli.child.stdin!.end()
  await cli.stop(50)
  expect(cli.exited).toBe(true)
  expect(() => process.kill(cli.child.pid!, 0)).toThrow()
})

it('CLI 在等待时间内自行退出时不强制结束', async () => {
  const cli = start(`process.stdin.resume().on('end', () => process.exit(0)); console.log('ready')`)
  await ready(cli)
  cli.child.stdin!.end()
  await cli.stop(5_000)
  expect(cli.child.exitCode).toBe(0)
})

it('退出错误补上 stderr，其他错误保持原样', async () => {
  const cli = start(`process.stderr.write('No conversation found\\n', () => process.exit(1))`)
  await new Promise((resolve) => { cli.child.once('exit', resolve) })
  expect(await cli.describeError('Claude Code process exited with code 1')).toBe('Claude Code process exited with code 1. stderr: No conversation found')
  expect(await cli.describeError('Query closed')).toBe('Query closed')
})
