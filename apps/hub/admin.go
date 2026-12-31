package main

import (
	"crypto/sha256"
	"embed"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

//go:embed admin/index.html admin/admin.css admin/admin.js admin/icon.svg
var adminAssets embed.FS

func (h *hub) admin(w http.ResponseWriter, r *http.Request) {
	if !h.validBrowserRequest(w, r) {
		return
	}
	path := r.URL.Path
	if path == "/admin" {
		http.Redirect(w, r, "/admin/", http.StatusSeeOther)
		return
	}
	if !strings.HasPrefix(path, "/admin/api/") {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		switch path {
		case "/admin/", "/admin/admin.css", "/admin/admin.js", "/admin/icon.svg":
			http.FileServerFS(adminAssets).ServeHTTP(w, r)
		default:
			http.NotFound(w, r)
		}
		return
	}
	if r.Method != http.MethodPost {
		sendError(w, 405, "POST required")
		return
	}
	if !h.controlRate.allow(r.RemoteAddr) {
		sendError(w, 429, "too many requests")
		return
	}
	if path == "/admin/api/login" {
		h.adminLogin(w, r)
		return
	}
	// A browser may also be displaying a relayed desktop on this origin.
	// Never authorize admin operations with ambient portal cookies.
	id, ok := bearer(r)
	h.mu.Lock()
	valid := ok && !h.closed && time.Now().Before(h.adminSessions[id])
	if path == "/admin/api/logout" {
		delete(h.adminSessions, id)
	}
	h.mu.Unlock()
	if !valid {
		sendError(w, 401, "admin login required")
		return
	}
	switch path {
	case "/admin/api/password":
		h.changeAdminPassword(w, r, id)
	case "/admin/api/logout":
		sendJSON(w, true)
	case "/admin/api/overview":
		data, err := h.adminOverview()
		if err != nil {
			sendHubError(w, err)
			return
		}
		sendJSON(w, data)
	case "/admin/api/users/create", "/admin/api/users/update", "/admin/api/users/delete", "/admin/api/users/password":
		h.adminUser(w, r, strings.TrimPrefix(path, "/admin/api/users/"))
	case "/admin/api/devices/revoke":
		h.handleRevoke(w, r, "")
	case "/admin/api/devices/rename":
		var in struct{ ID, Name string }
		if !readJSON(w, r, &in) {
			return
		}
		in.Name = strings.TrimSpace(in.Name)
		if !validName(in.Name) {
			sendError(w, 400, "invalid name")
			return
		}
		if err := h.renameDevice(in.ID, in.Name); err != nil {
			sendHubError(w, err)
			return
		}
		sendJSON(w, true)
	default:
		http.NotFound(w, r)
	}
}

func (h *hub) adminLogin(w http.ResponseWriter, r *http.Request) {
	var in struct{ Code string }
	if !readJSON(w, r, &in) {
		return
	}
	h.adminAuthMu.Lock()
	defer h.adminAuthMu.Unlock()
	if !h.validAdminCredential(in.Code) {
		sendError(w, 401, "invalid login")
		return
	}
	id, err := token()
	if err != nil {
		sendHubError(w, err)
		return
	}
	h.mu.Lock()
	h.adminSessions[id] = time.Now().Add(12 * time.Hour)
	h.mu.Unlock()
	sendJSON(w, map[string]string{"session": id})
}

func (h *hub) validOwnerCode(code string) bool {
	l, err := parseLogin(strings.TrimSpace(code))
	if err != nil || !strings.EqualFold(l.host, h.cfg.host) || l.port != strconv.Itoa(h.controlPort()) || l.fingerprint != h.fingerprint {
		return false
	}
	scope, ok := h.accountScope(sha256.Sum256([]byte(l.key)))
	return ok && scope == ""
}

func (h *hub) renameDevice(id, name string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	d := h.devices[id]
	if d == nil {
		return errDeviceMissing
	}
	old := d.Name
	d.Name = name
	if err := h.saveLocked(); err != nil {
		d.Name = old
		return err
	}
	return nil
}

type memberProfile struct {
	DisplayName string `json:"displayName"`
	Note        string `json:"note"`
}

type adminMember struct {
	User    string `json:"user"`
	Version string `json:"version"`
	memberProfile
}

// Profiles follow the immutable account scope, never a reusable login name.
func profilePath(dir, scope string) string {
	return filepath.Join(dir, "users", scope+".profile.json")
}

func memberVersion(scope string) string {
	return digestKey("admin-member-v1:" + scope)
}

func (h *hub) adminOverview() (map[string]any, error) {
	h.membersMu.Lock()
	defer h.membersMu.Unlock()
	h.mu.Lock()
	users := maps.Clone(h.users)
	total := h.totalBytes
	devices := make([]Device, 0, len(h.devices))
	now := time.Now()
	for _, d := range h.devices {
		devices = append(devices, h.describeLocked(d, now))
	}
	h.mu.Unlock()
	members := make([]adminMember, 0, len(users))
	for scope, name := range users {
		m := adminMember{User: name, Version: memberVersion(scope)}
		raw, err := readPrivate(profilePath(h.cfg.data, scope))
		if err == nil {
			if err = json.Unmarshal(raw, &m.memberProfile); err != nil {
				return nil, err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		members = append(members, m)
	}
	return map[string]any{"users": members, "devices": devices, "totalBytes": total, "suffix": h.accountSuffix()}, nil
}

var errMemberChanged = errors.New("member changed")

func (h *hub) adminUser(w http.ResponseWriter, r *http.Request, action string) {
	var in struct {
		adminMember
		Password string
	}
	if !readJSON(w, r, &in) {
		return
	}
	in.DisplayName = strings.TrimSpace(in.DisplayName)
	in.Note = strings.TrimSpace(in.Note)
	if !userName.MatchString(in.User) || utf8.RuneCountInString(in.DisplayName) > 60 || utf8.RuneCountInString(in.Note) > 200 {
		sendError(w, 400, "invalid member")
		return
	}
	var code string
	var err error
	if action == "password" {
		err = h.resetMemberPassword(in.User, in.Version, in.Password)
	} else {
		code, err = h.changeMember(action, in.adminMember, in.Password)
	}
	switch {
	case errors.Is(err, errPassword):
		sendError(w, 400, "invalid new password")
	case errors.Is(err, os.ErrExist):
		sendError(w, 409, "duplicate user")
	case errors.Is(err, errMemberChanged):
		sendError(w, 409, "member changed")
	case err != nil:
		sendHubError(w, err)
	default:
		if code != "" {
			sendJSON(w, h.memberCredentials(in.User, code))
		} else {
			sendJSON(w, map[string]string{"code": ""})
		}
	}
}

func (h *hub) changeMember(action string, in adminMember, password string) (string, error) {
	h.membersMu.Lock()
	defer h.membersMu.Unlock()
	dir := h.cfg.data
	file := memberFile(dir, in.User)
	var code, key, scope string
	var err error
	if action == "create" {
		if err = os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			return "", err
		}
		if password == "" {
			code, key, err = newShortLogin(in.User, hubLogin{host: h.cfg.host, port: strconv.Itoa(h.controlPort()), fingerprint: h.fingerprint})
		} else {
			key, err = h.issueMemberKey(password)
		}
		if err != nil {
			return "", err
		}
		scope = digestKey(key)
		defer func() {
			if password != "" && err != nil {
				_ = os.Remove(saltPath(dir, scope))
			}
		}()
	} else {
		raw, err := readPrivate(file)
		if errors.Is(err, os.ErrNotExist) {
			return "", errMemberChanged
		}
		if err != nil {
			return "", err
		}
		scope = string(raw)
		if _, ok := decodeHex(scope, 32); !ok || memberVersion(scope) != in.Version {
			return "", errMemberChanged
		}
	}
	path := profilePath(dir, scope)
	if action == "delete" {
		if err = os.Remove(file); err != nil {
			return "", err
		}
		h.setAdminMember(in.User, "")
		_ = os.Remove(path)
		_ = os.Remove(saltPath(dir, scope))
		return "", nil
	}
	// Publish the credential last so failed profile writes cannot strand an account.
	data, err := json.Marshal(in.memberProfile)
	if err != nil {
		return "", err
	}
	if err = writePrivate(path, data); err != nil {
		return "", err
	}
	if action == "create" {
		if err = publishMember(dir, in.User, key); err != nil {
			_ = os.Remove(path)
			return "", err
		}
		h.setAdminMember(in.User, scope)
	}
	return code, nil
}

// A CLI deletion may still be waiting for the next five-second reload.
// Retire the previous scope before displaying a replacement under the same name.
func (h *hub) setAdminMember(name, scope string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	maps.DeleteFunc(h.users, func(_ string, user string) bool { return user == name })
	maps.DeleteFunc(h.passwords, func(_ string, p memberPassword) bool { return p.User == name })
	if scope != "" {
		h.users[scope] = name
	}
	h.sweepMembersLocked()
}
