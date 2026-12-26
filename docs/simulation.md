# QingCode 本地模拟测试平台

在仓库根运行。需要 Linux、Node ≥ 22.12、Go ≥ 1.22、`unshare`、`ip`、已安装的仓库依赖和要测试的 CLI。系统要允许创建用户、网络和 PID 命名空间。脚本不安装 CLI，不读取日常登录配置。它使用一次性 HOME 和占位配置，模型请求只到本地，无法隔离时退出。构建和运行共用本次临时目录，系统临时盘不足 256 MiB 时改用 `/var/tmp`。

## 自动回归

```sh
node scripts/simulate.mjs run
node scripts/simulate.mjs run claude pi --repeat 3
node scripts/simulate.mjs run --repeat 10 --report ./hub-delivery.json
```

默认跑 Codex、Claude SDK、pi。每轮每种 Agent 跑两个独立对话，复用同一节点、Hub 和临时账户。脚本从源码构建 Go Hub 和 Server，模拟手机与桌面分别用一次性链接加入。手机通过 Hub 的 TLS 中继访问节点网关的 RPC 和事件流，桌面通过同一个 Hub 订阅 daemon 事件。模型服务按三种 API 分别返回带唯一标记的流式文本。

| 场景 | 通过条件 |
| --- | --- |
| `live` | 手机创建并发送，手机和桌面收到相同的完整增量正文、同一轮次且各有一个完成事件。模型收到一次指定输入。 |
| `reconnect` | 模型收到请求后暂停。确认手机走 Hub，记录游标并断开事件流。节点确认手机离线后放行模型，桌面完成后手机按游标重新接入，核对回放正文和结束标记。用原操作 ID 再提交，须返回同一轮次且模型仍只收到一次。 |

终端显示每项结果和 JSON 报告路径。默认报告写在临时目录旁边，指定路径时使用新文件。报告包含 Server 和 CLI 版本、轮次、场景、模型接口、请求数、双端接收方式及失败原因。要求的 CLI 缺失会记为 `skipped`，跳过、失败或模型代理记录到外连都会返回非零。此入口单独运行，不随 `pnpm check` 执行。

## 常驻联调

```sh
node scripts/simulate.mjs serve --port 16003 --delay-ms 1500
```

1. 端口可省略，默认自动分配。启动成功后终端只显示回环端口和加入链接文件路径。以测试账户运行，使用独立客户端资料，勿退出日常账户或导入真实项目。网络和进程已隔离，文件系统仍与宿主共享。
2. 本机桌面从文件复制链接，在账户入口加入。每次成功后重新读取同一文件给下一台设备。链接仅用一次，最长五分钟有效。测试账户只登记已有的模拟节点。
3. 另一台电脑可将自己的同一端口通过 SSH 转发到运行平台的机器。Android 可在连接手机的电脑上用 USB 转发。以下示例都以 16003 为例，保持两侧端口一致。仅在对应设备上按需操作。

```sh
ssh -N -L 16003:127.0.0.1:16003 user@simulation-host
adb reverse tcp:16003 tcp:16003
```

4. 在测试设备加入后选择 **QingCode Simulation → Simulation**，用结构化对话发送合成文本。预期回复为 `fixture ok`。`--delay-ms` 控制回复前的延迟，范围为 0 到 60000，默认 0。可在等待期间断开再恢复客户端。只有模拟节点内启动的 Agent 使用本地模型。
5. 用 Ctrl+C 结束平台，脚本清理 Hub、节点、Agent、临时项目和加入链接。客户端的测试账户和外部转发独立于平台。若设置了上述 USB 转发，结束后可用 `adb reverse --remove tcp:16003` 移除，SSH 转发在对应终端按 Ctrl+C 结束。

## 覆盖边界和扩展

- 自动回归覆盖协议客户端、真实本地 Hub、节点网关、daemon 和 CLI。需另行验收 Electron 界面、Android 原生桥、真机切网及公网 Hub。该 IP 入口供桌面和 Android 账户加入，浏览器 HTTPS 需要独立域名和证书。
- [入口](../scripts/simulate.mjs)管理构建与隔离。[平台](../packages/server/test/simulation/platform.mjs)负责临时账户、节点与场景调度。[协议客户端](../packages/server/test/simulation/clients.mjs)处理加入、登录、证书核对和事件回放。[送达场景](../packages/server/test/simulation/delivery.mjs)按操作 ID 和模型输入交叉核对。
- 后续场景可给 [本地模型](../packages/server/test/loopback-model.mjs) 传入响应步骤，控制文本、等待条件、延迟、HTTP 错误和 Claude 工具调用。当前 Hub 回归只跑上表两项。终端、唤醒、限额、停止和排队等专项仍用 [T68](tasks/T68-real-cli-fake-model-tests.md) 的独立入口。
