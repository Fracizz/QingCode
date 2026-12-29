---
name: hubctl
description: 用 hubctl 管理 QingCode Hub。适用于添加或切换本地 Hub 配置、检查多个 Hub 的连接、查看或撤销设备，以及在服务器上创建、列出或停用普通账户。
---

# QingCode Hub 管理

用 `hubctl hub list` 核对名称、地址和当前选择（星号）。未安装 hubctl 时，在仓库的 `apps/hub` 目录用 `go run . ctl` 替代 `hubctl`。完整参数见 `hubctl --help`。

- 查全部状态用 `hubctl status --all --json`。部分连接失败时仍要汇报成功的结果。
- 查指定 Hub 用 `hubctl devices list --hub NAME --json`。单次操作用 `--hub NAME`，用户要求切换默认值时才用 `hubctl hub use NAME`。
- 导入并持久化用 `hubctl hub add NAME --login-file FILE`。首次添加自动选中。`hubctl hub remove NAME --yes` 仅删除本地配置。
- 撤销设备前核对所属 Hub 和完整设备 ID，再用 `hubctl devices revoke ID --hub NAME --yes`。

普通账户管理在目标服务器上以 Hub 服务用户执行。核对实例的数据目录和管理地址，本地选中的 Hub 不影响这些命令。

```sh
hubctl users list --data DIR
hubctl users create USER --data DIR --host HOST --port PORT --out FILE
hubctl users disable USER --data DIR --yes
```

用户名以小写字母开头，只含小写字母、数字、下划线和连字符，最长 40 位。登录码写入新的私有文件，交付时提供文件或路径，不在聊天或日志中打印登录码和本地配置内容。仅在用户明确要求对应操作时使用 `--yes`，停用账户会撤销其全部设备。
