/**
 * 本端实现的 hello/welcome 协议号。只在破坏性变更时升：删除方法、新增必填参数、改变字段含义、
 * 分帧或鉴权变化。新增方法、可选字段和可忽略的事件属于追加，不升。
 * 两端不要求版本相同，兼容范围见下面两个下限，协商规则见 protocolCompat.ts。
 */
export const PROTOCOL_VERSION = 1

/** Server 仍能服务的最低客户端协议号；抬高即拒绝更旧的客户端。 */
export const MIN_CLIENT_PROTOCOL = 1

/** 客户端仍能使用的最低 Server 协议号；抬高即拒绝更旧的 Server。 */
export const MIN_SERVER_PROTOCOL = 1

/** 帧长度上限；超限属于协议错误，不能再继续等后续字节。 */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024
