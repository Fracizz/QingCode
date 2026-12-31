import { createReadStream } from 'node:fs'
import { asRecord, scalarText, type Json } from '../agentV2'
import { splitLines } from '../workspace/fs/searchLogic'

/**
 * The SDK history API returns compact summaries without the token counts, which only the session file has.
 * Copies the metadata of the preceding boundary onto each summary. Any read failure leaves the messages unchanged.
 */
export async function withCompactionTokens(messages: unknown[], file: string | undefined): Promise<unknown[]> {
  if (!file || !messages.some((message) => asRecord(message)?.isCompactSummary === true)) return messages
  const metadata = new Map<string, Json>()
  try {
    let boundary: Json | null = null
    for await (const line of splitLines(createReadStream(file, 'utf8'))) {
      if (!line.includes('"compact_boundary"') && !line.includes('"isCompactSummary"')) continue
      let row: Json | null
      try {
        row = asRecord(JSON.parse(line))
      } catch {
        continue
      }
      if (row?.type === 'system' && row.subtype === 'compact_boundary') boundary = asRecord(row.compactMetadata)
      else if (row?.isCompactSummary === true && boundary) {
        metadata.set(scalarText(row.uuid), boundary)
        boundary = null
      }
    }
  } catch {
    return messages
  }
  return messages.map((message) => {
    const row = asRecord(message)
    const compactMetadata = row?.isCompactSummary === true ? metadata.get(scalarText(row.uuid)) : undefined
    return compactMetadata ? { ...row, compactMetadata } : message
  })
}
