package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// 空作用域只给本机创建的管理员。普通用户按凭据摘要隔离，重建同名用户不继承旧电脑。
var userName = regexp.MustCompile("^[a-z][a-z0-9_-]{0,39}$")

func memberFile(dir, user string) string {
	return filepath.Join(dir, "users", user+".sha256")
}

func createMember(dir, user string) (string, error) {
	if !userName.MatchString(user) {
		return "", errors.New("invalid Hub user name")
	}
	key, err := token()
	if err != nil {
		return "", err
	}
	if err := publishMember(dir, user, key); err != nil {
		return "", err
	}
	return key, nil
}

func publishMember(dir, user, key string) error {
	if !userName.MatchString(user) || !isToken(key) {
		return errors.New("invalid Hub member")
	}
	digest := sha256.Sum256([]byte(key))
	path := memberFile(dir, user)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	// 仅显示一次登录码，不保存用户明文密钥，也不覆盖已存在的授权。
	file, err := os.CreateTemp(filepath.Dir(path), ".member-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if _, err = file.WriteString(hex.EncodeToString(digest[:])); err == nil {
		err = file.Sync()
	}
	if err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	// link 仅在目标不存在时原子发布完整摘要，避免并发创建覆盖授权。
	if err := os.Link(file.Name(), path); err != nil {
		return err
	}
	return nil
}

func readMembers(dataDir string) (map[string]string, error) {
	dir := filepath.Join(dataDir, "users")
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		entries, err = nil, nil
	}
	if err != nil {
		return nil, err
	}
	users := make(map[string]string)
	for _, entry := range entries {
		user, ok := strings.CutSuffix(entry.Name(), ".sha256")
		if !ok || !userName.MatchString(user) {
			continue
		}
		data, err := readPrivate(memberFile(dataDir, user))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if _, ok := decodeHex(string(data), 32); ok {
			users[string(data)] = user
		}
	}
	return users, nil
}

func (h *hub) reloadMembers() error {
	h.membersMu.Lock()
	defer h.membersMu.Unlock()
	users, err := readMembers(h.cfg.data)
	if err != nil {
		return err
	}
	passwords := readPasswords(h.cfg.data, users)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.users = users
	h.passwords = passwords
	h.sweepMembersLocked()
	return nil
}

func (h *hub) sweepMembersLocked() {
	h.sweepPortalLocked()
	for _, d := range h.devices {
		if d.Scope != "" && h.users[d.Scope] == "" {
			delete(h.devices, d.ID)
			h.disconnectLocked(d)
			h.dirty = true
		}
	}
}

func (h *hub) accountScope(auth [32]byte) (string, bool) {
	if subtle.ConstantTimeCompare(auth[:], h.accountHash[:]) == 1 {
		return "", true
	}
	scope := hex.EncodeToString(auth[:])
	h.mu.Lock()
	defer h.mu.Unlock()
	if p, ok := h.passwords[scope]; ok && h.users[p.Scope] == p.User {
		return p.Scope, true
	}
	return scope, h.users[scope] != ""
}
