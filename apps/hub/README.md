# QingCode Hub 自托管

QingCode Hub 管理桌面授权，让公网手机在电脑保持在线时访问其手机网关。桌面主动连接 Hub，Android 到桌面的 TLS 由桌面终止。电脑通过「设置 → 远程访问 → 我的设备」登录和共享。Android 在连接页登录 Hub 后可以查看与撤销电脑。自托管管理员可在[管理后台](#管理后台)维护用户与设备。

## 第一次接入

- **已有团队 Hub**：向管理员索取普通用户登录码，直接[连接手机](#连接手机)。
- **没有公网 IP**：推荐 Android 用户[用 Cloudflare 免费连接 Hub（复制 AI 提示词）](./cloudflare.md)，无需域名或端口映射。
- **有公网 IPv4**：Android 可用 [TCP 16003 直连](#ip-直连部署)。浏览器可从 [Hub 统一入口](#网页版访问) 登录并自动进入在线电脑。

### 让 AI 帮你部署（公网 IPv4）

把下面的提示词复制给能操作目标服务器的 AI 助手，替换方括号里的内容。不要把服务器密码、SSH 私钥或 Hub 登录码发到对话里。

```text
请帮我在 Linux 服务器 [服务器别名或公网 IPv4] 上部署 QingCode Hub，供 Android 客户端使用。
请先阅读 https://github.com/Fracizz/QingCode/blob/test/apps/hub/README.md
按 IP 直连模式部署，默认只开放 TCP 16003。先检查系统架构、Docker Compose、
端口占用和已有 Hub 数据。如有冲突或缺少信息，请先问我，不要覆盖已有服务或数据。

先列出部署目录、网络变更和回退步骤，等我确认后再执行。
优先从当地可信镜像下载匹配架构和版本的 Linux Hub 包，按官方校验清单验证。
镜像缺包时从项目 GitHub Releases 下载。优先使用 Docker Compose，持久化
hub-data，配置开机自启。检查服务状态、监听端口和公网连通性，
说明哪些检查已通过，哪些需要我在外网验证或在云安全组中放行。

最后给我一条可在服务器私有终端执行的命令，为普通用户 [用户名] 生成短登录码（新版加 -short，旧客户端保留原格式）。
请写清工作目录并使用实际部署参数。不要替我运行这条命令，也不要读取或输出凭据。
请指导我在电脑上登录、共享并用手机切换到蜂窝网络验证连接。
```

### 连接手机

1. 在电脑的「设置 → 远程访问 → 我的设备」用账号和密码登录 Hub，点击「继续」。也可以在账号栏粘贴旧登录码或加入链接。
2. 点击「添加手机」，会自动打开「通过 Hub 共享这台电脑」并生成配对信息。
3. 用手机 QingCode 在 5 分钟内扫码。保持电脑在线，关闭手机 Wi-Fi，确认能通过蜂窝网络连接这台电脑。配对码过期后可重新生成。

## 构建

每个发行版附带 Linux x64 和 arm64 部署包 `QingCode-Next-<版本>-hub-linux-<架构>.tar.gz`。优先使用提供同版本部署包的当地可信镜像，并用官方发行版的 `SHA256SUMS-<版本>.txt` 校验。镜像没有部署包时，从 [GitHub Releases](https://github.com/Fracizz/QingCode/releases) 下载。解压后的目录包含静态二进制 `hub`、本说明、Dockerfile 和两份 Compose 配置，可直接运行下文的命令，无需安装 Go。

从源码构建时，使用 Go 1.24 或更新版本，在仓库的 `apps/hub` 目录运行以下命令。

```sh
go build .
```

## 管理后台

Open `https://<host>:<management-port>/admin/` on the self-hosted Hub, for example `https://203.0.113.10:16003/admin/`. The page is built into the Go binary and uses the existing HTTPS listener. Verify the Hub certificate before entering the owner login code. To retrieve the code, run the following command in a private terminal on the server, using the running instance's host, management port and data directory.

```sh
./hub -host 203.0.113.10 -listen :16003 -data ./hub-data -login-code
```

The owner can also open **管理后台** from the computer menu or the chooser at `/web/hub/`. Sign in separately with the owner code or the console password. To set a console password for the first time, choose **修改密码** in the top bar and enter the owner code as the current credential. Saving ends all admin sessions. The owner code remains a recovery credential. The console password works only on the admin page. A separate 12-hour session lives in page memory. Reloading the page requires a new sign-in. Use **刷新** inside the page to update the list. Logout invalidates the admin session independently of the user portal.

The browser password manager can save and fill either the console password or the owner login code under **QingCode Hub 管理员**. The label distinguishes it from member accounts on the same Hub. No username entry is required. The console requests a save or update after successful sign-in or a console password change. Chrome requires a trusted HTTPS certificate to save or fill credentials on this page. Saving a credential does not extend the admin session.

- **用户管理** lists ordinary accounts, including those created via CLI. Search by login, display name or note. **新增用户** accepts an initial password. Leave it blank to generate a password and a legacy-compatible login code. Save the two-line login before closing the dialog. The first line is the full account including the Hub suffix. The second is the password.
- **修改密码** on a user row resets that member's password. Members can change their own password from the computer menu or the chooser at `/web/hub/` using their current credential. Update the desktop and Android apps before switching to custom passwords. The new apps verify the certificate before exchanging the password at `POST /v1/password` and save the resulting member key. Existing generated credentials continue to work until changed.
- **After a member password change**, the profile and account name remain intact. The old credentials, additional password, browser sessions and device registrations expire together. Sign in again and re-enable sharing on each computer. The CLI still uses generated credentials or login codes.
- **编辑** changes the display name and admin note. Login names are part of password verification and remain fixed. **删除** invalidates the account, its browser sessions and all its device registrations. A new account with the same name starts empty.
- **设备管理** lists all registered devices. Inspect a device, rename its Hub record or revoke its relay access. Revocation disconnects active relays. A valid account can register again. Device management does not grant access to another user's workbench.

## 用 hubctl 管理多个 Hub

新版 Hub 二进制内置管理命令。部署包解压后运行 `./hub ctl --help`，也可以把二进制复制为 `hubctl` 来直接执行以下命令。单独使用 CLI 不需要升级远端 Hub。使用 Windows 版时在 PowerShell 中把 `hubctl` 换为 `.\hubctl.exe`。从源码构建可在 `apps/hub` 运行 `CGO_ENABLED=0 go build -o hubctl .`。

### 添加和切换

在自己的电脑上，将每个账户的完整登录码分别存成 UTF-8 文本文件。名称只在本机有效，同一台服务器的不同账户也可以分开保存。名称可包含中文、字母、数字、点、下划线和连字符，首字符须为字母或数字，最长 64 个字符，区分大小写。

```sh
hubctl hub add GSS --login-file ./QingCode-Hub-GSS.txt
hubctl hub add 办公室 --login-file ./office.txt
hubctl hub list
hubctl hub use GSS
hubctl status --all
hubctl devices list --hub 办公室 --json
hubctl devices list
```

- 添加时先核对 TLS 证书指纹并查询设备列表，成功后保存登录码。第一项自动选中，星号标出当前选择。再次运行时继续使用该配置，无需原始文件。重名时拒绝覆盖。
- `--hub NAME` 只对当前命令生效。临时查询可用 `hubctl status --login-file ./office.txt`，不会保存登录码。普通账户只能看到自己的设备。管理员登录码可以查看和撤销所有账户的设备。
- `hubctl status --all` 列出所有配置的设备总数和在线数量。部分连接失败时保留其他结果，退出码为非零。命令末尾加 `--json` 可用于脚本，错误信息写入标准错误。
- `hubctl devices revoke DEVICE_ID --hub GSS --yes` 撤销该设备的中继授权。先从 `devices list` 复制完整 ID。持有有效登录码的人可以重新登记。
- `hubctl hub remove GSS --yes` 只删除本地配置，服务器账户和设备不受影响。移除当前配置后需重新选择。更新登录码时可先用另一个名称添加并验证，再移除旧配置。

### 本地存储

配置保存到 Linux 的 `$XDG_CONFIG_HOME/qingcode/hubctl/config.json`（默认 `~/.config/qingcode/hubctl/config.json`）或 Windows 的 `%LOCALAPPDATA%\qingcode\hubctl\config.json`。可设置 `QN_HUB_HOME` 指定独立的私有目录。**文件含明文登录码**，Linux 新目录权限为 0700，文件为 0600，Windows 继承用户目录权限。请勿放在共享目录、提交到仓库或发给他人。CLI 不会删除导入源文件。

### 在服务器上管理普通用户

以下命令仅供能访问 Hub 数据目录的管理员在 Linux 服务器本机运行。请使用 Hub 服务的系统用户，确保新增摘要的属主正确。按实例指定数据目录和客户端可访问的管理地址。示例假定当前目录中有可写的私有子目录 `private`。

```sh
hubctl users list --data /var/lib/qingcode-hub
hubctl users create alice --data /var/lib/qingcode-hub --host 203.0.113.10 --port 16003 --out ./private/alice.txt
```

登录码只写到新文件，已有文件或同名账户均不会被覆盖。账户变更通常在 5 秒内生效。要停用用户并撤销其全部设备，执行 `hubctl users disable alice --data /var/lib/qingcode-hub --yes`。停用后重建同名用户无法恢复原有授权。CLI 服务器账户操作不读取本机选中的 Hub。

## IP 直连部署

将示例地址替换为服务器公网 IPv4。管理、反向隧道和全部电脑默认共用 TCP 16003，服务器只需开放这一个端口。

```sh
./hub -host 203.0.113.10 -listen :16003 -data ./hub-data
```

首次启动后在服务器另一个私有终端为自己创建普通用户，在桌面登录。下面的登录码仅显示一次，账号生效最多需要 5 秒。

```sh
./hub -host 203.0.113.10 -listen :16003 -data ./hub-data -login-code -user alice
```

请使用支持单端口模式的新版 Android 客户端。配对信息内的 `<设备 ID>.<IPv4>.qnhub.invalid` 用于 TLS SNI 分流，APK 直接拨其中的 IP，无需注册域名或配置 DNS。Hub 管理连接直接使用 IP。APK 在建立业务连接前仍需校验电脑证书指纹。用手机登录 Hub 可以管理电脑的公网登记，不能代替电脑生成的一次性手机配对码。纯 IP 网页入口见[下方配置](#通过-hub-ip-地址使用-http)。

如需兼容不支持这种 SNI 的旧版 Android，可另行指定 `-ports 17601-17620`，为每台电脑分配独立端口。这是另一种数据目录模式。

### 使用 Docker Compose 运行 IP 模式

```sh
export HUB_HOST=203.0.113.10
sudo install -d -m 0700 -o 65532 -g 65532 hub-data
docker compose up -d --build
docker compose exec hub /hub -host "$HUB_HOST" -listen :16003 -data /data -login-code -user alice
```

使用对应服务器架构的静态二进制。文件名为 `hub`。也可以在 Linux 中执行 `CGO_ENABLED=0 go build -trimpath -o hub .`。若使用其他管理端口，生成登录码时的 `-listen` 必须匹配实际管理端口。

## 可选的域名部署

有域名时，推荐使用同一 TCP 443 端口提供控制接口和全部手机连接。

1. 将 `hub.example.com` 和 `*.relay.example.com` 的 DNS 记录指向服务器。使用域名服务的 DNS 解析模式，或配置保持原始 TLS 的 TCP 转发。
2. 将服务器的 TCP 443 路由到 Hub，并给 Hub 进程绑定该端口的权限。
3. 启动 Hub。

```sh
./hub -host hub.example.com -domain relay.example.com -listen :443 -ports 443 -data ./hub-data
```

桌面使用 `hub.example.com:443` 管理设备和建立转发连接。Android 使用 `<设备 ID>.relay.example.com:443` 和电脑的 TLS 指纹。浏览器通过 `https://hub.example.com/web/` 登录。Hub 用 Host 分流 HTTP 网页请求，用 TLS ClientHello 的 SNI 分流加密连接。若 `-host` 是 IP，控制连接使用不含 SNI 的 ClientHello。需要分开监听时可以将管理端口改成 `-listen :16000`，并保留 `-ports 443`。

### 使用 Docker Compose 运行域名模式

在 Linux 上准备与服务器架构一致、文件名为 `hub` 的静态二进制，和同目录下的 Dockerfile、.dockerignore、compose.domain.yaml。源码构建可用 `CGO_ENABLED=0 go build -trimpath -o hub .`。使用全新的部署目录，替换以下两个域名。

```sh
export HUB_HOST=hub.example.com HUB_DOMAIN=relay.example.com
sudo install -d -m 0700 -o 65532 -g 65532 hub-data
docker compose -f compose.domain.yaml up -d --build
docker compose -f compose.domain.yaml exec hub /hub -host "$HUB_HOST" -listen :443 -data /data -login-code -user alice
```

Compose 以非 root 用户运行，服务和数据目录的 UID 都是 65532。启用用户命名空间映射时，宿主机目录需对应映射后的 UID。重新进入终端后记得恢复上述环境变量。镜像只包含服务端程序。

## 登录与运行

以下示例使用域名和 443。IP 模式替换为实际公网 IP 和管理端口（上例为 16003）。

首次启动生成账号 key 和十年期自签 TLS 身份。启动日志输出公开的证书 DER SHA-256 指纹。启动后，以同一个用户运行以下命令取得登录码，粘贴到桌面 Hub 设置。

```sh
./hub -login-code -host hub.example.com -listen :443 -data ./hub-data
```

`-login-code` 读取既有的身份文件，在标准输出显示完整账号登录码。请在私有终端运行。手机只需远程对话时，直接使用桌面生成的配对信息。手机需要管理电脑时，请另外使用普通用户登录码。管理员登录码可管理全部电脑，请仅在自己的可信电脑使用。

### 多用户

建议按人分发普通用户登录码。在服务运行期间，在服务器的私有终端执行以下命令。用户名由小写字母开头，只允许小写字母、数字、下划线和连字符，最长 40 位。

```sh
./hub -host hub.example.com -listen :443 -data ./hub-data -login-code -user alice
```

- 普通用户登录码只显示一次，保存在可信密码管理器中。相同用户的电脑和 Android 可共用该码。Hub 只保存摘要 `users/alice.sha256`。同名创建会被拒绝。
- 用户只能列出、登记和撤销自己的电脑，每人最多 16 台。管理员能查看和撤销所有电脑，无法用管理登录码直接获得手机网关授权。
- 要停用用户，执行 `./hub -host hub.example.com -data ./hub-data -disable-user alice`。账号变更会在下一次轮询生效，正常不超过 5 秒。停用会释放所有该账号的地址并断开隧道。重建同名账号不会继承旧授权。
- 撤销一台电脑仅使其当前中继凭据失效，仍持有登录码的人可以重新登记。如果普通登录码泄露，请停用对应账号。手机丢失时，需在电脑的「我的设备」移除手机，避免其继续通过其他直连地址访问。

### 常驻服务

Linux 上可以给 Hub 建立专用用户，并用 systemd 保持运行。以下示例将二进制放在 `/usr/local/bin/qingcode-hub`，服务名为 `qingcode-hub`。

```ini
[Unit]
Description=QingCode Hub
After=network-online.target
Wants=network-online.target

[Service]
User=qingcode-hub
StateDirectory=qingcode-hub
StateDirectoryMode=0700
ExecStart=/usr/local/bin/qingcode-hub -host hub.example.com -domain relay.example.com -listen :443 -ports 443 -data /var/lib/qingcode-hub
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

整个 `-data` 目录对应一个运行实例。备份该目录可保留 Hub 指纹、账号、授权及流量。敏感文件权限均为 `0600`。

- `account.key` 保存管理员密钥。
- `admin-password.v1` holds the optional console password verifier. Restore it with the matching `account.key`.
- `users/` stores member credential digests, custom password salts (`<scope>.salt`), optional password records and admin profiles (`<scope>.profile.json`). Include the whole directory in backups.
- `tls.pem` 保存管理 TLS 证书和私钥。
- `devices.json` 保存登记设备、设备密钥散列和累计流量。登记及撤销立即写盘。流量和最近在线时间每 5 秒及正常关停时写盘。强制停止可能丢失最后一次写盘以后的统计。

原数据目录继续使用同一种端口模式。独立端口模式的端口范围需包含已登记的端口。改变主机或端口、切换端口模式前需要规划电脑重新登记与手机重新导入。重启后，设备第一次发起长轮询时恢复在线。撤销会断开在用的中继并使该设备密钥失效。

## 手机访问

电脑登录后点击「添加手机」，会自动打开「通过 Hub 共享这台电脑」并生成配对信息。Android 扫码或粘贴，首次配对需要公网连通。信息含随机单次码，5 分钟过期，重新生成会使旧码失效。局域网网关可独立关闭。开启时，配对链接可能携带一个私网 IPv4 备用地址。关闭 Hub 不会撤销本机手机授权，关闭所有远程入口需要同时检查原直连和 FRP 设置。

### 网页版访问

### Shared Hub portal

Open `https://<Hub host>:<management port>/web/` (default port 16003). The desktop's **My devices → Web access** links open this page with the phone or desktop view selected. It uses the existing Hub TLS certificate. Compare its SHA-256 fingerprint with the value shown on the desktop before signing in. When the shared HTTP port has no explicit legacy device binding, its entry page redirects to HTTPS. An existing `--web-device` HTTP binding continues to serve the old device-specific page.

1. Sign in with your username and password, or paste the entire compact or legacy login code into the account field. Use a separate member account for each person. The owner sees only computers registered directly to the owner in the portal. The management API keeps its existing administrative visibility.
2. The Hub opens the last computer used by this account in this browser if it is online. Otherwise it opens the first online computer by name. If none is online or opening fails, use the chooser to refresh or try another computer. The desktop verifies the grant issued at sign-in for that computer. Sign in again for computers registered later. Update older desktops if the chooser reports a version mismatch. Headless nodes are excluded.
3. **Auto** opens the desktop workbench at 1024 CSS pixels or wider when the primary pointer is a mouse or trackpad. Narrower windows and touch-first devices, including large tablets, open the mobile workspace. The browser remembers a manual layout choice. An explicit `?view=desktop` or `?view=mobile` link overrides it for that visit. The signed-in account can use files and terminals on its shared computers. There is no separate browser approval. Removing a browser from the desktop invalidates that session. Direct connections keep their separate pairing and permission settings.
4. Select the computer name at the bottom left of the desktop sidebar, above the mobile workspace list or at the bottom of the mobile chat sidebar. On desktop, this menu also changes layout, manages your password and signs out. On mobile, those actions are on the **Connections** page. Open `/web/hub/` to reach the chooser directly, including on older clients without this menu. One browser profile has one active selection per Hub. Changing it disconnects streams for the previous selection across tabs. **Remember** is checked by default and keeps you signed in for up to 30 days. Clear it to use a browser-session cookie with a 12-hour server lifetime. Sessions live in memory and end on Hub restart, sign-out or account deactivation. Sign out on shared computers.

The Hub terminates browser TLS and proxies web traffic through the existing desktop tunnel. Use a trusted Hub and trusted desktops. The login file encodes the address reversibly. A numeric address is still visible in the URL and network connection. Use a DNS hostname for a human-readable URL.

### Portable IPv4 accounts (v2)

For IPv4, `hubctl users create` defaults to a private file containing the account, password and public SHA-256 certificate fingerprint on separate lines. Use `--legacy` for older clients or `--short` for the original pinned compact format. Hostnames and IPv6 keep their existing formats. To convert an existing pinned member login without rotating credentials, run `hubctl convert --login-file FILE --v2 --out NEW_FILE`. For an existing member without a recoverable password, `users add-password` also accepts `--v2`.

Enter the first two lines on Windows, Android or the web. Native clients first check a matching preset or saved pin. For a new self-signed Hub, expand the first-connection section and paste the full fingerprint supplied by the administrator over a trusted channel. Otherwise the client verifies the IP certificate with the platform trust store before pinning the leaf and sending credentials. A saved pin applies to one address and port. The browser checks the destination before posting the password. Switching opens a clean HTTPS page for a fresh login.

The suffix after `@` is `2`, eight unpadded base64url characters encoding the four IPv4 octets and two big-endian port bytes, then one check character. Starting at 2, update the check index for each payload character as `(33 * index + base64urlValue) % 64`. This detects typing mistakes. It provides no secrecy or TLS authentication. An address or port change requires a new suffix. Use `hubctl identify --account USER@SUFFIX` to decode offline and `hubctl whoami --login-file FILE` to verify online. Two-line files require a matching preset or a system-trusted IP certificate.

### One username and password

Private Windows and Android builds can use the same username and password as the web portal. Set `QINGCODE_HUB_SERVER` for `scripts/qn-package.py` to just the encoded endpoint between the `@` and `:` in a compact member file. This public profile includes the host, port and certificate pin. It is recoverable from either package. Never include credentials in the profile or commit a deployment profile. Generic builds still accept portable login codes.

With that environment variable set, `hubctl identify --account alice` resolves the server locally. For `hubctl whoami --login-file FILE`, use a private file with the username on the first line and the generated password on the second. A portable login code always selects its own server.

### Compact credentials and account identification

Use a new private output file. Add `--short` to issue the original compact member login with its embedded certificate pin. Set `SHORT_ACCOUNT` to the part before the colon, without the password.

```sh
hubctl users create alice --data /var/lib/qingcode-hub --host hub.example.com --port 16003 --short --out ./private/alice.txt
hubctl identify --account "$SHORT_ACCOUNT" --json
hubctl identify --login-file ./private/alice.txt --json
hubctl whoami --login-file ./private/alice.txt --json
hubctl whoami --all
hubctl convert --login-file ./private/old.txt --out ./private/compact.txt
hubctl convert --login-file ./private/alice.txt --legacy --out ./private/legacy.txt
```

- The private format is `username@encoded-endpoint:password`. Paste it whole, or enter the part before the colon as the account on desktop or Android and the part after it as the password. The portal also accepts the plain username. Keep the entire file private. The native Hub binary also accepts `-login-code -user NAME -short` for a new member in a private terminal.
- The endpoint contains the big-endian port, full 32-byte TLS fingerprint and host encoded with unpadded base64url. Newly issued passwords are 22 characters from 16 random bytes. Conversion preserves the original account, key and devices. Converted old credentials retain their 43-character password. Use `--legacy` for old clients.
- `identify` decodes a short account without its password or a complete file locally. The name is an unverified hint. `whoami` and `status` check the pinned Hub and report its address, role and member name, even without devices. An old server that omits identity fields returns an unverified result. Neither command prints the password. Legacy URLs do not contain a username. Converting them to short form needs an upgraded Hub to confirm the member name.

### Migrating an existing Hub

Keep the data directory, certificate, account files and registered devices. Upgrade the Hub and desktops. Remove the legacy `--web-device` binding (or clear `HUB_WEB_DEVICE` for Compose) and restart the Hub. On the shared port old HTTP entry bookmarks now redirect to the HTTPS portal, including the desktop view. Use the management host for web links in domain mode.

Existing members can enter their username and the original login code's `key` value as the password, or paste the entire login code. The server only stores a digest of each member key. Recreating a member changes the device scope. No password reset is needed for this migration.

Updated desktops accept only a verified Hub grant for Hub browser sessions. An old desktop-specific web password, phone pairing code or old paired browser cookie cannot start a Hub browser session. Native phone pairing is unchanged.

### Optional additional member password

As the Hub service user, run `hubctl users add-password alice --data /var/lib/qingcode-hub --out /private/alice.txt`. The output path must be new and writable. The command waits up to five minutes for the original member to refresh **My devices** or run `hubctl whoami` with their existing login. Only that member can complete the request. A private file holds the new compact login. Move it to a password manager and remove the delivery copy. Running the command again can collect an interrupted delivery but cannot replace an issued password.

Both credentials share the same member scope and device quota. Updated clients can join across both login formats. Update the receiving desktop and Hub first. Older desktops may require the original login to verify a join request. The new password is an additional credential, not a reset. The original login is still valid. Disabling the user invalidates both. Recreating the same username does not recover the previous credentials. Keep the data directory private. The supplemental record includes a salt, verifier and the original credential encrypted with AES-GCM under a key derived from the supplemental credential. The portal needs the matching credential to sign grants for computers registered with either login.

## 管理接口

控制连接为 TLS 上的 HTTP/1.1。客户端在发出凭据前固定 Hub 的证书指纹。POST 接受 JSON 对象。应用接口错误返回非 2xx 和 `{"error":"…"}`。

| 方法和路径 | Bearer 凭据 | 请求及响应 |
| --- | --- | --- |
| `GET /v1/devices` | 账号 key | `{"devices":[…]}` |
| `POST /v1/register` | 账号 key | `{"name":"…","fingerprint":"…"}` → `{"device":{…},"secret":"…"}`。每次登记分配独立授权。 |
| `POST /v1/revoke` | 账号 key | `{"id":"…"}` → `{"ok":true}` |
| `POST /v1/wait` | 设备密钥 | `{}` → 按到达顺序取一条 `{"stream":"…"}`，或约 20 秒后 `{"stream":null}`。`{"batch":true}` 一次取全部排队的连接（最多 32 条），另附 `"streams":[…]`；旧版 Hub 对此回 400，电脑端随即改回单条 |
| `POST /v1/stream` | 设备密钥 | `{"stream":"…"}`，请求头包含 `Connection: Upgrade` 和 `Upgrade: qingcode-relay`，成功后以 HTTP 101 升级为双向字节流。 |

普通用户登记的电脑还带有 `user`。设备字段为 `id`、`name`、`host`、`port`、`fingerprint`、`online`、`lastSeenAt` 和 `bytes`。Hub 对已启用 HTTP 网页分流的设备返回 `webHttp: true`。设备指纹是电脑 TLS 证书 DER 的 SHA-256，编码为 64 位小写十六进制。时间使用 Unix 毫秒，设备首次连接前为 0。流量为双向转发字节数。长轮询、活跃流和最近 30 秒的设备信号都算在线。每个流 ID 只能由对应的设备密钥领取一次，并在 12 秒后失效。

公网入口按来源 IP 约束连接速率，IPv6 按 /64 计数。每台电脑最多同时占用 64 条待转发或活跃的连接。因限速、电脑离线、连接已满或电脑 12 秒内未领取而断开手机连接时，Hub 按原因每 10 秒最多写一行日志（`relay <原因>: …`，附省略次数），可用 `journalctl -u qingcode-hub` 查看。每条流的每个方向约束在 8 MiB/s，空闲 2 分钟关闭。域名模式还接受独立网页域名的 HTTP 请求，管理接口和 Android 仍走 TLS。

## 本地验收

```sh
go test -race ./...
go vet ./...
go build .
```
