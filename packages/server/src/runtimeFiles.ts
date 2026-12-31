import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { copyConPty, type GoodServer } from './serverFallback'

export const SESSION_ABI = 1

export function sessionBundle(stateDir: string, version: string, sha256: string): string {
  const release = version.split('+')[0]!
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(release) || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Invalid session bundle')
  }
  return path.join(stateDir, 'bin', release + '-' + sha256.slice(0, 12), 'qn-server.cjs')
}

export function pinBundle(stateDir: string, self: GoodServer) {
  const bytes = fs.readFileSync(self.script)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const script = sessionBundle(stateDir, self.version, sha256)
  if (script !== self.script) {
    const dir = path.dirname(script)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = script + '.' + randomUUID() + '.tmp'
    try {
      fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 })
      fs.renameSync(tmp, script)
      copyConPty(self.script, dir)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }
  return { sha256, script }
}

// Avoid locking the installer-owned Windows executable for the lifetime of
// the daemon. Electron's Node mode needs the runtime files, not app.asar.
export function pinWindowsProgram(stateDir: string, program: string, electron: string) {
  const dir = path.join(stateDir, 'electron', electron + '-' + process.arch)
  const pinned = path.join(dir, 'qn-node.exe')
  if (fs.existsSync(pinned)) return pinned
  const source = path.dirname(program)
  const temp = dir + '.' + randomUUID() + '.tmp'
  fs.mkdirSync(temp, { recursive: true })
  try {
    fs.copyFileSync(program, path.join(temp, 'qn-node.exe'))
    for (const file of fs.readdirSync(source)) {
      if (/\.(dll|bin|dat)$/i.test(file)) fs.copyFileSync(path.join(source, file), path.join(temp, file))
    }
    const probe = spawnSync(path.join(temp, 'qn-node.exe'), ['-e', 'process.stdout.write(process.version)'], {
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    })
    if (probe.status !== 0 || probe.stdout !== process.version) throw new Error('Electron Node mode unavailable')
    fs.renameSync(temp, dir)
  } catch (error) {
    if (!fs.existsSync(pinned)) throw error
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
  return pinned
}
