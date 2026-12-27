import fs from 'node:fs'
import path from 'node:path'

// 仅在一次性 HOME 配置测试模型。真实 CLI 和 Hub 联调用同一份环境白名单。
export function cliEnvironment(home, url, { readOnly = false } = {}) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('Expected loopback model')
  const state = path.join(home, 'state')
  const cwd = path.join(home, 'project')
  const codexHome = path.join(home, '.codex')
  const claudeConfigDir = path.join(home, '.claude')
  const pi = path.join(home, '.pi', 'agent')
  for (const dir of [state, cwd, codexHome, claudeConfigDir, pi]) fs.mkdirSync(dir, { recursive: true })
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, USER: 'fixture', USERNAME: 'fixture',
    TEMP: home, TMP: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    APPDATA: home, LOCALAPPDATA: home, SHELL: '/bin/sh', LANG: 'C.UTF-8', TERM: 'xterm-256color',
    CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeConfigDir, PI_CODING_AGENT_DIR: pi,
    ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false', DISABLE_AUTOUPDATER: '1', PI_SKIP_VERSION_CHECK: '1', PI_OFFLINE: '1',
    HTTP_PROXY: url, HTTPS_PROXY: url, NO_PROXY: '127.0.0.1,localhost',
  }
  for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR']) if (process.env[key]) env[key] = process.env[key]
  fs.writeFileSync(path.join(codexHome, 'config.toml'), `model = "gpt-5.4"
model_provider = "fixture"
${readOnly ? 'sandbox_mode = "read-only"\n' : ''}check_for_update_on_startup = false
[features]
plugins = false
daemon_auto_start = false
daemon_updates = false
in_app_updates = false
statsig_gates = false
apps = false
skill_mcp_dependency_install = false
[analytics]
enabled = false
[feedback]
enabled = false
[model_providers.fixture]
name = "Fixture"
base_url = "${url}/v1"
wire_api = "responses"
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`)
  fs.writeFileSync(path.join(pi, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: url + '/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'fixture' }],
  } } }))
  fs.writeFileSync(path.join(pi, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'fixture' }))
  return { env, state, cwd, codexHome, claudeConfigDir, pi }
}
