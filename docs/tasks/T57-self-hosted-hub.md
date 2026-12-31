# T57 自托管 QingCode Hub

## 范围

在 [MVP §9](../mvp.md) 的手机网关前增加可选公网中继，保留局域网和原有手工转发方式。[服务端部署与接口](../../apps/hub/README.md)包含域名共用端口、纯 IP 模式、授权、备份和网页 HTTP 与 HTTPS 反代说明。桌面仍需在线。桌面设置和 Android 连接页保留设备管理。自托管管理员可使用独立的管理后台，服务端不提供公开注册。默认使用单个 IPv4 TCP 端口 16003。管理连接不带 SNI，APK 拨号直连公网 IP，以设备标识和 IP 组成的专用 TLS SNI 选择电脑。

- Hub 是独立 Go 模块，使用标准库和私有文件保存状态。单实例运行。客户端通过固定证书的 TLS 长轮询接收连接通知，每条被授权的数据流建立独立的 HTTP/1.1 Upgrade 通道。桌面只能把该流接到手机网关的专属回环监听。
- The Hub sees device metadata and terminates portal TLS. Desktop web links use the management endpoint. Sign-in opens an online computer from the same account. The workspace menu switches computers. Android checks the computer certificate.
- 系统安全存储保护桌面 Hub 登录码和设备密钥。在 Linux 上使用安全密钥环，拒绝 basic_text 后端。管理登录和本机手机授权独立。手机网关的管理方法白名单不扩展。Android 管理请求由原生桥直接向 Hub 发起，管理登录不会签发电脑的手机访问令牌。
- Native phone pairing uses a random 120-bit single-use code valid for five minutes. Hub browsers use account grants. Direct access retains its pairing password and workbench permissions.
- v1 配对链接可增加一个可选的 `lan` 字段，值为私网 IPv4 和端口。初次配对走 Hub。Android 后续打开事件流时探测候选地址，指纹不符或网络不可用时走原公网主地址。换路时不重发业务写请求。网页保持同源。旧客户端忽略附加参数。
- 共享不改变本机、SSH、daemon、主聊、侧聊、审批和操作回执。手机端仍按电脑的终端开关和 Codex、Claude、pi 能力矩阵工作。P2P、托管云运营、自动签发网页证书不在此版本中。

## Owner administration

The self-hosted Hub embeds an [owner console](../../apps/hub/README.md#管理后台) at `/admin/` on the management origin. Verify owner-only access, user creation and profile edits, credential and device isolation across deletion and recreation, device renaming and revocation, logout and restart with `go test -race -run TestAdmin ./...` from `apps/hub`. In the browser, check the empty state, filtering, pagination, one-time credential display and confirmation before deletion. The normal portal only shows the console shortcut to the owner.

With a trusted HTTPS certificate, use fresh browser profiles to save the console password and the owner login code, then reload and check autofill for each. Change the console password and check the update prompt. Verify that declining storage still allows sign-in. Failed login and member resets must not trigger an explicit save of the admin credential.

Test owner password setup and recovery, member isolation, profile retention and revocation with `go test -race -run 'TestAdmin|TestMemberPasswordRotation' ./...`. Verify a new custom password with the web portal, desktop and Android, including passwords shaped like generated credentials. Check the short account before sharing the first device. The native clients must verify the certificate before exchanging the password and persist only the resulting member credential.

## Hub 管理 CLI

[hubctl 使用说明](../../apps/hub/README.md#用-hubctl-管理多个-hub)。同一二进制支持 `hub ctl` 和 `hubctl`。多 Hub 配置与默认选择保存在 CLI 当前用户目录，独立于电脑和手机的登录状态。远程访问复用原有设备 API，普通用户的创建和停用仅操作服务器本机指定的数据目录。

用 `(cd apps/hub && go test -race -run TestCLI ./...)` 验证双 Hub 切换、配置持久化、部分离线、证书校验、设备可见范围和撤销、用户创建与停用。

## 验收

在仓库根目录运行以下命令。Go 集成测试使用临时数据目录和随机回环端口，不使用真实配对凭据。

```sh
(cd apps/hub && go vet ./... && go test -race ./... && CGO_ENABLED=0 go build -o hub .)
QN_HUB_TEST_BINARY="$PWD/apps/hub/hub" pnpm check
pnpm --filter @qn/mobile build:web
```

1. 两台电脑共用公网端口，管理和 Android 经 TLS 分流。域名网页按 Host 转发，纯 IP 网页只转发到指定电脑。Web Host 或 Origin 不匹配时拒绝。错误证书、跨设备令牌、单次码重用、手机调用管理 RPC 均失败。
2. 电脑撤销使活动事件流断开，手机本地撤销后 RPC 失效。中心重启后原地址和授权恢复。停用普通用户不影响其他用户。
3. 真机验证 Android Wi-Fi 与蜂窝切换、锁屏恢复和 iPhone Safari 登录、下载。对三种 Agent 逐一验证对话、审批、队列恢复、终端、电脑主聊和侧聊。确认现有局域网和 FRP 在关闭 Hub 后仍可用。

## Shared browser portal and compact login

The Hub serves its HTTPS sign-in and automatic computer selection at `/web/`. The manual chooser remains at `/web/hub/`. See the [operator guide](../../apps/hub/README.md#网页版访问). The portal lists only exact account-scope matches, including for the owner. The Hub rechecks device ownership on selection and relay, keeps browser cookies per computer, and cancels the old route on switch, logout, expiry or account removal. The desktop web view includes workbench access for the lifetime of that grant. Native TLS relays are independent.

Acceptance covers two users sharing one IP, two computers in one account, denied foreign selections, stale RPC and event streams, automatic workbench access, browser revocation, member deactivation, compact and legacy logins, and identity queries with no registered devices. Run `go test -race ./...` in `apps/hub`, then set `QN_HUB_TEST_BINARY` to a freshly built Hub when running the desktop Hub integration tests.
