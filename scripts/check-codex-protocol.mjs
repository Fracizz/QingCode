import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const vendor = fileURLToPath(new URL('../vendor/codex-protocol/', import.meta.url))
const version = readFileSync(join(vendor, 'CODEX_VERSION'), 'utf8').trim()
const codex = process.argv[2] ?? 'codex'
const installed = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim()
if (installed !== 'codex-cli ' + version) {
  console.error('Expected codex-cli ' + version + ', found ' + installed + '. Supply the pinned executable as the first argument.')
  process.exit(1)
}

function filesIn(directory) {
  return new Set(readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name))))
}

const read = (directory, file) => readFileSync(join(directory, file), 'utf8').replaceAll('\r\n', '\n')
const temporary = mkdtempSync(join(tmpdir(), 'qn-codex-protocol-'))
try {
  for (const [name, command] of [['ts', 'generate-ts'], ['schema', 'generate-json-schema']]) {
    const expected = join(temporary, name)
    const actual = join(vendor, name)
    execFileSync(codex, ['app-server', command, '--out', expected], { stdio: 'inherit' })
    const expectedFiles = filesIn(expected)
    const actualFiles = filesIn(actual)
    for (const file of new Set([...expectedFiles, ...actualFiles])) {
      if (!expectedFiles.has(file) || !actualFiles.has(file) || read(expected, file) !== read(actual, file)) {
        console.error('Protocol snapshot differs: ' + join(name, file))
        process.exitCode = 1
      }
    }
  }
  if (!process.exitCode) console.log('Protocol snapshot matches codex-cli ' + version + '.')
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
