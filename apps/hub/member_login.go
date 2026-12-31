package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

var errPassword = errors.New("invalid new password")

func saltPath(dir, scope string) string {
	return filepath.Join(dir, "users", scope+".salt")
}

func validPassword(password string) bool {
	return strings.TrimSpace(password) != "" && !strings.ContainsAny(password, "\r\n") && utf8.RuneCountInString(password) <= 256
}

// The digest of the derived key is the member scope, just like a generated
// login. Each change uses a fresh salt, even if a name or password is reused.
func (h *hub) deriveMemberKey(password string, salt []byte) (string, error) {
	h.passwordMu.Lock()
	defer h.passwordMu.Unlock()
	raw, err := pbkdf2.Key(sha256.New, password, salt, 600000, 32)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func (h *hub) issueMemberKey(password string) (string, error) {
	if !validPassword(password) {
		return "", errPassword
	}
	var salt [16]byte
	if _, err := rand.Read(salt[:]); err != nil {
		return "", err
	}
	key, err := h.deriveMemberKey(password, salt[:])
	if err != nil {
		return "", err
	}
	return key, writePrivate(saltPath(h.cfg.data, digestKey(key)), salt[:])
}

func (h *hub) memberKey(user, password string) string {
	if !userName.MatchString(user) || !validPassword(password) {
		return ""
	}
	matches := func(key string) bool {
		scope, ok := h.accountScope(sha256.Sum256([]byte(key)))
		h.mu.Lock()
		defer h.mu.Unlock()
		return ok && scope != "" && h.users[scope] == user
	}
	if key := passwordKey(user, password); key != "" && matches(key) {
		return key
	}
	raw, err := readPrivate(memberFile(h.cfg.data, user))
	if _, ok := decodeHex(string(raw), 32); err != nil || !ok {
		return ""
	}
	salt, err := readPrivate(saltPath(h.cfg.data, string(raw)))
	if err != nil || len(salt) != 16 {
		return ""
	}
	key, err := h.deriveMemberKey(password, salt)
	if err != nil || !matches(key) {
		return ""
	}
	return key
}

// Native clients verify the Hub certificate before sending a password.
// Only the normal member credential is kept in their secure storage.
func (h *hub) passwordLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		sendError(w, 405, "POST required")
		return
	}
	var in struct{ User, Password string }
	if !readJSON(w, r, &in) {
		return
	}
	key := h.memberKey(in.User, in.Password)
	if key == "" {
		sendError(w, 401, "invalid credentials")
		return
	}
	sendJSON(w, map[string]string{"key": key})
}
