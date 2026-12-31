package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestRouteCodec(t *testing.T) {
	const suffix = "2fwAAAT6DB"
	local := hubLogin{host: "127.0.0.1", port: "16003"}
	if routeSuffix(local) != suffix {
		t.Fatal("route differs from client vector")
	}
	for _, bad := range []string{"2fwAAAT6DC", "2fwAAAT6D", "1fwAAAT6DB", "2fwAAAT6D!", "2fwAAAT6DB!"} {
		if _, _, err := parseAccount("xf@" + bad); err == nil {
			t.Fatal("accepted bad route")
		}
	}
	for _, l := range []hubLogin{{host: "127.0.0.1", port: "0"}, {host: "::1", port: "443"}, {host: "hub.example", port: "443"}} {
		if routeSuffix(l) != "" {
			t.Fatal("encoded unsupported endpoint")
		}
	}
}

func TestSameNameOnTwoHubs(t *testing.T) {
	t.Setenv("QN_HUB_HOME", t.TempDir())
	files := make([]string, 2)
	accounts := make([]string, 2)
	for i, name := range []string{"office", "home"} {
		dir, addr := t.TempDir(), freeAddress(t)
		cfg, err := parseConfig([]string{"-host", "127.0.0.1", "-listen", addr, "-data", dir})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := loadIdentity(dir, cfg.host, true); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(t.TempDir(), "member")
		files[i] = file
		callCLI(t, true, "users", "create", "xf", "--data", dir, "--host", cfg.host, "--port", strconv.Itoa(portOf(addr)), "--out", file)
		h := startTestHub(t, cfg)
		data, err := os.ReadFile(file)
		lines := strings.Split(strings.TrimSpace(string(data)), "\n")
		if err != nil || len(lines) != 3 || len(lines[0]) != 13 || len(lines[1]) != 22 || lines[2] != h.identity.fingerprint {
			t.Fatal("unexpected v2 output")
		}
		accounts[i] = lines[0]
		if !strings.Contains(callCLI(t, true, "identify", "--account", lines[0]), addr) {
			t.Fatal("wrong endpoint")
		}
		callCLI(t, true, "hub", "add", name, "--login-file", file)
		callCLI(t, true, "convert", "--login-file", file, "--v2", "--out", file+".new")
		reissued, err := os.ReadFile(file + ".new")
		if err != nil || string(reissued) != string(data) {
			t.Fatal("conversion changed credentials")
		}
		if err := writeLoginFile(file+".wrong", lines[0]+"\n"+lines[1]+"\n"+strings.Repeat("0", 64)); err != nil {
			t.Fatal(err)
		}
		callCLI(t, false, "whoami", "--login-file", file+".wrong")
	}
	if accounts[0] == accounts[1] || strings.Count(callCLI(t, true, "whoami", "--all", "--json"), `"account":"xf"`) != 2 {
		t.Fatal("same-name profiles merged")
	}
	a, _ := os.ReadFile(files[0])
	b, _ := os.ReadFile(files[1])
	parts := strings.Split(string(b), "\n")
	parts[1] = strings.Split(string(a), "\n")[1]
	if err := writeLoginFile(files[0]+".mixed", strings.Join(parts, "\n")); err != nil {
		t.Fatal(err)
	}
	callCLI(t, false, "whoami", "--login-file", files[0]+".mixed")
}
