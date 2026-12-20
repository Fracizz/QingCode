import type { ItemView } from '@qn/codex-client'
import { describe, expect, it } from 'vitest'
import { commandActivity } from './commandActivity'
import { turnDelivery } from './turnDeliveryModel'

type Command = Extract<ItemView, { kind: 'command' }>
const run = (command: string, exitCode: number | null = 0, extra: Partial<Command> = {}): Command =>
  ({ kind: 'command', id: command, command, output: '', status: exitCode ? 'failed' : 'completed', exitCode, ...extra })
/** Codex 的命令带有 shell 外壳，内部单引号按 shlex 规则转义。 */
const codex = (script: string) => `/bin/bash -lc '${script.replaceAll("'", `'"'"'`)}'`
const checks = (item: Command) => commandActivity(item, '/repo').checks.map(({ label, cwd, status }) => [label, cwd, status])
const written = (item: Command) => commandActivity(item, '/repo').written

const edit = `B=api/app; python - <<'PY'
from pathlib import Path
p=Path('web/a.ts')
p.write_text(p.read_text().replace("it's", 'x'))
PY
sed -i "s/a;b/c/" $B/models.py
cat > $B/new.py <<'EOF'
print('> fake.txt')
EOF`
const verify = 'cd web && NODE_OPTIONS=--max-old-space-size=12288 pnpm typecheck >/tmp/ts.log 2>&1; result=$?; tail -5 /tmp/ts.log; exit $result'

it.each([['Codex', codex], ['Claude 与 pi', (script: string) => script]] as const)('%s 只用命令改文件和验证时仍有交付内容', (_, wrap) => {
  const items = [run(wrap(edit)), run(wrap(verify))]
  const delivery = turnDelivery({ items, status: 'idle', activeTurnId: null,
    turns: [{ id: 'turn', startedAtMs: null, durationMs: null, itemIds: items.map(({ id }) => id) }] }, '/repo')
  expect(delivery.files.map(({ path }) => path)).toEqual(['/repo/api/app/new.py', '/repo/api/app/models.py', '/repo/web/a.ts'])
  expect(delivery.checks.map(({ label, status }) => [label, status])).toEqual([['pnpm typecheck', 'passed']])
})

describe('验证结果', () => {
  it('按退出码归属到对应验证', () => {
    expect(checks(run(verify, 2))).toEqual([['pnpm typecheck', '/repo/web', 'failed']])
    expect(checks(run('cd api && uv run pytest -q', 1))).toEqual([['uv run pytest -q', '/repo/api', 'failed']])
    expect(checks(run('git status; npx tsc --noEmit'))).toEqual([['npx tsc --noEmit', '/repo', 'passed']])
    expect(checks(run('set -e\npnpm lint\npnpm test')).map(([, , status]) => status)).toEqual(['passed', 'passed'])
    expect(checks(run('set -o pipefail; pnpm test 2>&1 | tail -5', 1))[0]?.[2]).toBe('failed')
  })

  it.each([
    'pnpm test | tail -5', 'pnpm test || true', 'pnpm test; git status', 'pnpm test &', 'pnpm test; exit 0',
    'pnpm test; r=$?; pnpm build; r=1; exit $r',
  ])('退出码不能说明结果时不判定通过：%s', (command) => {
    expect(checks(run(command))[0]?.[2]).toBeNull()
  })

  it('前面的命令可能失败时，不把失败算到验证上', () => {
    expect(checks(run('git diff --check && pnpm test', 1))[0]?.[2]).toBeNull()
  })

  it('目录无法确定，或只是文字和文件内容时不算验证', () => {
    expect(checks(run('cd "$(mktemp -d)" && pnpm test'))).toEqual([])
    expect(checks(run("echo 'a && pnpm test'\ncat > a.sh <<'EOF'\npnpm test\nEOF"))).toEqual([])
    expect(checks(run('if true; then pnpm test; fi'))).toEqual([])
    expect(checks(run("echo 'unclosed; pnpm test"))).toEqual([])
  })

  it('一串验证失败时合并显示，之后逐项重跑成功则不再显示', () => {
    const delivery = (items: Command[]) => turnDelivery({ items, status: 'idle', activeTurnId: null,
      turns: [{ id: 'turn', startedAtMs: null, durationMs: null, itemIds: items.map(({ id }) => id) }] }, '/repo')
      .checks.map(({ label, status }) => [label, status])
    const failed = run('pnpm lint && pnpm test', 1)
    expect(delivery([run('pnpm test'), failed])).toEqual([['pnpm lint && pnpm test', 'failed']])
    expect(delivery([failed, run('pnpm lint'), run('pnpm test')])).toEqual([['pnpm test', 'passed'], ['pnpm lint', 'passed']])
  })
})

describe('写入的文件', () => {
  it('识别常见写入方式和内联脚本', () => {
    expect(written(run("sed -i -e 's/a/b/' -e 's/c/d/' a.ts b.ts"))).toEqual(['/repo/a.ts', '/repo/b.ts'])
    expect(written(run('cd docs && echo hi >> a.md; printf x | tee -a b.md'))).toEqual(['/repo/docs/a.md', '/repo/docs/b.md'])
    expect(written(run(`python3 - <<'PY'
from pathlib import Path
def edit(path, old, new):
    p = Path(path)
    p.write_text(p.read_text().replace(old, new))
base = Path('src')
q = base / 'joined.ts'
q.write_text('')
open('read.ts').read()
open('opened.ts', 'w').write('')
edit('helper.ts', 'a', 'b')
PY`)).sort()).toEqual(['/repo/helper.ts', '/repo/opened.ts', '/repo/src/joined.ts'])
    expect(written(run(`node -e "require('fs').writeFileSync('out.json', '{}')"`))).toEqual(['/repo/out.json'])
    expect(written(run(`cat > /tmp/edit.py <<'PY'\nopen('a.ts', 'w')\nPY\npython /tmp/edit.py`))).toEqual(['/repo/a.ts'])
  })

  it('跳过临时文件、项目外文件和无法确定的路径', () => {
    expect(written(run('pnpm test > /tmp/a.log 2>&1; ls >/dev/null; echo x > /etc/a; echo x > ../b; echo x > $NAME.ts; sed -i s/a/b/ *.ts'))).toEqual([])
    expect(written(run("sed -n 1,5p a.ts; grep '>' b.ts; echo 'a > c.ts'"))).toEqual([])
    expect(written(run(`python - <<'PY'\nfrom pathlib import Path\np = Path('a.ts')\np = root / f'{name}.ts'\np.write_text('')\nPY`))).toEqual([])
    expect(written(run(`python - <<'PY'\nimport os\nos.chdir('sub')\nopen('a.ts', 'w')\nPY`))).toEqual([])
    expect(written(run('echo x > tmp.py; python tmp.py; rm tmp.py'))).toEqual([])
  })

  it('命令失败时只保留失败语句之前的写入，没有结果时不列出', () => {
    expect(written(run('echo x > a.ts\necho y > b.ts && pnpm test', 1))).toEqual(['/repo/a.ts'])
    expect(written(run('test -f c.ts || echo x > a.ts'))).toEqual([])
    expect(written(run('echo x > a.ts', null, { status: 'inProgress' }))).toEqual([])
  })

  it('Windows 上识别 PowerShell 写入', () => {
    const item = run(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Set-Content -Path src\\a.ts -Value 1; pnpm test"`, 0, { cwd: 'D:\\repo' })
    const activity = commandActivity(item, 'D:\\repo')
    expect(activity.written).toEqual(['D:\\repo\\src\\a.ts'])
    expect(activity.checks.map(({ status }) => status)).toEqual(['passed'])
  })
})

it('删除的临时文件不出现在整轮结果里，CLI 已记录改动时以记录为准', () => {
  const items = [run('echo x > probe.py'), run('rm probe.py'),
    run('echo x > guessed.ts', 0, { fileChanges: [{ path: '/repo/recorded.ts', kind: 'update' }] })]
  expect(turnDelivery({ items, status: 'idle', activeTurnId: null,
    turns: [{ id: 'turn', startedAtMs: null, durationMs: null, itemIds: items.map(({ id }) => id) }] }, '/repo').files)
    .toEqual([{ path: '/repo/recorded.ts', kind: 'update', changes: 1 }])
})
