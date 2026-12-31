import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { SESSION_ABI, sessionBundle } from './runtimeFiles'
import type { AgentKind } from '@qn/protocol'
import type { AgentHost, AgentHostHub } from './agentHost'
import { ClaudeAgentsSkills } from './claude/agentsSkills'
import { createClaudeHost } from './claude/bridge'
import { CodexHost } from './codexHost'
import { createPiHost } from './pi/host'
import { createDefaultResolver } from './terminal/posix'
import { BUILD_INFO } from './version'
import type { BuildInfo } from './versionOrder'

// This ABI includes the agent hub, replay stream, workspace callbacks and PTY
// interfaces. Bump it before changing any of those contracts incompatibly.
type HostOptions = NonNullable<ConstructorParameters<typeof CodexHost>[1]>

export const sessionRuntime = {
  abi: SESSION_ABI,
  build: BUILD_INFO,
  createDefaultResolver,
  create(agent: AgentKind, hub: AgentHostHub, options: HostOptions): AgentHost {
    if (agent === 'codex') return new CodexHost(hub, options)
    if (agent === 'pi') return createPiHost(hub, options)
    return createClaudeHost(hub, { ...options, agentsSkills: new ClaudeAgentsSkills() })
  },
}

// No caller-selectable path. Both the SSH installer and signed updater use
// the immutable bin/<release>-<digest> layout.
export function loadSessionRuntime(stateDir: string, build: BuildInfo, sha256: string) {
  const script = sessionBundle(stateDir, build.version, sha256)
  const bytes = readFileSync(script)
  if (createHash('sha256').update(bytes).digest('hex') !== sha256 ||
      !bytes.subarray(0, 256).toString().includes('qn-session-abi=' + SESSION_ABI + ' ')) {
    throw new Error('Incompatible session bundle')
  }
  const load = createRequire(script)
  const runtime = load(script).sessionRuntime as typeof sessionRuntime | undefined
  if (runtime?.abi !== SESSION_ABI || runtime.build.version !== build.version || runtime.build.builtAt !== build.builtAt ||
      typeof runtime.create !== 'function' || typeof runtime.createDefaultResolver !== 'function') {
    throw new Error('Session bundle version mismatch')
  }
  return runtime
}
