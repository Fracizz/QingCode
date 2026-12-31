package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestAdminChangeAndRecovery(t *testing.T) {
	a := startAdminTest(t)
	code := ownerLoginURL(a.h.cfg, identity{account: a.owner, fingerprint: a.h.fingerprint})
	change := map[string]string{"current": "wrong", "password": "管理员密码 #1"}
	a.call("password", change, 403, nil)
	change["current"] = code
	a.call("password", change, 200, nil)
	a.call("overview", nil, 401, nil)
	var session struct{ Session string }
	a.call("login", map[string]string{"code": change["password"]}, 200, &session)
	a.session = session.Session
	a.call("password", map[string]string{"current": change["password"], "password": "second password"}, 200, nil)
	a.call("login", map[string]string{"code": change["password"]}, 401, nil)
	a.login()
	a.call("overview", nil, 200, nil)
	h, err := openHub(a.h.cfg, a.owner)
	if err != nil || !h.validAdminCredential("second password") {
		t.Fatal("password did not persist")
	}
	other, err := token()
	if err != nil {
		t.Fatal(err)
	}
	h, err = openHub(a.h.cfg, other)
	if err != nil || h.validAdminCredential("second password") {
		t.Fatal("wrong owner binding")
	}
}

func TestMemberPasswordRotation(t *testing.T) {
	a := startAdminTest(t)
	var cookie *http.Cookie
	post := func(path string, body map[string]string, status int) *httptest.ResponseRecorder {
		t.Helper()
		raw, _ := json.Marshal(body)
		origin := "https://" + a.h.portalHost()
		req := httptest.NewRequest("POST", origin+path, bytes.NewReader(raw))
		req.URL.Scheme, req.URL.Host = "", ""
		req.Header.Set("Origin", origin)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		a.h.ServeHTTP(w, req)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s returned %d, expected %d and no-store", path, w.Code, status)
		}
		return w
	}
	var created struct{ Account, Password, Code string }
	a.call("users/create", map[string]string{"user": "alice", "note": "profile"}, 200, &created)
	if created.Account != "alice"+a.h.accountSuffix() || len(created.Password) != 22 {
		t.Fatal("missing portable account")
	}
	old := passwordKey("alice", created.Password)
	scope := digestKey(old)
	if _, _, err := a.h.register(scope, "Office", strings.Repeat("c", 64), false); err != nil {
		t.Fatal(err)
	}
	input := map[string]string{"current": "wrong", "password": " 自定义:密码@# "}
	post("/web/hub/password", input, 401)
	login := map[string]string{"account": created.Account, "password": created.Password}
	cookie = post("/web/hub/login", login, 200).Result().Cookies()[0]
	post("/web/hub/password", input, 403)
	input["current"] = created.Password
	post("/web/hub/password", input, 200)
	post("/web/hub/password", input, 401)
	post("/web/hub/login", login, 401)
	if _, ok := a.h.accountScope(sha256.Sum256([]byte(old))); ok {
		t.Fatal("old token remains valid")
	}
	login["password"] = input["password"]
	post("/web/hub/login", login, 200)
	post("/v1/password", map[string]string{"user": "bob", "password": login["password"]}, 401)
	post("/v1/password", map[string]string{"user": "alice", "password": a.owner}, 401)
	var result struct{ Key string }
	w := post("/v1/password", map[string]string{"user": "alice", "password": login["password"]}, 200)
	if json.Unmarshal(w.Body.Bytes(), &result) != nil || !isToken(result.Key) {
		t.Fatal("invalid native credential")
	}
	var out struct {
		Users   []adminMember
		Devices []Device
	}
	raw := a.call("overview", nil, 200, &out)
	if strings.Contains(raw, login["password"]) || strings.Contains(raw, result.Key) || len(out.Users) != 1 || out.Users[0].Note != "profile" || len(out.Devices) != 0 {
		t.Fatal("invalid overview after change")
	}
	next := map[string]string{"user": "alice", "version": memberVersion(scope), "password": strings.Repeat("A", 22)}
	a.call("users/password", next, 409, nil)
	next["version"] = out.Users[0].Version
	a.call("users/password", next, 200, nil)
	if _, err := os.Stat(saltPath(a.h.cfg.data, digestKey(result.Key))); !os.IsNotExist(err) {
		t.Fatal("old salt not removed")
	}
	post("/web/hub/login", login, 401)
	if err := a.h.reloadMembers(); err != nil {
		t.Fatal(err)
	}
	login["password"] = next["password"]
	post("/web/hub/login", login, 200)
	a.call("users/create", map[string]string{"user": "bob", "password": next["password"]}, 200, nil)
	one, two := a.h.memberKey("alice", next["password"]), a.h.memberKey("bob", next["password"])
	if one == "" || two == "" || one == two {
		t.Fatal("password isolation failed")
	}
}
