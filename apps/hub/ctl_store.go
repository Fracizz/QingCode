package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
)

var profileName = regexp.MustCompile(`^[\pL\pN][\pL\pN_.-]{0,63}$`)

// 配置包含登录码。展示时只构造允许输出的字段，不直接序列化到终端。
type cliStore struct {
	Current string            `json:"current"`
	Hubs    map[string]string `json:"hubs"`
}

func storePath() (string, error) {
	dir := os.Getenv("QN_HUB_HOME")
	if dir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		// Windows 避免把登录码写到漫游配置目录。
		if runtime.GOOS == "windows" && os.Getenv("LOCALAPPDATA") != "" {
			base = os.Getenv("LOCALAPPDATA")
		}
		dir = filepath.Join(base, "qingcode", "hubctl")
	}
	return filepath.Join(dir, "config.json"), nil
}

func loadStore(path string) (cliStore, error) {
	var s cliStore
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return cliStore{Hubs: make(map[string]string)}, nil
	}
	if err != nil {
		return s, err
	}
	if !info.Mode().IsRegular() || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return s, errors.New("本地配置必须为仅本人可读写的普通文件")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return s, err
	}
	invalid := errors.New("本地 Hub 配置损坏，未覆盖原文件")
	if json.Unmarshal(data, &s) != nil || s.Hubs == nil || (s.Current != "" && s.Hubs[s.Current] == "") {
		return s, invalid
	}
	for name, code := range s.Hubs {
		if _, err := parseLogin(code); err != nil || !profileName.MatchString(name) {
			return s, invalid
		}
	}
	return s, nil
}

func (s cliStore) names() []string {
	names := make([]string, 0, len(s.Hubs))
	for name := range s.Hubs {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func (s cliStore) login(name string) (hubLogin, error) {
	if name == "" {
		return hubLogin{}, errors.New("未选择 Hub，请先 hub add、hub use 或指定 --hub")
	}
	code, ok := s.Hubs[name]
	if !ok {
		return hubLogin{}, errors.New("找不到该本地 Hub 配置")
	}
	return parseLogin(code)
}

// 只在本地修改期间持锁，避免两个终端同时更新时丢失配置。
func changeProfile(action, name, code string) error {
	if !profileName.MatchString(name) {
		return errors.New("名称限 1–64 位字母、数字、点、下划线或连字符，以字母或数字开头")
	}
	path, err := storePath()
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("无法锁定配置: %w", err)
	}
	defer os.Remove(lock.Name())
	lock.Close()
	s, err := loadStore(path)
	if err != nil {
		return err
	}
	_, exists := s.Hubs[name]
	switch action {
	case "hub add":
		if exists {
			return errors.New("同名配置已存在，请换一个名称")
		}
		s.Hubs[name] = code
		if len(s.Hubs) == 1 {
			s.Current = name
		}
	case "hub use", "hub remove":
		if !exists {
			return errors.New("找不到该本地 Hub 配置")
		}
		if action == "hub use" {
			s.Current = name
		} else {
			delete(s.Hubs, name)
			if s.Current == name {
				s.Current = ""
			}
		}
	default:
		return errors.New("未知配置操作")
	}
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return writePrivate(path, raw)
}
