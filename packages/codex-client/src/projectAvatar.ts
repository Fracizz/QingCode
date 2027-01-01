/** Number of project icon colours: `--color-qn-project-1` to `--color-qn-project-9`, the same values on desktop and mobile. */
export const PROJECT_AVATAR_COLORS = 9

/** Picks a colour by project name, ignoring case, so a project looks the same on every host and client. */
export function projectAvatarSlot(name: string): number {
  let hash = 0
  for (const c of name.toLowerCase()) hash = (hash * 31 + c.codePointAt(0)!) | 0

  // The MurmurHash3 finalizer spreads the high and low bits before mapping to a colour.
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  const mixed = (hash ^ (hash >>> 16)) >>> 0
  return (mixed % PROJECT_AVATAR_COLORS) + 1
}

/**
 * Icon text for a project, in upper case. Names made of several words, split at separators or camel case, use the
 * initials of the first and last word (`QingCode` is QC). A single word uses its first and last letter or digit.
 * Full-width scripts such as Chinese keep the first character only, because two do not stay legible in an 18px icon.
 */
export function projectInitials(name: string): string {
  const words = name
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .match(/[\p{L}\p{N}]+/gu) ?? []
  const chars = words.length > 1 ? words.map((word) => Array.from(word)[0]!) : Array.from(words[0] ?? '')
  const first = chars[0] ?? Array.from(name)[0] ?? '?'
  const last = chars.length > 1 ? chars.at(-1)! : ''
  const wide = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
  return (wide.test(first + last) ? first : first + last).toUpperCase()
}
