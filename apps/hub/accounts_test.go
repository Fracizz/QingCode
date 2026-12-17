package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestMemberIsolationAndDisable(t *testing.T) {
	cfg := config{data: t.TempDir(), domain: "relay.example.test", firstPort: 443}
	owner, err := token()
	if err != nil {
		t.Fatal(err)
	}
	create := func(name string) string {
		key, err := createMember(cfg.data, name)
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	alice, bob := create("alice"), create("bob")
	for _, name := range []string{"alice", "../escape", "", "x/y"} {
		if _, err := createMember(cfg.data, name); err == nil {
			t.Fatal("unsafe or duplicate member accepted")
		}
	}
	h, err := openHub(cfg, owner)
	if err != nil {
		t.Fatal(err)
	}
	call := func(key, path, data string, status int, out any) {
		t.Helper()
		method := http.MethodPost
		if data == "" {
			method = http.MethodGet
		}
		r := httptest.NewRequest(method, "/v1/"+path, strings.NewReader(data))
		r.Header.Set("Authorization", "Bearer "+key)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s: got %d, want %d", path, w.Code, status)
		}
		if out != nil {
			if err := json.Unmarshal(w.Body.Bytes(), out); err != nil {
				t.Fatal(err)
			}
		}
	}
	var a, b registration
	body := `{"name":"desktop","fingerprint":"` + strings.Repeat("a", 64) + `"}`
	call(alice, "register", body, 200, &a)
	call(bob, "register", body, 200, &b)
	h, err = openHub(cfg, owner)
	if err != nil {
		t.Fatal(err)
	}
	list := func(key string, n int) {
		t.Helper()
		var data struct{ Devices []Device }
		call(key, "devices", "", 200, &data)
		if len(data.Devices) != n {
			t.Fatalf("expected %d devices", n)
		}
	}
	list(alice, 1)
	list(bob, 1)
	list(owner, 2)
	call(bob, "revoke", `{"id":"`+a.Device.ID+`"}`, 404, nil)
	call(a.Secret, "devices", "", 401, nil)
	d := h.devices[a.Device.ID]
	if d == nil {
		t.Fatal("cross-user revoke")
	}
	result := make(chan error, 1)
	go func() {
		_, err := h.waitForStream(context.Background(), d, false)
		result <- err
	}()
	if err := os.Remove(memberFile(cfg.data, "alice")); err != nil {
		t.Fatal(err)
	}
	newKey := create("alice")
	if err := h.reloadMembers(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		if err != errDeviceRevoked {
			t.Fatalf("unexpected poll result %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("old poll still running")
	}
	call(alice, "devices", "", 401, nil)
	call(a.Secret, "wait", "{}", 401, nil)
	list(newKey, 0)
	list(owner, 1)
	list(bob, 1)
	call(owner, "revoke", `{"id":"`+b.Device.ID+`"}`, 200, nil)
	list(bob, 0)
}
