/**
 * 项目首字母头像的配色槽位（对应 `--color-qn-avatar-N`，N 从 1 开始）。
 * 3 号与 7 号同为橙棕色、肉眼难分，项目头像只用其中一个（7 号仅留给子代理头像），
 * 其余 11 个色相互相拉开，降低不同项目撞色的概率。
 */
export const PROJECT_AVATAR_SLOTS = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12] as const

/** 按项目名取色：忽略大小写，同名项目（如不同主机上的同一项目）在电脑和手机上颜色一致。 */
export function projectAvatarSlot(name: string): number {
  let hash = 0
  for (const c of name.toLowerCase()) hash = (hash * 31 + c.codePointAt(0)!) | 0
  return PROJECT_AVATAR_SLOTS[Math.abs(hash) % PROJECT_AVATAR_SLOTS.length]!
}
