export const OPEN_CODE_GO_PROVIDERS = ['opencode', 'opencode-go', 'opencode-go-zen'] as const
export type OpenCodeGoProvider = typeof OPEN_CODE_GO_PROVIDERS[number]

export function isOpenCodeGoProvider(value: unknown): value is OpenCodeGoProvider {
  return OPEN_CODE_GO_PROVIDERS.some((id) => value === id)
}

export type OpenCodeGoWindow = {
  period: 'rolling' | 'weekly' | 'monthly'
  usedPercent: number
  resetsAt: number | null
  limited: boolean
}

export type OpenCodeGoQuota =
  | { windows: OpenCodeGoWindow[] }
  | { error: 'auth' | 'forbidden' | 'unavailable' | 'unsupported' | 'empty' }
