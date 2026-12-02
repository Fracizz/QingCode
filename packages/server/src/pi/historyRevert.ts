import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { quoteCmdToken } from '../codexHost'

export const PI_REVERT_COMMAND = 'qingcode-revert-to-message'

/** pi RPC 调用官方扩展命令，扩展只导航当前会话并保存叶子位置。 */
export function piRevertArgs(stateDir: string, shell: boolean): string[] {
  const dir = path.resolve(stateDir, 'pi')
  const file = path.join(dir, 'history-revert.mjs')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(file, `export default function (pi) {
  pi.registerCommand('${PI_REVERT_COMMAND}', {
    handler: async (entryId, ctx) => {
      if (!/^[a-f0-9-]+$/i.test(entryId)) throw new Error('Invalid session entry');
      const entry = ctx.sessionManager.getEntry(entryId);
      if (entry?.type !== 'message' || entry.message.role !== 'user') throw new Error('Expected a user message');
      if (ctx.sessionManager.getLeafId() === entryId) pi.appendEntry('${PI_REVERT_COMMAND}');
      const result = await ctx.navigateTree(entryId, { summarize: false });
      if (!result.cancelled) pi.appendEntry('${PI_REVERT_COMMAND}', { entryId });
    },
  });
}
`, { mode: 0o600 })
  return ['--extension', shell ? quoteCmdToken(file) : file]
}
