package main

import (
	"errors"
	"os"
	"sort"
)

// 只在服务所在主机管理用户，不向公网增加账户管理接口。
func listUsers(dir string) ([]string, error) {
	members, err := readMembers(dir)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(members))
	for _, name := range members {
		names = append(names, name)
	}
	sort.Strings(names)
	return names, nil
}

func createLoginFile(dir, host, port, user, path string) error {
	if path == "" || host == "" || parsePort(port) == 0 {
		return errors.New("请指定 --host、有效端口和 --out")
	}
	cfg, err := parseConfig([]string{"-host", host, "-listen", ":" + port, "-data", dir, "-login-code", "-user", user})
	if err != nil {
		return err
	}
	id, err := loadIdentity(dir, host, false)
	if err != nil {
		return err
	}
	id.account, err = token()
	if err != nil {
		return err
	}
	// 先确保登录码已经落盘，再发布摘要。写盘失败不应留下无法登录的新用户。
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = file.WriteString(ownerLoginURL(cfg, id) + "\n")
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = publishMember(dir, user, id.account)
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}
