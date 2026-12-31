package main

import (
	"errors"
	"os"
	"sort"
)

// The CLI operates directly on the local Hub data directory.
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

func createLoginFile(dir, host, port, user, path string, compact, v2 bool) error {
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
	var code string
	if compact || v2 {
		code, id.account, err = newShortLogin(user, hubLogin{host: host, port: port, fingerprint: id.fingerprint})
	} else {
		id.account, err = token()
		code = ownerLoginURL(cfg, id)
	}
	if err != nil {
		return err
	}
	if v2 {
		code, err = routeFile(code)
		if err != nil {
			return err
		}
	}
	// 先确保登录码已经落盘，再发布摘要。写盘失败不应留下无法登录的新用户。
	if err := writeLoginFile(path, code); err != nil {
		return err
	}
	if err := publishMember(dir, user, id.account); err != nil {
		os.Remove(path)
		return err
	}
	return nil
}

func writeLoginFile(path, code string) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = file.WriteString(code + "\n")
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}
