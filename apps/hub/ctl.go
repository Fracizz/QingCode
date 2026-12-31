package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"
)

const cliHelp = `QingCode Hub 管理工具    hubctl <命令>    或    hub ctl <命令>

本地配置（首次添加后自动选中）
  hub add NAME --login-file FILE      验证登录码并保存到本机
  hub list                            列出保存的 Hub，* 表示当前选择
  hub use NAME                        切换默认 Hub
  hub remove NAME --yes               仅移除本地配置

远程管理（默认使用当前 Hub，也可在命令后加 --hub NAME 或 --login-file FILE）
  whoami [--login-file FILE]          核实服务器与账号，可加 --all
  convert --login-file FILE --out FILE [--legacy | --v2]  转换普通用户的登录文件
  identify --account USER             使用预设 QINGCODE_HUB_SERVER 识别普通账号
  identify --account USER@CODE        离线识别短账号，无需密码
  identify --login-file FILE          离线解析短账号或登录文件（未验证）
  status [--all]                      检查连接并统计可见设备
  devices list                        列出设备、用户、在线状态和流量
  devices revoke ID --yes             撤销指定设备的中继授权

服务器本地管理（使用 Hub 服务的系统用户执行）
  users list --data DIR
  users add-password USER --data DIR --out FILE [--v2]
  --v2   推荐用于 IPv4，输出短账号、独立密码和首次核对用的证书指纹
  users create USER --data DIR --host HOST [--port 16003] --out FILE [--short | --legacy | --v2]
  users disable USER --data DIR --yes

命令末尾加 --json 输出 JSON。环境变量 QN_HUB_HOME 指定本地配置目录。
`

type cliOptions struct {
	action, target, profile, file, dir, host, port, out, account string
	all, yes, json, compact, legacy, v2                          bool
	w                                                            io.Writer
}

func runCLI(args []string, w io.Writer) error {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		_, err := io.WriteString(w, cliHelp)
		return err
	}
	c := cliOptions{w: w, action: args[0]}
	args = args[1:]
	if c.action != "status" && c.action != "whoami" && c.action != "identify" && c.action != "convert" && len(args) > 0 {
		c.action += " " + args[0]
		args = args[1:]
	}
	flags := flag.NewFlagSet("hubctl", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.BoolVar(&c.json, "json", false, "")
	switch c.action {
	case "hub add", "hub use", "hub remove", "devices revoke", "users create", "users add-password", "users disable":
		if len(args) == 0 || strings.HasPrefix(args[0], "-") {
			return errors.New("缺少名称或 ID，请查看 hubctl --help")
		}
		c.target, args = args[0], args[1:]
	case "hub list", "devices list", "users list", "status", "whoami", "identify", "convert":
	default:
		return errors.New("未知命令，请查看 hubctl --help")
	}
	if c.action == "status" || c.action == "whoami" {
		flags.BoolVar(&c.all, "all", false, "")
	}
	remote := c.action == "status" || c.action == "whoami" || c.action == "identify" || c.action == "convert" || strings.HasPrefix(c.action, "devices ")
	if remote {
		flags.StringVar(&c.profile, "hub", "", "")
	}
	if remote || c.action == "hub add" {
		flags.StringVar(&c.file, "login-file", "", "")
	}
	if strings.HasPrefix(c.action, "users ") {
		flags.StringVar(&c.dir, "data", "", "")
	}
	if c.action == "identify" {
		flags.StringVar(&c.account, "account", "", "")
	}
	if c.action == "users create" || c.action == "users add-password" || c.action == "convert" {
		flags.BoolVar(&c.v2, "v2", false, "")
	}
	if c.action == "users add-password" {
		flags.StringVar(&c.out, "out", "", "")
	}
	if c.action == "convert" {
		flags.StringVar(&c.out, "out", "", "")
		flags.BoolVar(&c.legacy, "legacy", false, "")
	}
	if c.action == "users create" {
		flags.BoolVar(&c.legacy, "legacy", false, "")
		flags.StringVar(&c.host, "host", "", "")
		flags.StringVar(&c.port, "port", "16003", "")
		flags.BoolVar(&c.compact, "short", false, "")
		flags.StringVar(&c.out, "out", "", "")
	}
	destructive := c.action == "hub remove" || c.action == "devices revoke" || c.action == "users disable"
	if destructive {
		flags.BoolVar(&c.yes, "yes", false, "")
	}
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 {
		return errors.New("参数无效，请查看 hubctl --help")
	}
	if c.v2 && (c.compact || c.legacy) || c.compact && c.legacy {
		return errors.New("--v2、--short 和 --legacy 只能指定一种")
	}
	var empty bool
	flags.Visit(func(f *flag.Flag) {
		if f.Value.String() == "" {
			empty = true
		}
	})
	if empty {
		return errors.New("已指定的参数值不能为空")
	}
	if destructive && !c.yes {
		return errors.New("该操作需要 --yes 确认")
	}
	if strings.HasPrefix(c.action, "users ") {
		return c.users()
	}
	if strings.HasPrefix(c.action, "hub ") && c.action != "hub list" {
		var code string
		if c.action == "hub add" {
			var err error
			code, err = readLogin(c.file)
			if err != nil {
				return err
			}
			login, err := parseLogin(code)
			if err != nil {
				return err
			}
			if _, err = login.devices(); err != nil {
				return err
			}
		}
		if err := changeProfile(c.action, c.target, code); err != nil {
			return err
		}
		return c.done()
	}
	if c.account != "" {
		if userName.MatchString(c.account) && os.Getenv("QINGCODE_HUB_SERVER") != "" {
			c.account += "@" + os.Getenv("QINGCODE_HUB_SERVER")
		}
		if _, _, err := parseAccount(c.account); err != nil || c.file != "" || c.profile != "" {
			return errors.New("请单独指定不含密码的短账号")
		}
		return c.remote(cliStore{Current: "(account)", Hubs: map[string]string{"(account)": c.account}})
	}
	if c.file != "" {
		if c.all || c.profile != "" {
			return errors.New("--login-file 不能与 --hub 或 --all 同用")
		}
		code, err := readLogin(c.file)
		if err != nil {
			return err
		}
		return c.remote(cliStore{Current: "(file)", Hubs: map[string]string{"(file)": code}})
	}
	path, err := storePath()
	if err != nil {
		return err
	}
	s, err := loadStore(path)
	if err != nil {
		return err
	}
	return c.remote(s)
}

func (c cliOptions) done() error {
	if c.json {
		return json.NewEncoder(c.w).Encode(map[string]any{"ok": true, "action": c.action, "target": c.target})
	}
	_, err := fmt.Fprintf(c.w, "%s %s 已完成\n", c.action, c.target)
	return err
}

func (c cliOptions) users() error {
	if c.dir == "" {
		return errors.New("请用 --data 指定服务器 Hub 数据目录")
	}
	if _, err := os.Stat(filepath.Join(c.dir, "account.key")); err != nil {
		return err
	}
	if c.action == "users list" {
		names, err := listUsers(c.dir)
		if err != nil {
			return err
		}
		if c.json {
			return json.NewEncoder(c.w).Encode(names)
		}
		for _, name := range names {
			fmt.Fprintln(c.w, name)
		}
		return nil
	}
	if !userName.MatchString(c.target) {
		return errors.New("用户名需以小写字母开头，仅允许小写字母、数字、下划线和连字符，最长 40 位")
	}
	if c.action == "users add-password" {
		if err := issueMemberPassword(c.dir, c.target, c.out, c.v2); err != nil {
			return err
		}
	} else if c.action == "users create" {
		if !c.compact && !c.legacy && routeSuffix(hubLogin{host: c.host, port: c.port}) != "" {
			c.v2 = true
		}
		if err := createLoginFile(c.dir, c.host, c.port, c.target, c.out, c.compact, c.v2); err != nil {
			return err
		}
	} else if err := os.Remove(memberFile(c.dir, c.target)); err != nil {
		return err
	}
	return c.done()
}

type profileStatus struct {
	Name    string `json:"name"`
	Address string `json:"address"`
	Current bool   `json:"current"`
	*deviceCounts
	Account      string `json:"account,omitempty"`
	ShortAccount string `json:"shortAccount,omitempty"`
	Role         string `json:"role,omitempty"`
	Verified     bool   `json:"verified"`
	Error        string `json:"error,omitempty"`
}

type deviceCounts struct {
	Devices int `json:"devices"`
	Online  int `json:"online"`
}

func (c cliOptions) remote(s cliStore) error {
	if c.all && c.profile != "" {
		return errors.New("--all 和 --hub 不能同时使用")
	}
	names := s.names()
	if !c.all && c.action != "hub list" {
		name := c.profile
		if name == "" {
			name = s.Current
		}
		names = []string{name}
	}
	rows := make([]profileStatus, 0, len(names))
	failed := false
	for _, name := range names {
		login, err := s.login(name)
		var hint string
		if c.action == "identify" || c.action == "hub list" {
			account, _, _ := strings.Cut(s.Hubs[name], ":")
			if parsed, user, e := parseAccount(account); e == nil {
				if c.action == "identify" && account == s.Hubs[name] {
					login, err = parsed, nil
				}
				hint = user
			}
		}
		if err != nil {
			return err
		}
		row := profileStatus{Name: name, Account: hint, Address: login.address(), Current: name == s.Current}
		if c.action == "convert" {
			if c.out == "" {
				return errors.New("请指定 --out")
			}
			if login.fingerprint == "" {
				return errors.New("转换时需要包含完整证书指纹的登录文件")
			}
			var code string
			if c.legacy {
				code = ownerLoginURL(config{listen: ":" + login.port, host: login.host}, identity{account: login.key, fingerprint: login.fingerprint})
			} else {
				result, err := login.list()
				if err != nil {
					return err
				}
				if result.Role != "member" || result.Account == "" {
					return errors.New("请使用支持账号识别的 Hub 和普通用户登录码")
				}
				code = shortAccount(result.Account, login) + ":" + login.key
				if _, pass, found := strings.Cut(s.Hubs[name], ":"); found && len(pass) == 22 {
					code = shortAccount(result.Account, login) + ":" + pass
				}
			}
			if c.v2 {
				code, err = routeFile(code)
				if err != nil {
					return err
				}
			}
			if err := writeLoginFile(c.out, code); err != nil {
				return err
			}
			return c.done()
		}
		if c.action == "devices revoke" {
			if err := login.revoke(c.target); err != nil {
				return err
			}
			return c.done()
		}
		if c.action != "hub list" && c.action != "identify" {
			result, err := login.list()
			var devices []Device
			if err == nil {
				devices = result.Devices
				row.Account, row.Role = result.Account, result.Role
				row.Verified = row.Role == "owner" || row.Role == "member" && row.Account != ""
			}
			if err != nil {
				if !c.all {
					return err
				}
				row.Error = err.Error()
				failed = true
			} else if c.action == "devices list" {
				return c.showDevices(devices)
			}
			if err == nil {
				row.deviceCounts = &deviceCounts{Devices: len(devices)}
				for _, d := range devices {
					if d.Online {
						row.Online++
					}
				}
			}
		}
		if row.Account != "" && routeSuffix(login) != "" && (c.action == "identify" || c.action == "whoami") {
			row.ShortAccount = row.Account + "@" + routeSuffix(login)
		}
		rows = append(rows, row)
	}
	if c.json {
		if err := json.NewEncoder(c.w).Encode(rows); err != nil {
			return err
		}
	} else {
		for _, r := range rows {
			mark := " "
			if r.Current {
				mark = "*"
			}
			fmt.Fprintf(c.w, "%s %s  %s", mark, r.Name, r.Address)
			if r.Role == "owner" {
				fmt.Fprint(c.w, "  管理员")
			} else if r.Account != "" {
				fmt.Fprintf(c.w, "  %s", r.Account)
			} else if r.Error == "" {
				fmt.Fprint(c.w, "  账号未知")
			}
			if r.ShortAccount != "" {
				fmt.Fprintf(c.w, "  v2 %s", r.ShortAccount)
			}
			if !r.Verified && r.Error == "" {
				fmt.Fprint(c.w, "  (未核实)")
			}
			if r.Error != "" {
				fmt.Fprintf(c.w, "  %s", r.Error)
			} else if c.action == "status" {
				fmt.Fprintf(c.w, "  已连接  在线 %d/%d", r.Online, r.Devices)
			}
			fmt.Fprintln(c.w)
		}
		if len(rows) == 0 {
			fmt.Fprintln(c.w, "尚未添加 Hub，请使用 hub add")
		}
	}
	if failed {
		return errors.New("部分 Hub 无法访问")
	}
	return nil
}

func (c cliOptions) showDevices(devices []Device) error {
	if c.json {
		return json.NewEncoder(c.w).Encode(devices)
	}
	if len(devices) == 0 {
		_, err := fmt.Fprintln(c.w, "没有可见设备")
		return err
	}
	t := tabwriter.NewWriter(c.w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(t, "ID\t设备\t用户\t在线\t最近连接\t流量 (B)")
	for _, d := range devices {
		last := "-"
		if d.LastSeenAt > 0 {
			last = time.UnixMilli(d.LastSeenAt).Local().Format(time.DateTime)
		}
		fmt.Fprintf(t, "%s\t%s\t%s\t%t\t%s\t%d\n", d.ID, d.Name, d.User, d.Online, last, d.Bytes)
	}
	return t.Flush()
}
