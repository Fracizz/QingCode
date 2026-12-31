import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { pinBundle, pinWindowsProgram, sessionBundle } from './runtimeFiles'
import { loadSessionRuntime } from './sessionRuntime'

const dirs: string[] = []
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-pin-'))
  dirs.push(root)
  const source = path.join(root, 'install')
  fs.mkdirSync(source)
  const script = path.join(source, 'qn-server.cjs')
  return { root, source, script, version: '1.0.0-beta.1+abc', program: process.execPath }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

it('retains the original script and ConPTY after replacing the installed files', () => {
  const self = fixture()
  fs.writeFileSync(self.script, 'original')
  fs.mkdirSync(path.join(self.source, 'conpty'))
  fs.writeFileSync(path.join(self.source, 'conpty', 'host.exe'), 'pty')
  const original = pinBundle(self.root, self)
  fs.writeFileSync(self.script, 'updated')
  expect(pinBundle(self.root, self).script).not.toBe(original.script)
  fs.rmSync(self.source, { recursive: true })
  expect(fs.readFileSync(original.script, 'utf8')).toBe('original')
  expect(fs.readFileSync(path.join(path.dirname(original.script), 'conpty', 'host.exe'), 'utf8')).toBe('pty')
  expect(() => sessionBundle(self.root, '../elsewhere', original.sha256)).toThrow('Invalid session bundle')
})

it('rejects older ABI and modified scripts before evaluating the entry point', () => {
  const self = fixture()
  const script = "throw Error('unexpected execution')"
  fs.writeFileSync(self.script, script)
  const old = pinBundle(self.root, self)
  expect(() => loadSessionRuntime(self.root, self, old.sha256)).toThrow('Incompatible session bundle')
  fs.writeFileSync(old.script, '/* qn-session-abi=1 */\n' + script)
  expect(() => loadSessionRuntime(self.root, self, old.sha256)).toThrow('Incompatible session bundle')
})

it.skipIf(process.platform === 'win32')('publishes only a probed runtime and reuses it after install removal', () => {
  const { root, source, script } = fixture()
  fs.writeFileSync(script, '#!/bin/sh\nexit 1', { mode: 0o755 })
  expect(() => pinWindowsProgram(root, script, '1')).toThrow('Electron Node mode unavailable')
  fs.writeFileSync(script, '#!/bin/sh\nprintf ' + process.version)
  fs.writeFileSync(path.join(source, 'runtime.dll'), 'library')
  const pinned = pinWindowsProgram(root, script, '1')
  fs.rmSync(source, { recursive: true })
  expect(pinWindowsProgram(root, script, '1')).toBe(pinned)
  expect(fs.readFileSync(path.join(path.dirname(pinned), 'runtime.dll'), 'utf8')).toBe('library')
})
