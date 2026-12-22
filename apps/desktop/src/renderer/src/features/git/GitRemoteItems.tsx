import type { GitRemoteAddress } from '@qn/protocol'
import { MenuItem } from '../../components/primitives'
import { copyGitRemote } from './projectRemotes'

/** 每个远端地址一项。同一远端配置了多个地址时分别列出。 */
export function GitRemoteItems({ remotes }: { remotes: readonly GitRemoteAddress[] }) {
  return remotes.map(({ name, url }) => (
    <MenuItem key={JSON.stringify([name, url])} onSelect={() => void copyGitRemote(url)}>
      <span className="block truncate font-medium">{name}</span>
      <span className="block whitespace-normal break-all text-ui-xs text-qn-muted">{url}</span>
    </MenuItem>
  ))
}
