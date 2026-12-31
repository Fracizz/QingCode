package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"
)

// Replacing the credential changes the device grant key. Commit the new
// profile first, then atomically publish the digest and expire the old scope.
func (h *hub) resetMemberPassword(user, version, password string) error {
	h.membersMu.Lock()
	defer h.membersMu.Unlock()
	dir := h.cfg.data
	file := memberFile(dir, user)
	raw, err := readPrivate(file)
	if errors.Is(err, os.ErrNotExist) {
		return errMemberChanged
	}
	if err != nil {
		return err
	}
	scope := string(raw)
	if _, ok := decodeHex(scope, 32); !ok || memberVersion(scope) != version {
		return errMemberChanged
	}
	if h.memberKey(user, password) != "" {
		return errPassword
	}
	key, err := h.issueMemberKey(password)
	if err != nil {
		return err
	}
	next := digestKey(key)
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(saltPath(dir, next))
		}
	}()
	oldPath, newPath := profilePath(dir, scope), profilePath(dir, next)
	profile, err := readPrivate(oldPath)
	if err == nil {
		if !json.Valid(profile) {
			return errors.New("invalid profile")
		}
		if err = writePrivate(newPath, profile); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// A CLI operation may have removed or replaced this login in the meantime.
	current, err := readPrivate(file)
	if err != nil || string(current) != scope {
		_ = os.Remove(newPath)
		return errMemberChanged
	}
	if err = writePrivate(file, []byte(next)); err != nil {
		_ = os.Remove(newPath)
		return err
	}
	h.setAdminMember(user, next)
	_ = os.Remove(oldPath)
	committed = true
	_ = os.Remove(saltPath(dir, scope))
	return nil
}

func (h *hub) changeMemberPassword(w http.ResponseWriter, r *http.Request, sid string, s *portalSession) {
	if r.Method != "POST" {
		sendError(w, 405, "POST required")
		return
	}
	if !h.controlRate.allow(r.RemoteAddr) {
		sendError(w, 429, "too many requests")
		return
	}
	if s == nil || s.scope == "" {
		sendError(w, 401, "member login required")
		return
	}
	var in struct{ Current, Password string }
	if !readJSON(w, r, &in) {
		return
	}
	h.mu.Lock()
	user := h.users[s.scope]
	valid := h.sessions[sid] == s && time.Now().Before(s.expires)
	h.mu.Unlock()
	if !valid || user == "" {
		sendError(w, 401, "login required")
		return
	}
	key := h.memberKey(user, in.Current)
	if key == "" && strings.Contains(in.Current, ":") {
		if l, err := parseLogin(in.Current); err == nil {
			key = l.key
		}
	}
	scope, ok := h.accountScope(sha256.Sum256([]byte(key)))
	if !ok || key == "" || scope != s.scope {
		sendError(w, 403, "invalid password")
		return
	}
	err := h.resetMemberPassword(user, memberVersion(scope), in.Password)
	if errors.Is(err, errPassword) {
		sendError(w, 400, "invalid new password")
		return
	}
	if err != nil {
		if errors.Is(err, errMemberChanged) {
			sendError(w, 401, "login required")
			return
		}
		sendHubError(w, err)
		return
	}
	http.SetCookie(w, h.browserCookie("", -1))
	sendJSON(w, true)
}

func (h *hub) memberCredentials(user, code string) map[string]string {
	_, password, _ := strings.Cut(code, ":")
	return map[string]string{"code": code, "account": user + h.accountSuffix(), "password": password}
}
