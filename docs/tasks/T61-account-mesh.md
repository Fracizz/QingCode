# T61 账户互联：机器各自接入 Hub，手机直达任意项目

同一账户下的多台电脑、SSH 主机和手机互相可达。手机进入某台机器上的项目时直接连接那台机器，不要求任何电脑开机。本卡取代 [MVP §9.1](../mvp.md)「手机只连电脑」的限制，原有的经电脑访问方式保留，用于兜底不能访问外网的 SSH 主机。

## 1. 术语与原则

- **节点**：一台机器上的 daemon，加上由它拉起的「节点网关」子进程。每个节点有自己的 TLS 证书，证书指纹就是它的身份。
- **成员**：账户里的节点、手机或电脑客户端。
- **账户密钥**：ECDSA P-256。由第一台电脑生成，加入账户的每台电脑都会取得一份，存在各自的系统安全存储中。电脑地位相同，都能增减设备、导出恢复码。手机和单独加入的服务器没有这把密钥。
- **成员名单**：一组由账户密钥签名的声明。各节点自行验证签名。携带者无需可信，任何成员都可以转交。
- Hub 只负责转发和在线状态，服务端程序和接口不改。Hub 返回的设备列表、指纹不作为信任依据。
- 账户只管访问权限。不读取、不同步任何 Agent 凭据，各机器仍由用户在官方程序中分别登录。
- 不做 P2P 打洞。局域网能直连就直连，否则走 Hub。

已知限制：移除一台电脑不能收回它已掌握的账户密钥，电脑丢失时须新建账户，界面在移除时提示。离线节点在下次被任一已更新成员联系到时才得知撤销。手机网页版受同源限制，不支持账户。Windows 和 macOS 的自启在用户登录后生效。

## 2. 签名与声明

`packages/protocol/src/account.ts` 只放类型、解析和纯逻辑，不依赖 node 内置模块，供手机共用。Node 侧签名在 `packages/server/src/account/crypto.ts`。

- 公钥：SPKI DER 的 base64url。签名：`SHA256withECDSA`，DER 编码的 base64url。签名对象是 UTF-8 字符串原文，不做 JSON 规范化。
- `accountId` = 账户公钥 SPKI DER 的 SHA-256 十六进制前 32 位。
- 成员 id：32 位小写十六进制随机数。保留 id `root`，表示直接用账户密钥登录。

```ts
export type AccountStatement = { payload: string; sig: string }
export type AccountRoute = { host: string; port: number }
export type AccountMemberKind = 'node' | 'phone' | 'desktop'
export type AccountMember = {
  id: string
  kind: AccountMemberKind
  name: string
  nameSource?: 'manual' | { sshDesktopId: string }
  /** 单调递增，同一 id 取最大值。使用毫秒时间戳，并保证大于该成员上一条声明 */
  seq: number
  addedAt: number
  /** phone / desktop：登录用公钥 */
  publicKey?: string
  /** node：证书 DER 的 SHA-256，小写十六进制 */
  fingerprint?: string
  /** node：Hub 上的访问地址，host 形如 <设备 id>.<IPv4>.qnhub.invalid 或域名 */
  routes?: AccountRoute[]
  platform?: string
  /** node：哪个 desktop 成员的本机节点，用于界面归类 */
  desktopId?: string
}
/** payload 解析后的内容 */
export type AccountStatementBody =
  | { v: 1; account: string; type: 'member'; member: AccountMember }
  | { v: 1; account: string; type: 'revoke'; id: string; seq: number }
export type AccountRoster = { members: AccountMember[]; revoked: string[] }

export function parseStatementBody(payload: string): AccountStatementBody | null
/** 只接受 verify 通过且 account 匹配的声明；同一 id 一旦撤销永久失效；返回去重后的声明（每个 id 至多一条 member 和一条 revoke）与名单 */
export function mergeStatements(accountId: string, lists: readonly (readonly AccountStatement[])[], verify: (s: AccountStatement) => boolean): { statements: AccountStatement[]; roster: AccountRoster }
export const ACCOUNT_LOGIN_PREFIX = 'qn-account-login-v1\n'
export function accountLoginMessage(input: { accountId: string; fingerprint: string; memberId: string; nonce: string }): string // PREFIX + 四项用 \n 连接
export const ACCOUNT_LINK_PREFIX = 'qingcode-next://account?'
export type AccountInvite = { host: string; port: number; fp: string; name: string; code: string; lan?: string }
export function encodeAccountInvite(invite: AccountInvite): string // v=1&host&port&fp&name&code[&lan]
export function parseAccountInvite(text: string): AccountInvite | null // 从任意文本中提取
export const ACCOUNT_RECOVERY_PREFIX = 'qnacct1-'
```

上限：声明最多 512 条，单条 payload 4 KiB，超出时拒绝。所有来自网络的字段都要校验类型和长度。

## 3. 节点网关（无界面子进程）

`qn-server.cjs node [--state-dir D]`，由 daemon 拉起并看护。存在 `<stateDir>/node/config.json` 且 `enabled` 时启动，崩溃后指数退避重启（1 秒到 60 秒）。daemon 退出或 IPC 断开时它退出。节点启用期间 daemon 不空闲退出。

- 复用 `apps/desktop/src/backend/mobile` 的网关、事件流、队列、回执、终端和 `HubClient`，入口放在 `apps/desktop/src/backend/node/`。由 `packages/server/build.mjs` 一起打进 `qn-server.cjs`。它只有一个目标 `{id:'local', kind:'local', name:<机器名>}`，经本机 IPC（主 token）连接 daemon。不得引入 `ssh2`、Electron 和 React。daemon 主流程不加载它。
- 监听一个 TLS 端口，证书复用 `<stateDir>/tls`（与直连同一份）。优先 `0.0.0.0:47391`，被占用时换空闲端口并记住。Hub 转来的流接到仅回环的同类监听，来源标记为 `hub`，失败计数和限速不能把所有 Hub 来访者算成同一个 `127.0.0.1`。
- ALPN：`qn-direct` 的连接在 TLS 终止后原样转接到 daemon IPC，其他（含未带 ALPN）走 HTTPS 网关。节点 TLS 设置 `ALPNProtocols` 时必须同时包含 `http/1.1` 和 `qn-direct`，否则安卓客户端会被 `no_application_protocol` 拒绝。
- 节点网关不提供 `/pair`，没有配对密码，不提供手机网页、工作台和 Web Push。
- 目标机 Node 最低版本沿用现有要求，构建目标 `node18`。`AbortSignal.any` 等新接口需确认可用或自行实现。

HTTP 接口（JSON，错误为非 2xx 和 `{"error":{"code","message"}}`，与现有网关一致）：

| 路径 | 说明 |
| --- | --- |
| `GET /probe` | 现有返回值，另加 `account: accountId`、`memberId` |
| `POST /account/enroll` | `{code, kind:'phone'\|'desktop', name, publicKey, node?:{fingerprint,name,platform}}` → `{accountPublicKey, memberId, statements, node?:{memberId, hub:{host,port,fingerprint}, device:{id,host,port}, secret}, accountPrivateKey?}`。只在装有桌面版的电脑上可用，转交给桌面处理，其他节点返回 `forbidden`。`accountPrivateKey` 只发给 `kind: 'desktop'` |
| `POST /account/request` | 申请加入，见 §5.1。`{kind:'open', member, name, publicKey, node?, commit, proof}` → `{id, name, nonce, accountPublicKey}`；`{kind:'reveal', id, nonce}` 与 `{kind:'cancel', id}` → `{ok}`。同样转交给桌面处理 |
| `POST /account/key` | Bearer，请求体为空。→ `{accountPrivateKey}`。早先没有取得账户密钥的电脑用它补领，网关、daemon 和桌面都要核对该成员是名单里的 desktop，否则返回 `forbidden` |
| `POST /account/challenge` | `{memberId}` → `{nonce}`，60 秒内单次有效，未使用的数量有上限 |
| `POST /account/login` | `{memberId, nonce, signature, statements?}` → `{token, desktopName, memberId, accountPublicKey, statements, lan, directToken?}`。先合并携带的声明再查成员，因此新手机可以自证。`memberId` 是节点自己的 id，`lan` 是本机私网 `IPv4:端口` 列表。`directToken` 只发给 desktop 和 `root` |
| `POST /account/roster` | Bearer。`{statements}` → `{statements, lan, links?}`。`lan` 与 login 的同义，手机令牌长期有效，靠它刷新局域网地址。`links` 同 `NodeStatus.links`，供桌面关系图使用 |

- `/account/*` 的错误码固定如下，客户端按码处理：
  - 401 `account_revoked`：成员已撤销或不在名单里（login、challenge）。challenge 只能拒绝已撤销的 id，不在名单里的新成员要到 login 合并完自带声明后才能判定。
  - 401 `account_denied`：签名或 nonce 无效。
  - `invalid_code`：加入码错误、过期或已用。
  - `forbidden`：这台机器没有桌面版，或该成员不能领取账户密钥。
  - `unavailable`：桌面未在线处理加入请求。
  - `pending`（409）、`denied`（403）：只用于申请加入，表示电脑还没处理或已拒绝。
  - Bearer 失效沿用现有的 401 `unauthorized`。
- 登录签名原文为 `accountLoginMessage`，其中 `fingerprint` 是节点自己的证书指纹，防止签名被转到别的节点使用。
- 登录成功后写入现有 `DeviceStore`，设备 id 固定为成员 id，重新登录只换 token，待发队列和操作回执因此保持连续。
- 名单更新后，对已撤销的成员立即撤销 `DeviceStore` 记录、断开事件流，并删除对应直连授权。节点发现自己被撤销时停止节点网关并把 `enabled` 置为 false。

## 4. daemon RPC

除特别注明外，只允许 `ipc` 来源（本机与 SSH），直连会话返回 `forbidden`。

```ts
'node.prepare': params void → { fingerprint: string; hostname: string; platform: string }
'node.enable': { accountPublicKey: string; memberId: string; name: string; hub: { host: string; port: number; fingerprint: string }; device: { id: string; host: string; port: number }; secret: string; statements: AccountStatement[]; autostart: boolean } → NodeStatus
'node.disable': void → NodeStatus           // 停止网关、移除自启、删除配置与名单
'node.status': void → NodeStatus            // 直连会话也可调用，此时不返回 error 细节
'node.autostart': { enabled: boolean } → NodeStatus
'node.roster.merge': { statements: AccountStatement[] } → { statements: AccountStatement[] }
'node.prefs.put': { settings: unknown } → { ok: true }   // 桌面为此目标筛选后的设置，目标 id 已改写为 local
'node.projects.list': void | { knownPaths: string[] } → { projects: NodeProject[]; removedByMobile?: string[] }
'node.projects.manage': { id: string; path: string; action: 'hide' | 'remove' } → { ok: true } // 仅 IPC
'node.projects.apply': { ops: NodeProjectOp[] } → { projects: NodeProject[] } // 直连会话可用，但忽略其 trusted
'node.enroll.listen': void → { ok: true }   // 桌面声明由自己处理加入请求
'node.enroll.reply': { id: string; ok: boolean; result?: unknown; error?: { code: string; message: string } } → { ok: true }

export type NodeStatus = {
  enabled: boolean; running: boolean
  hub: 'disabled' | 'connecting' | 'online' | 'offline' | 'revoked'
  accountId?: string; memberId?: string; name?: string; fingerprint?: string
  autostart: boolean; autostartSupported: boolean; lan: string[]; error?: string
  links?: { memberId: string; via?: 'lan' | 'hub' }[]   // 正连着这台机器的手机和电脑
}
export type NodeProject = { id: string; path: string; name: string; trusted: boolean; hidden?: boolean; group?: boolean; groupPath?: string; extraDirs?: string[]; lastOpenedAt: number }
export type NodeProjectOp =
  | { op: 'upsert'; project: Omit<NodeProject, 'id'> }
  | { op: 'remove'; path: string }
```

事件：`node.status`（NodeStatus）、`node.projects.changed`（`{projects}`）、`node.enroll.request`（`{id, request}`，只发给声明过监听的 ipc 会话，30 秒无回复则失败）。

- 项目表是 daemon 的权威数据，存 `<stateDir>/node/projects.json`，按路径归一后去重，路径大小写规则与 `projectStore.ts` 的 `comparablePath` 一致。
- 节点网关通过 `projects.list` 读取项目表。手机确认信任选择后，经 `mobile.projects.add` 转到本机 IPC 的 `node.projects.add`。节点写入新项目的信任状态，同一目录重新添加时沿用原信任并恢复显示。`projects.save` 仍用于最近访问和旧手机添加。
- 手机网关的 `mobile.projects.manage` 按目标、项目 ID 和路径核对当前可见的项目。节点通过 `node.projects.manage` 隐藏、移除或确认信任已有项目。确认信任后更新同一记录，移除记录与项目表一起保存，重新添加同一目录后清除。所属电脑同步时按原快照核对移除记录，避免目录仍在时自动把项目加回来。直连会话只能核对传入的已知路径。
- 含 Hub 设备密钥的配置文件权限为 0600。日志不得出现密钥、token、签名、加入码。
- IPC 握手除主 token 外也接受直连授权 token。使用后者的会话按 `direct` 来源处理，沿用现有限制，供 `qn-direct` 转接使用。

### 开机自启

`node.enable` 且 `autostart` 为真时安装，`node.disable` 时移除，可单独开关。启动脚本 `<stateDir>/node/autostart.*` 在 daemon 每次启动时按当前程序路径重写，升级后不会失效。脚本执行 `ensure`。

- Linux：systemd 用户服务并尝试 `loginctl enable-linger`，没有 systemd 时用 crontab `@reboot`。macOS：LaunchAgent。Windows：`HKCU\...\Run` 加隐藏窗口的脚本。
- 不要求管理员权限。失败时不影响节点启用，原因写入 `NodeStatus.error`。

## 5. 桌面 backend

新增 `apps/desktop/src/backend/account/`。账户密钥和 desktop 成员私钥用 `SecretCipher`（`requireSecureStorage: true`）加密，存 `userData/account/`。

```ts
export type AccountMachine = {
  memberId: string; name: string; platform?: string
  /** 本机可用来管理它的连接 */
  targetId?: string
  local: boolean; online: boolean; autostart?: boolean; autostartSupported?: boolean
  addedAt: number; error?: string
}
export type AccountClient = { memberId: string; kind: 'phone' | 'desktop'; name: string; self: boolean; addedAt: number; pairings?: string[] } // pairings：与本机的配对 id
export type AccountStatus = {
  state: 'none' | 'pending' | 'ready' // pending：早先版本加入，还没取得账户密钥
  accountId?: string
  /** Hub 登录沿用现有 mobile.hubLogin */
  hubEndpoint?: string
  machines: AccountMachine[]
  clients: AccountClient[]
  /** 可以加入但尚未加入的连接 */
  candidates: { targetId: string; name: string; connected: boolean }[]
  /** 尚未收到最新名单的机器数 */
  pendingSync: number
  error?: string
}
'account.status': { live?: boolean } | void → AccountStatus        // live 表示关系图正在显示，会询问没有连接的机器
'account.create': { autostart?: boolean } → AccountStatus       // 需已登录 Hub。生成密钥，登记本机 desktop 成员，并把本机启用为节点
'account.autoCreate': { autostart?: boolean } → { result: 'created' | 'joined' | 'exists' | 'unverified' } // 登录 Hub 后调用
'account.join': { code: string; autostart?: boolean } → AccountStatus // 加入链接或恢复码。还没有账户密钥时只接受同一账户的恢复码，原地补上
'account.leave': void → AccountStatus                            // 停用本机节点，删除本机保存的密钥
'account.requestJoin': void → { peers: { name: string; code: string }[]; expiresAt: number } // 向在线的电脑申请加入
'account.confirmJoin': { autostart?: boolean } → AccountStatus     // 用户确认数字一致后调用，等对方允许
'account.cancelJoin': void
'account.answerJoin': { id: string; allow: boolean } → AccountStatus // 处理 AccountStatus.joinRequests 里的申请
'account.recoveryCode': void → { code: string }                  // 以下几项需要账户密钥
'account.invite': { renew?: boolean } → { link: string; rows: string[]; expiresAt: number } // 24 小时单次码，没用过的继续返回同一份
'account.addMachine': { targetId: string; autostart?: boolean } → AccountStatus
'account.removeMember': { memberId: string } → AccountStatus      // 签发撤销并在 Hub 撤销设备
'account.rename': { memberId: string; name: string } → AccountStatus // 同一台电脑的客户端和节点一起改名
'account.setAutostart': { targetId: string; enabled: boolean } → AccountStatus
事件 'account.changed': AccountStatus
事件 'account.ready': {}                                          // 账户可用，或设备增减、改名。手机网关和节点网关转给已连接的手机，手机随后重新读取名单
```

- **账户密钥**：随加入结果发给新电脑，核对与账户公钥成对后保存。传输走固定了节点指纹的 TLS，Hub 看不到内容。早先版本加入的电脑在连接就绪、名单同步后和每 5 分钟向其他电脑各尝试领取一次。
- **加入码**：加密保存在签发的电脑上，重启后仍有效，用一次或重新生成后作废。
- **登记**：由发起操作的电脑用自己的 Hub 登录为机器登记设备，只把该设备的密钥交给目标机。Hub 登录码不下发。
- **名单同步**：名单变化、连接就绪和每 5 分钟各同步一次。有连接的走 `node.roster.merge`，其余用 `root` 或 desktop 成员登录后调用 `/account/roster`。
- **其他机器自动出现**：账户里没有对应连接的节点，自动成为 `DirectTarget`，带 `node: { memberId; lan?: string[] }`，token 由登录取得，失效时自动重新登录一次。已有 SSH 或直连目标通过 `node.status` 的 `memberId` 识别为同一台机器时，不再显示自动添加的那份。撤销或离开账户后移除自动添加的目标。
- **一台电脑一行**：电脑在名单里有客户端和节点两个成员，`AccountMachine.desktopId` 把它们对应起来。界面合成一台设备显示，移除时两个身份一起撤销。
- **SSH 设备名称**默认跟随这台电脑保存的 SSH 连接名。登记服务器的电脑将连接名同步到手机和没有对应 SSH 连接的电脑，其他电脑的 SSH 别名只在各自本机显示。单独的 Hub 设备列表仍使用系统主机名。
- **手动改名**后，所有电脑和手机优先显示「我的设备」里设置的名称。电脑用账户密钥重签成员声明，保留 `addedAt`，递增 `seq`。自动添加的连接跟随新名称，单独设置的连接名保留。
- 声明的可选字段 `nameSource` 记录手动改名（`manual`）或负责同步 SSH 名称的电脑（`sshDesktopId`）。旧版忽略该字段。旧声明的 `seq` 与 `addedAt` 不同时视为已手动改名。自动更新连接名时只将 `seq` 加一，尽量保留其他电脑离线期间的手动改名。
- **选路**：带 `node` 的目标先试局域网地址（1.5 秒），再走 Hub。Hub 地址 `<id>.<IPv4>.qnhub.invalid` 拨 IP、SNI 用完整主机名。TLS 握手带 ALPN `qn-direct`，并照常固定指纹。经节点的连接每 45 秒发一次 `ping`，避免 Hub 的 2 分钟空闲断开。
- **项目归位**：节点启用的目标以 daemon 的项目表为准。桌面保存上次同步的快照，与本地列表比较得出操作，作为 `ops` 提交，再用返回的完整列表更新本地。本机节点首次同步取并集。连接其他设备时，保留本地已添加的项目和 id，更新名称和附加目录。收到 `node.projects.changed` 时更新并发出现有的 `projects.changed`。
- **每台电脑各管各的列表**：机器自己的电脑（目标为 `local`）决定节点表的内容，账户里只有一台电脑时，它也决定服务器的节点表。其余电脑移除、隐藏和分组只改自己的列表，不提交给节点，移除时也不停掉那边的定时任务和附加目录。名称和附加目录仍双向同步。
  - 所属电脑接收手机在节点登记的新项目和明确确认的项目信任。多电脑账户中的独立 SSH 节点，由持有本机登记记录且经 SSH 管理该节点的电脑接收。若声明记录了登记电脑 ID，须与本机一致。其他电脑仍各自管理项目，移除、隐藏和分组规则不变。电脑已经确认的信任会补同步到本机和 SSH 管理的节点，不受账户内电脑数量影响，包括旧快照已记录电脑信任但节点仍为未信任的项目。SSH 目标的会话走直连加速时，信任写入经 SSH 管理通道提交。快照条目的 `absent` 表示本机移除过或没有添加，`gone` 表示节点表里已经没有。其他电脑可通过 `AccountMachine.projects.available` 和 `account.chooseProjects` 添加。
  - 节点表里没有了、本机还在用的项目保留在本机，也不写回。只剩一边还有时用 `fs.stat` 确认目录，明确不存在才两边都去掉，例如清理了独立工作区。
  - 其他设备的项目由用户手动添加。点击「同步全部项目」时，桌面调用 `account.chooseProjects`，传入目标设备的 `memberId` 和 `syncAll: true`，从它的最新项目表补齐本机缺少的项目，包括曾移除的项目和对方隐藏的项目。新添加的项目默认不信任。重复点击保留本机已有的隐藏状态和分组。旧版的自动添加偏好不再生效。
- **设置下发**：连接就绪和设置变化时，经 ipc 来源的连接用 `node.prefs.put` 下发该目标的 Agent 路径、启用状态、对话模式、访问模式等手机网关需要的字段，不含其他目标的数据和任何凭据。手机终端开关沿用这台电脑「我的设备」页的设置，随同下发，默认关闭。

- **连接关系**：`AccountMachine.links` 列出此刻连着该机器的成员，`via` 为 `local`、`ssh`、`lan` 或 `hub`。本机发起的连接由桌面填写，其余来自 `node.status` 事件和 `/account/roster`。别的电脑直连某台机器时节点分辨不出线路，`via` 留空，界面显示「线路未知」。「我的设备」打开期间，没有连接的机器约每 10 秒询问一次。连接信息只留在内存。
- **两端设备卡片**。卡片、图标底块、状态点和线条共用 `packages/codex-client/browser/device-flow.css`。卡片不画边框，靠底色和短投影分层，不加点阵、纹理或渐变。桌面端的卡片直接放在分组页底上。手机有账户设备时，「我的设备」标题、在线数、折叠箭头、本机、连线和设备卡片共用一张圆角底卡，收起后保留标题行。实心品牌色图标标出当前设备，手机上是正在使用的那台，桌面上是本机。手机连线中，正在用的线路最深，在线待用的是浅实线，离线用虚线。
- **两端连线动效**。活动线路宽 2 px。本端提交消息、引导或终端聊天输入后，蓝色纸飞机沿对应线路飞向目标，持续 2.5 秒。目标有活动轮次或工作中的 Agent 终端时，青绿色对话气泡沿线返回客户端，多台设备可同时显示。桌面卡片在「发送中」或「回复中」前显示相应图标，手机卡片只显示状态文字。已连接且空闲时，整条线每 3.6 秒缓慢亮暗一次，端点静止。手机建立连接时，琥珀色连线每 1.8 秒亮暗一次。开始收发时停止呼吸。方向表示对话状态，不统计网络字节，不把心跳、探测或排队当作发送。开启减少动态效果后保留静态提示。
- 关系图可见时，手机查询每台在线设备的本机目标，桌面只查询已有连接的目标。沿用白名单内的 `codex.status`，请求 `chatActivity` 后用 `chatActive` 汇总 Codex、Claude 和 pi。手机未获终端权限时网关将范围限制为 `structured`。旧服务按各 Agent 的 `activeTurns` 降级。查询完成后忙时等 2 秒，闲时等 4 秒，隐藏或离开时停查。没有直连的第三方线路使用账户同步带回的 `links[].chatActive`，仅向电脑成员返回。多条线路连到同一机器时共用该机器的活动状态。

### 5.1 登录 Hub 后申请加入

新电脑或手机登录同一个 Hub 后，自动向账户里在线的电脑申请。两边显示同一组六位数字，用户在新设备上确认一致，在原来的电脑上点允许，新设备随即加入。加入链接、配对和恢复码照常可用。

1. 申请方用登录码列出本人的设备，逐台 `/probe`，向属于账户的节点发 `open`。`commit` 是设备信息加随机数的 SHA-256。`proof` 是以 Hub 登录 key 对「节点指纹 + commit」计算的 HMAC-SHA256。
2. 电脑核对 `proof` 后返回自己的随机数和账户公钥。没有登录 Hub 或登录的是别的账号时拒绝。
3. 申请方 `reveal` 随机数，电脑核对承诺后弹窗。双方各自从 commit、两个随机数、账户公钥和节点指纹的 SHA-256 算出数字。
4. 用户在申请方确认后，申请方以 `id` 为加入码每 2 秒调用 `/account/enroll`。电脑允许后，照常签发成员，只能领取一次，且设备信息必须与申请时相同。

- **Hub 不能放行设备。** Hub 知道登录 key，能伪造 `proof`，也能给出假的地址和指纹。但它替换任何一方的公钥或指纹，两边的数字就不同。先承诺再揭示，使它无法试出相同的数字，单次碰巧相同的概率为百万分之一。
- **两边都要确认。** 只在原来的电脑上确认时，假冒的电脑可以直接宣称已允许，把新设备拉进别人的账户。
- **限制。** 申请 10 分钟过期，没有揭示的 1 分钟过期，同时最多 4 份。10 分钟内有 5 份被拒绝、撤回或放着不管时暂停接收，避免登录码泄露后反复弹窗。申请只在内存里，重启后需重新申请。
- **多台电脑在线**时各显示一组数字，任意一台允许即可，其余的申请自动撤回。
- 单独加入的服务器没有账户密钥，不处理申请。账户里没有打开 QingCode 的电脑时不能加入，改用恢复码。
- 手机的 Hub 登录 key 不交给页面，由原生 `hub.proof` 计算，只接受 `qn-account-join-v1-proof\n` 开头的内容。
- 自动创建账户前，用同一规则判断哪些设备属于本人：普通用户的设备都带自己的用户名，管理员自己的设备不带。早先把带用户名的全部当成别人的，普通用户的第二台电脑会另建一个账户。
- 后续：在手机上批准，移除电脑时更换账户密钥。

### 使用场景

界面只有「我的设备」和「直连访问」两页。前者包含 Hub、账户设备和配对的手机，同一台设备只有一行、一个移除入口。

| 场景 | 做法 |
| --- | --- |
| 一台电脑加一部手机 | 登录 Hub，点「添加手机」扫码。账户自动创建，手机自动加入 |
| 一台主电脑加多台服务器 | 主电脑用 SSH 连上服务器后「添加到账户」。手机直接进入服务器，主电脑可关机 |
| 新电脑和原来的电脑都在身边 | 新电脑登录 Hub，两边核对数字，在原来的电脑上点允许 |
| 公司、家里各一台主电脑 | 公司电脑点「添加电脑」复制链接，家里电脑粘贴，不用登录 Hub，也不用配置 SSH。在家里电脑的「我的设备」中点击公司电脑旁的「同步全部项目」。以后有新项目时再次点击，反向操作相同 |
| 两台主电脑加多台服务器 | 任一台电脑登录 Hub 后都能把自己的服务器加入账户，另一台随即可用 |
| 全部电脑损坏或丢失 | 新电脑登录 Hub 后粘贴恢复码找回账户 |
| 没有 Hub，只在同一 Wi-Fi | 用「直连访问」配对。手机仍列在「我的设备」，标为只能连接这台电脑（已有账户时） |

- 粘贴加入链接后，只自动连接发出链接的那台电脑并加到侧栏，其他设备由用户打开。
- 「我的设备」在其他设备下方列出已同步的项目，最近使用的在前，点击直接进入。没连接过的设备没有记录，不显示。没有添加的项目收在「未添加的项目」里。服务器的可以从节点表清除，有电脑在用的机器由它自己决定。
- 每台远程设备都有「同步全部项目」按钮，未连接时先连接。它只同步所选设备自身的项目列表，不复制文件。点「打开」切换并连接设备，侧栏只显示已添加的项目。「添加项目」连接后直接选择目录。
- 账户设备的地址和授权随名单更新，侧栏和「连接」页都不提供编辑、忘记密码和删除，也不显示 Hub 内部域名。

### 自动创建账户

`account.autoCreate` 在本机已在账户中时返回 `joined`。否则检查 Hub 上本人的其他设备，不计管理员登录码列出的其他用户设备、本机节点和本机手机网关自己的 Hub 登记：

- 任一节点报告已在账户中，返回 `exists`。
- 任一设备离线或探测失败，或设备超过 64 台，返回 `unverified`。
- 其余情况创建账户，返回 `created`。

`exists` 和 `unverified` 都不创建，留给用户决定。

### 已配对的手机免扫码加入

手机网关 RPC（`packages/protocol/src/mobile.ts` 白名单）：

```ts
'mobile.account.enroll': { name: string; publicKey: string; accountId?: string } → { accountPublicKey: string; memberId: string; statements: AccountStatement[] }
```

- 只有桌面手机网关的 `/rpc` 提供。网页的 `/web/rpc` 和节点网关返回 `unknown_method`。
- 配对设备 id 由网关按令牌认定，不取自请求参数。
- 有账户密钥的电脑才能签发。账户层的拒绝不使用 401，避免手机误判为配对失效。
- 不带 `accountId` 时按公钥沿用或新增手机成员。带 `accountId` 时只登记配对关系，不新增成员，账户不符或没有该成员返回 `not_found`。同一配对换了公钥时撤销旧身份。
- 手机收到 `account.ready` 后，经当前配对连接重试加入。

### 配对与账户联动

- 每台电脑记录手机成员对应的本机配对 id，最后登记的是正在使用的配对。没有账户密钥的电脑只登记，不签发成员。
- 移除手机成员时解除它的全部配对。其他电脑收到名单后同样解除自己与它的配对。解除失败时保留记录，在名单变化、定时同步和启动时补做。
- 没有账户密钥的电脑解除配对只影响自己。其他电脑撤销配对时先解除配对，再处理账户。解除正在使用的配对把手机移出账户，解除更早的配对不影响账户。重新生成证书等于解除全部配对。账户处理失败不影响配对解除，向用户报告。
- 撤销时间晚于配对时间的手机不能凭旧配对重新加入，重新配对后可以。
- 账户的串行队列会等待手机网关的队列。反向禁止：手机网关队列内不得调用账户服务，否则互相等待。

## 6. Android 原生桥

| method | params | result |
| --- | --- | --- |
| `account.identity` | `{}` | `{publicKey, deviceName}`，首次调用时在 Android Keystore 生成不可导出的 P-256 密钥 |
| `account.sign` | `{data}` | `{signature}`，只接受以 `qn-account-login-v1\n` 开头、1 KiB 以内的内容 |
| `account.verify` | `{publicKey, data, signature}` | `{ok}` |
| `account.request` | `{host, port, fp, path, token?, body}` | 响应 JSON。`path` 只允许 `/account/enroll`、`/account/request`、`/account/challenge`、`/account/login`、`/account/roster` |
| `account.reset` | `{}` | `{ok:true}`，删除密钥 |

深链 `qingcode-next://account?…` 与现有 `pair` 链接走同一套 `pair.pending` 和 `__qnPairLink`。`HubIpRoute` 需放行 `/account/*`。

## 7. 手机界面

- 扫描加入码后保存账户名单，每个节点成为一条带 `accountNode` 的连接，令牌由登录取得，失效时自动重新登录。
- 连接页的「我的设备」默认展开，点标题行折叠或展开，选择保存在手机本地。标题行按合并后的账户设备显示在线数和总数，收起后仍更新，单独配对的电脑不计入。每台机器一张卡片，显示名称、在线状态、线路、延迟和对话活动，不列项目。点卡片进入该机器，在会话、项目页查看项目。
- 选路：先探测局域网，100 ms 内没有应答就同时准备主地址。主地址就绪且局域网满 300 ms 仍无应答时走主地址，主地址不通时等满局域网的 800 ms。
- 连接复用：探测、事件流、RPC 和账户请求共用固定指纹的连接。网关空闲保留 110 秒，手机按响应的 `Keep-Alive` 头提前 15 秒弃用，最长 95 秒，短于 Hub 的 2 分钟空闲断开。换网时立即弃用全部连接。
- 卡片延迟是已建连接上的单次往返，不含握手。
- 切换设备时，原设备的事件流保留 60 秒，最多两台。期间切回直接沿用，不重新连接，也不显示「连接中」，列表随后照常刷新。进入后台、换网、流已断开或 25 秒没有心跳时改为重新连接。
- 手机图标位于左侧中间，每台机器一条独立曲线。点线路突出对应设备，再点恢复。点卡片仍进入设备。每台在线设备的卡片都标「直连」或「Hub」，包括同时回复的设备。后台设备复用局域网连接时标「直连」，连接释放后随活动查询更新线路。当前设备仍用实心品牌色图标标出。离线用虚线和空心端点。仅在线且空闲时保持静止，其他在线机器有活动时也显示回流。
- 会话、项目和用量页顶部有设备切换栏，点一下换设备并留在当前列表，不跳进上次的对话。它包含账户机器和单独配对的电脑，只有一条连接时不显示。所有设备在同一条轨道里，当前设备用淡底色标出并写明「直连」「Hub」或连接状态，其余只显示状态点和名称，离线的变淡。一行放不下时可横向滑动，还有内容的一侧渐隐，右侧「⌄」列出全部设备和状态。
- 在切换栏或「全部设备」中选设备，先显示该设备的缓存，恢复当前列表的滚动位置和项目折叠状态。重复点当前设备也会刷新，已连接时沿用原连接。连续点按间隔小于 160 毫秒时，只为最后选中的设备刷新列表。项目页重读项目，对话页同时查找会话，用量页重读额度。切换时复用连接过程中已发出的目标和 Agent 设置读取。
- 同一台电脑既单独配对又在账户里时合成一台。`mobile.account.enroll` 的结果带 `localNodeId`，说明应答的电脑是哪个节点，手机存为配对连接的 `linkedNode`。默认走配对连接，它还能访问电脑上的 SSH 主机。在列表页确认配对连接离线而账户连接在线时，临时改用账户连接，点切换栏或重启应用后再试配对连接。旧版电脑不返回该字段，仍显示两条，同名时标「（配对）」。
- 配对连接的名称跟随账户里的名称，在手机上单独改过的保留。

## 8. 验收

手机开发预览可运行 `pnpm --filter @qn/mobile dev --host 0.0.0.0 --port 5173`，用浏览器打开 `http://<开发机地址>:5173/?mock=devices`。首次选中 Ubuntu，WinDev 和 Ubuntu 持续模拟回复，另有直连、慢线路和离线设备。刷新后回到连接页，恢复样例名单并保留上次选中的设备。用 `?mock=idle` 查看空闲连接，首次选中 Dev-PC，其他在线设备保持待用。去掉参数可回到普通预览，各入口的模拟连接和账户数据分开保存。仅在开发服务器且没有原生桥时生效。

在手机连接页和电脑关系图分别核对两台目标同时对话、单台结束、发送与回复交错、连接空闲和断开。切换设备、合并配对线路和收起应用后，旧查询不得点亮错误的线路。核对开启减少动态效果、窄屏卡片换行与桌面悬停聚焦。

1. `go build` 出真实 Hub，两个独立状态目录各运行一个节点，用模拟手机完成：加入、直连两个节点、列项目、发起 RPC、收事件。全程没有桌面网关参与。
2. 拒绝：伪造签名、错误账户、重放 nonce、把 A 节点的登录签名用于 B 节点、复用加入码、已撤销成员。
3. 节点离线时加入的新手机，在节点上线后凭自带声明直接登录。
4. 撤销手机后，在线节点立即断开它的事件流和令牌。
5. A 连接 B 后点击「同步全部项目」，只补齐 B 的项目。重复点击不产生重复项。B 修改已有项目名称时 A 自动更新，新增项目经过事件通知、定时刷新和重连仍要手动添加。A 移除和隐藏项目不影响 B，移除过的可加回来。
6. 杀掉节点网关后自动重启。daemon 升级后节点恢复，自启脚本指向新程序。
7. 直连、SSH、原有手机配对和 Hub 共享的现有测试全部通过。

仓库里的 Hub 检查 Unix 目录权限，在 Windows 上无法启动。Windows 上跑集成测试（`QN_HUB_TEST_BINARY`）要用放宽该检查的测试构建。

待真机验收：Android Keystore 签名、扫码与深链加入、应用重启后自动登录；Windows、Linux、macOS 的开机自启。
