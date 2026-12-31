import { expect, it } from 'vitest'
import { hubSignIn } from './hubSignIn'

it('never guesses a server for a bare username or sends an empty password', () => {
  expect(hubSignIn('alice', 'password', '')).toMatchObject({ code: '', needsServer: true })
  expect(hubSignIn('alice', ' ', 'preset').code).toBe('')
  expect(hubSignIn(' alice ', 'password', 'preset').code).toBe('alice@preset:password')
})

it('preserves an explicit server and legacy credentials even on configured builds', () => {
  expect(hubSignIn('alice@other', 'password', 'preset').code).toBe('alice@other:password')
  for (const code of ['alice@other:password', 'qnhub://login?x', 'qnacct1-abc']) {
    expect(hubSignIn(code, 'ignored', 'preset')).toMatchObject({ code, legacy: true })
  }
})
