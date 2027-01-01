/**
 * 项目首字母头像的配色槽位（对应 `--color-qn-avatar-N`，N 从 1 开始）。
 * 3 号与 7 号同为橙棕色、肉眼难分，项目头像只用其中一个（7 号仅留给子代理头像），
 * 其余 11 个色相互相拉开，降低不同项目撞色的概率。
 */
export const PROJECT_AVATAR_SLOTS = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12] as const

/** 按项目名取色：忽略大小写，同名项目（如不同主机上的同一项目）在电脑和手机上槽位一致。手机版的 4、8、11 号另有色值。 */
export function projectAvatarSlot(name: string): number {
  let hash = 0
  for (const c of name.toLowerCase()) hash = (hash * 31 + c.codePointAt(0)!) | 0

  // 用 MurmurHash3 的最终混合步骤打散哈希的高低位，再映射到配色槽位。
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  const mixed = (hash ^ (hash >>> 16)) >>> 0
  return PROJECT_AVATAR_SLOTS[mixed % PROJECT_AVATAR_SLOTS.length]!
}
