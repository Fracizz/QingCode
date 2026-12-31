package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func callCLI(t *testing.T, success bool, args ...string) string {
	t.Helper()
	var buf bytes.Buffer
	err := runCLI(args, &buf)
	if (err == nil) != success {
		t.Fatalf("unexpected CLI outcome for %s: %v", args[0], err)
	}
	if strings.Contains(buf.String(), "qnhub://") || err != nil && strings.Contains(err.Error(), "qnhub://") {
		t.Fatal("login URL exposed")
	}
	return buf.String()
}

func cliFixture(t *testing.T) (*testHub, string) {
	t.Helper()
	addr := freeAddress(t)
	cfg, err := parseConfig([]string{"-host", "127.0.0.1", "-listen", addr, "-data", t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	h := startTestHub(t, cfg)
	file := filepath.Join(t.TempDir(), "login.txt")
	if err := os.WriteFile(file, []byte(ownerLoginURL(cfg, h.identity)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return h, file
}

func TestCLIProfiles(t *testing.T) {
	t.Setenv("QN_HUB_HOME", filepath.Join(t.TempDir(), "store"))
	a, fileA := cliFixture(t)
	b, fileB := cliFixture(t)
	da := a.register(t, "Desktop A", strings.Repeat("a", 64))
	db := b.register(t, "Desktop B", strings.Repeat("b", 64))
	callCLI(t, true, "hub", "add", "GSS", "--login-file", fileA)
	callCLI(t, true, "hub", "add", "公网服务器", "--login-file", fileB)
	callCLI(t, false, "hub", "add", "GSS", "--login-file", fileB)
	if err := os.Remove(fileA); err != nil {
		t.Fatal(err)
	}
	path, _ := storePath()
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("unsafe or missing store")
	}
	list := callCLI(t, true, "hub", "list", "--json")
	if strings.Contains(list, a.identity.account) || strings.Contains(list, b.identity.account) || strings.Contains(list, "devices") || !strings.Contains(list, "公网服务器") {
		t.Fatal("unexpected profile output")
	}
	if got := callCLI(t, true, "devices", "list"); !strings.Contains(got, da.Device.ID) || strings.Contains(got, db.Device.ID) {
		t.Fatal("wrong default")
	}
	callCLI(t, true, "hub", "use", "公网服务器")
	if got := callCLI(t, true, "devices", "list", "--hub", "GSS", "--json"); !strings.Contains(got, da.Device.ID) || !json.Valid([]byte(got)) {
		t.Fatal("wrong explicit profile")
	}
	if got := callCLI(t, true, "devices", "list"); !strings.Contains(got, db.Device.ID) {
		t.Fatal("default was not saved")
	}
	if got := callCLI(t, true, "status", "--all", "--json"); strings.Count(got, `"devices":1`) != 2 || strings.Count(got, `"current":true`) != 1 {
		t.Fatal("bad multi-Hub summary")
	}
	callCLI(t, false, "devices", "revoke", db.Device.ID)
	callCLI(t, false, "devices", "revoke", db.Device.ID, "--hub", "", "--yes")
	callCLI(t, false, "devices", "revoke", db.Device.ID, "--hub", "GSS", "--yes")
	if len(b.devices(t)) != 1 {
		t.Fatal("unintended revocation")
	}
	callCLI(t, true, "devices", "revoke", db.Device.ID, "--yes")
	if len(b.devices(t)) != 0 || len(a.devices(t)) != 1 {
		t.Fatal("wrong device revoked")
	}
	a.stop(t)
	if got := callCLI(t, false, "status", "--all", "--json"); !strings.Contains(got, `"error"`) || !strings.Contains(got, `"devices":0`) {
		t.Fatal("lost partial results")
	}
	callCLI(t, false, "hub", "remove", "公网服务器")
	callCLI(t, true, "hub", "remove", "公网服务器", "--yes")
	callCLI(t, false, "status")
	callCLI(t, true, "status", "--login-file", fileB)
	if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	callCLI(t, false, "hub", "remove", "GSS", "--yes")
	if raw, _ := os.ReadFile(path); string(raw) != "{}" {
		t.Fatal("overwrote bad config")
	}
}

func TestCLIUsers(t *testing.T) {
	dir := t.TempDir()
	addr := freeAddress(t)
	cfg, err := parseConfig([]string{"-host", "127.0.0.1", "-listen", addr, "-data", dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = loadIdentity(dir, cfg.host, true); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "gss.txt")
	create := func(user, out string, ok bool) {
		callCLI(t, ok, "users", "create", user, "--data", dir, "--host", cfg.host, "--port", strconv.Itoa(portOf(addr)), "--out", out)
	}
	create("../escape", file, false)
	create("gss", file, true)
	create("other", file, false)
	create("gss", file+".dup", false)
	if _, err := os.Stat(file + ".dup"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("left duplicate login file")
	}
	if got := callCLI(t, true, "users", "list", "--data", dir, "--json"); got != "[\"gss\"]\n" {
		t.Fatal("unexpected user list")
	}
	h := startTestHub(t, cfg)
	ownerDevice := h.register(t, "Other", strings.Repeat("a", 64))
	code, err := readLogin(file)
	if err != nil {
		t.Fatal(err)
	}
	login, err := parseLogin(code)
	if err != nil {
		t.Fatal(err)
	}
	var d registration
	body := `{"name":"Mine","fingerprint":"` + strings.Repeat("c", 64) + `"}`
	if status, err := h.request(context.Background(), http.MethodPost, "/v1/register", login.key, body, &d); err != nil || status != 200 {
		t.Fatalf("registration failed: %v", err)
	}
	if got := callCLI(t, true, "devices", "list", "--login-file", file); !strings.Contains(got, "Mine") || strings.Contains(got, "Other") {
		t.Fatal("member visibility")
	}
	callCLI(t, false, "devices", "revoke", ownerDevice.Device.ID, "--login-file", file, "--yes")
	callCLI(t, false, "users", "disable", "gss", "--data", dir)
	callCLI(t, true, "status", "--login-file", file)
	callCLI(t, true, "users", "disable", "gss", "--data", dir, "--yes")
	h.stop(t)
	startTestHub(t, cfg)
	callCLI(t, false, "status", "--login-file", file)
}

func TestCLIInvalidCredentials(t *testing.T) {
	t.Setenv("QN_HUB_HOME", t.TempDir())
	h, file := cliFixture(t)
	code := ownerLoginURL(h.cfg, h.identity)
	for _, bad := range []string{code + "&key=dup", code + "#extra", code + "&extra=1", strings.Replace(code, h.identity.fingerprint, strings.Repeat("0", 64), 1), strings.Replace(code, h.identity.account, strings.Repeat("A", 43), 1)} {
		if err := os.WriteFile(file, []byte(bad), 0600); err != nil {
			t.Fatal(err)
		}
		var output bytes.Buffer
		err := runCLI([]string{"hub", "add", "wrong", "--login-file", file}, &output)
		if err == nil || strings.Contains(err.Error()+output.String(), h.identity.account) {
			t.Fatal("accepted bad code or leaked key")
		}
	}
	if got := callCLI(t, true, "hub", "list", "--json"); got != "[]\n" {
		t.Fatal("persisted invalid login")
	}
}

func TestShortLoginAndIdentity(t *testing.T) {
	dir := t.TempDir()
	addr := freeAddress(t)
	cfg, err := parseConfig([]string{"-host", "127.0.0.1", "-listen", addr, "-data", dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = loadIdentity(dir, cfg.host, true); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "short")
	callCLI(t, true, "users", "create", "alice", "--data", dir, "--host", cfg.host, "--port", strconv.Itoa(portOf(addr)), "--out", file, "--short")
	code, err := readLogin(file)
	account, password, found := strings.Cut(code, ":")
	if err != nil || !found || len(password) != 22 || strings.Contains(code, cfg.host) {
		t.Fatal("unexpected compact login")
	}
	login, err := parseLogin(code)
	if err != nil || login.address() != addr {
		t.Fatal("login did not round-trip")
	}
	for _, bad := range []string{code + "!", code + ":", account, account + ":bad", "alice@AAAA:" + password, strings.Replace(code, "alice@", "@ ", 1)} {
		if _, err := parseLogin(bad); err == nil {
			t.Fatal("accepted malformed login")
		}
	}
	if err := writeLoginFile(file+".account", account); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(callCLI(t, true, "identify", "--account", account), addr) {
		t.Fatal("short account address")
	}
	callCLI(t, false, "identify", "--account", code)
	offline := callCLI(t, true, "identify", "--login-file", file+".account", "--json")
	if !strings.Contains(offline, addr) || !strings.Contains(offline, `"account":"alice"`) || !strings.Contains(offline, `"verified":false`) {
		t.Fatal("expected unverified endpoint and user")
	}
	h := startTestHub(t, cfg)
	t.Setenv("QINGCODE_HUB_SERVER", strings.TrimPrefix(account, "alice@"))
	if err := writeLoginFile(file+".pair", "alice\r\n"+password); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(callCLI(t, true, "identify", "--account", "alice"), addr) ||
		!strings.Contains(callCLI(t, true, "whoami", "--login-file", file+".pair"), "alice") {
		t.Fatal("plain member login with a preset server")
	}
	callCLI(t, true, "convert", "--login-file", file, "--legacy", "--out", file+".old")
	callCLI(t, false, "convert", "--login-file", file, "--legacy", "--out", file+".old")
	callCLI(t, true, "convert", "--login-file", file+".old", "--out", file+".new")
	for _, path := range []string{file, file + ".old", file + ".new"} {
		got := callCLI(t, true, "whoami", "--login-file", path, "--json")
		if !strings.Contains(got, `"verified":true`) || !strings.Contains(got, `"account":"alice"`) || !strings.Contains(got, addr) || strings.Contains(got, password) || strings.Contains(got, login.key) {
			t.Fatal("wrong identity or leaked secret")
		}
	}
	if err := writeLoginFile(file+".owner", ownerLoginURL(cfg, h.identity)); err != nil {
		t.Fatal(err)
	}
	if got := callCLI(t, true, "whoami", "--login-file", file+".owner", "--json"); !strings.Contains(got, `"role":"owner"`) {
		t.Fatal("owner not identified")
	}
}

func TestLoginCompatibilityVector(t *testing.T) {
	l, err := parseLogin("alice@PoOrq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urqzIwMy4wLjExMy4yNA:AAECAwQFBgcICQoLDA0ODw")
	if err != nil || l.address() != "203.0.113.24:16003" || l.key != "9KbgseC1CCn_RpgVtoktYYbP-Qb_jQvU9xtcjiHZuA8" || l.fingerprint != strings.Repeat("ab", 32) {
		t.Fatal("client login mismatch")
	}
}
