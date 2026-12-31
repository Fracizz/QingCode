package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAddMemberPassword(t *testing.T) {
	dir := t.TempDir()
	cfg, err := parseConfig([]string{"-host", "127.0.0.1", "-listen", freeAddress(t), "-data", dir})
	if err != nil {
		t.Fatal(err)
	}
	old, err := createMember(dir, "alice")
	if err != nil {
		t.Fatal(err)
	}
	other, err := createMember(dir, "other")
	if err != nil {
		t.Fatal(err)
	}
	h := startTestHub(t, cfg)
	out := filepath.Join(t.TempDir(), "extra")
	scope := digestKey(old)
	file := passwordFile(dir, scope)
	done := make(chan error, 1)
	go func() { done <- addMemberPassword(dir, "alice", out) }()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if data, err := readPrivate(file + ".request"); err == nil && len(data) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("missing enrollment request")
		}
		time.Sleep(10 * time.Millisecond)
	}
	login := hubLogin{host: cfg.host, port: strings.Split(cfg.listen, ":")[1], fingerprint: h.identity.fingerprint, key: other}
	if _, err = login.devices(); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("wrong member enrolled")
	}
	login.key = old
	if _, err = login.devices(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second * 3):
		t.Fatal("enrollment failed")
	}
	code, err := readLogin(out)
	if err != nil {
		t.Fatal(err)
	}
	extra, err := parseLogin(code)
	if err != nil || extra.key == old {
		t.Fatal("invalid supplemental login")
	}
	data, err := readPrivate(file)
	if err != nil || bytes.Contains(data, []byte(old)) || bytes.Contains(data, []byte(extra.key)) || bytes.Contains(data, []byte(strings.Split(code, ":")[1])) {
		t.Fatal("unexpected credential storage")
	}
	if _, err = os.Lstat(file + ".issued"); !os.IsNotExist(err) {
		t.Fatal("delivery file left behind")
	}
	callCLI(t, false, "users", "add-password", "alice", "--data", dir, "--out", out+".dup")
	users, _ := readMembers(dir)
	p := readPasswords(dir, users)[digestKey(extra.key)]
	for _, key := range []string{old, extra.key} {
		a, b, ok := p.grantKeys(key)
		if !ok || a != old || b != extra.key {
			t.Fatal("grant keys not preserved")
		}
	}
	if _, _, ok := p.grantKeys(other); ok {
		t.Fatal("foreign member accepted")
	}
	p.Wrapped[0] ^= 1
	if _, _, ok := p.grantKeys(extra.key); ok {
		t.Fatal("corrupt wrap accepted")
	}
	h.stop(t)
	h = startTestHub(t, cfg)
	if _, err = extra.devices(); err != nil {
		t.Fatal(err)
	}
	if _, err = login.devices(); err != nil {
		t.Fatal(err)
	}
	h.stop(t)
	callCLI(t, true, "users", "disable", "alice", "--data", dir, "--yes")
	if _, err = createMember(dir, "alice"); err != nil {
		t.Fatal(err)
	}
	startTestHub(t, cfg)
	if _, err = extra.devices(); err == nil {
		t.Fatal("inherited additional password")
	}
	if _, err = login.devices(); err == nil {
		t.Fatal("inherited original password")
	}
}
