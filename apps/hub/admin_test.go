package main

import (
	"crypto/sha256"
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

type adminTest struct {
	*testing.T
	h              *hub
	owner, session string
}

func startAdminTest(t *testing.T) *adminTest {
	t.Helper()
	cfg, err := parseConfig([]string{"-host", "127.0.0.1", "-data", t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	owner, err := token()
	if err != nil {
		t.Fatal(err)
	}
	h, err := openHub(cfg, owner)
	if err != nil {
		t.Fatal(err)
	}
	h.fingerprint = strings.Repeat("a", 64)
	a := &adminTest{T: t, h: h, owner: owner}
	a.login()
	return a
}

func (a *adminTest) login() {
	a.Helper()
	code := ownerLoginURL(a.h.cfg, identity{account: a.owner, fingerprint: a.h.fingerprint})
	var out struct{ Session string }
	a.call("login", map[string]string{"code": code}, 200, &out)
	if !isToken(out.Session) || out.Session == a.owner {
		a.Fatal("expected independent admin session")
	}
	a.session = out.Session
}

func (a *adminTest) call(path string, in any, status int, out any) string {
	a.Helper()
	raw, err := json.Marshal(in)
	if err != nil {
		a.Fatal(err)
	}
	origin := "https://" + a.h.portalHost()
	req := httptest.NewRequest("POST", origin+"/admin/api/"+path, strings.NewReader(string(raw)))
	req.URL.Scheme, req.URL.Host = "", ""
	req.Header.Set("Origin", origin)
	if a.session != "" {
		req.Header.Set("Authorization", "Bearer "+a.session)
	}
	w := httptest.NewRecorder()
	a.h.ServeHTTP(w, req)
	if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
		a.Fatalf("%s returned %d, expected %d and no-store", path, w.Code, status)
	}
	if out != nil {
		if err := json.Unmarshal(w.Body.Bytes(), out); err != nil {
			a.Fatal(err)
		}
	}
	return w.Body.String()
}

func TestAdminBoundary(t *testing.T) {
	a := startAdminTest(t)
	h := a.h
	origin := "https://" + h.portalHost()
	for _, path := range []string{"/admin/", "/admin/admin.css", "/admin/admin.js", "/admin/icon.svg"} {
		req := httptest.NewRequest("GET", origin+path, nil)
		req.URL.Scheme, req.URL.Host = "", ""
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != 200 || w.Body.Len() == 0 || w.Header().Get("Content-Security-Policy") == "" {
			t.Fatalf("missing asset %s", path)
		}
		if path == "/admin/" {
			for _, hint := range []string{`autocomplete="username"`, `autocomplete="current-password"`, `name="password"`} {
				if !strings.Contains(w.Body.String(), hint) {
					t.Fatalf("missing password manager hint %s", hint)
				}
			}
		}
	}
	for _, tc := range []struct {
		method, url, from string
		status            int
	}{
		{"POST", origin, "", 403}, {"POST", origin, "https://wrong.test", 403}, {"POST", "https://wrong.test", origin, 404},
		{"POST", "http://" + h.portalHost(), origin, 404}, {"GET", origin, origin, 405}, {"POST", origin, origin, 401},
	} {
		r := httptest.NewRequest(tc.method, tc.url+"/admin/api/overview", nil)
		r.URL.Scheme, r.URL.Host = "", ""
		r.Header.Set("Origin", tc.from)
		h.sessions["portal"] = &portalSession{expires: time.Now().Add(time.Hour)}
		r.AddCookie(h.browserCookie("portal", 0))
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatalf("request %+v got %d", tc, w.Code)
		}
	}
	var user struct{ Code string }
	a.call("users/create", adminMember{User: "alice"}, 200, &user)
	login, err := parseLogin(user.Code)
	if err != nil {
		t.Fatal(err)
	}
	for _, code := range []string{user.Code, ownerLoginURL(h.cfg, identity{account: login.key, fingerprint: h.fingerprint}), ownerLoginURL(h.cfg, identity{account: a.owner, fingerprint: strings.Repeat("b", 64)})} {
		a.call("login", map[string]string{"code": code}, 401, nil)
	}
	id := a.session
	for _, key := range []string{"", login.key, "portal"} {
		a.session = key
		for _, path := range []string{"overview", "users/create", "users/update", "users/delete", "devices/rename", "devices/revoke"} {
			a.call(path, nil, 401, nil)
		}
	}
	a.session = id
	a.call("logout", nil, 200, nil)
	a.call("overview", nil, 401, nil)
	a.login()
	h.adminSessions[a.session] = time.Now().Add(-time.Second)
	a.call("overview", nil, 401, nil)
}

func TestAdminMemberCRUD(t *testing.T) {
	a := startAdminTest(t)
	var result struct{ Code string }
	a.call("users/create", adminMember{User: "../owner"}, 400, nil)
	a.call("users/create", adminMember{User: "alice", memberProfile: memberProfile{DisplayName: "Alice"}}, 200, &result)
	a.call("users/create", adminMember{User: "alice"}, 409, nil)
	login, err := parseLogin(result.Code)
	if err != nil {
		t.Fatal(err)
	}
	key := sha256.Sum256([]byte(login.key))
	scope, ok := a.h.accountScope(key)
	if !ok || scope == "" {
		t.Fatal("not a member")
	}
	d, secret, err := a.h.register(scope, "workstation", strings.Repeat("c", 64), false)
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Users   []adminMember
		Devices []Device
	}
	raw := a.call("overview", nil, 200, &data)
	for _, sensitive := range []string{a.owner, scope, result.Code, login.key, secret, digestKey(secret)} {
		if strings.Contains(raw, sensitive) {
			t.Fatal("overview leaked credentials")
		}
	}
	if len(data.Users) != 1 || data.Users[0].DisplayName != "Alice" || data.Users[0].Version == "" || len(data.Devices) != 1 || data.Devices[0].User != "alice" {
		t.Fatal("unexpected overview")
	}
	user := data.Users[0]
	user.Note = "研发组"
	user.DisplayName = "Alice Chen"
	a.call("users/update", user, 200, nil)
	a.call("devices/rename", map[string]string{"id": d.ID, "name": "Office"}, 200, nil)
	h, err := openHub(a.h.cfg, a.owner)
	if err != nil {
		t.Fatal(err)
	}
	h.fingerprint = a.h.fingerprint
	a.h = h
	a.call("overview", nil, 401, nil)
	a.login()
	a.call("overview", nil, 200, &data)
	if len(data.Users) != 1 || data.Users[0] != user || len(data.Devices) != 1 || data.Devices[0].Name != "Office" {
		t.Fatal("restart lost edits")
	}
	if current, ok := h.accountScope(key); !ok || current != scope {
		t.Fatal("edit broke existing login")
	}
	h.sessions["alice"] = &portalSession{scope: scope, expires: time.Now().Add(time.Hour)}
	other, _, err := h.register("", "Owner", strings.Repeat("b", 64), false)
	if err != nil {
		t.Fatal(err)
	}
	a.call("users/delete", user, 200, nil)
	if _, ok := h.accountScope(key); ok || h.sessions["alice"] != nil || h.findDevice(sha256.Sum256([]byte(secret))) != nil || len(h.listDevices("")) != 1 {
		t.Fatal("delete failed to isolate and revoke")
	}
	a.call("users/create", adminMember{User: "alice"}, 200, nil)
	a.call("users/delete", user, 409, nil)
	a.call("users/update", user, 409, nil)
	a.call("overview", nil, 200, &data)
	if len(data.Users) != 1 || data.Users[0].Note != "" || data.Users[0].Version == user.Version {
		t.Fatal("recreated account inherited old data")
	}
	a.call("devices/revoke", map[string]string{"id": other.ID}, 200, nil)
	a.call("devices/rename", map[string]string{"id": other.ID, "name": "gone"}, 404, nil)
}

func TestAdminDoesNotOverwriteCLIChanges(t *testing.T) {
	a := startAdminTest(t)
	key, err := createMember(a.h.cfg.data, "bob")
	if err != nil {
		t.Fatal(err)
	}
	a.call("users/create", adminMember{User: "bob"}, 409, nil)
	if err := a.h.reloadMembers(); err != nil {
		t.Fatal(err)
	}
	var data struct{ Users []adminMember }
	a.call("overview", nil, 200, &data)
	if len(data.Users) != 1 || data.Users[0].User != "bob" {
		t.Fatal("missing CLI user")
	}
	a.call("users/update", map[string]string{"user": "bob", "version": data.Users[0].Version, "note": "hello"}, 200, nil)
	// Simulate a CLI deletion immediately followed by a web creation.
	if err := os.Remove(memberFile(a.h.cfg.data, "bob")); err != nil {
		t.Fatal(err)
	}
	a.call("users/create", adminMember{User: "bob"}, 200, nil)
	a.call("users/delete", data.Users[0], 409, nil)
	if _, ok := a.h.accountScope(sha256.Sum256([]byte(key))); ok {
		t.Fatal("old login survived recreation")
	}
	a.call("overview", nil, 200, &data)
	if len(data.Users) != 1 || data.Users[0].Note != "" {
		t.Fatal("stale CLI member")
	}
	a.call("users/delete", data.Users[0], 200, nil)
	users, err := listUsers(a.h.cfg.data)
	if err != nil || len(users) != 0 {
		t.Fatal("CLI still sees deleted account")
	}
}
