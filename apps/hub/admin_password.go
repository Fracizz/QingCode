package main

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"net/http"
	"path/filepath"
	"strings"
	"time"
)

// Bind the optional console password to this Hub owner. Rotating account.key
// also disables the password, without changing the native owner credential.
func (h *hub) adminVerifier(password string, salt []byte) ([]byte, error) {
	mac := hmac.New(sha256.New, h.accountHash[:])
	mac.Write([]byte("qingcode-hub/admin-password/v1/"))
	mac.Write(salt)
	return pbkdf2.Key(sha256.New, password, mac.Sum(nil), 600000, 32)
}

func (h *hub) validAdminCredential(value string) bool {
	if strings.HasPrefix(strings.TrimSpace(value), "qnhub://") {
		return h.validOwnerCode(value)
	}
	record, err := readPrivate(filepath.Join(h.cfg.data, "admin-password.v1"))
	if err != nil || len(record) != 16+32 || value == "" {
		return false
	}
	verifier, err := h.adminVerifier(value, record[:16])
	return err == nil && hmac.Equal(verifier, record[16:])
}

func (h *hub) changeAdminPassword(w http.ResponseWriter, r *http.Request, id string) {
	var in struct{ Current, Password string }
	if !readJSON(w, r, &in) {
		return
	}
	if strings.TrimSpace(in.Password) == "" || strings.HasPrefix(strings.TrimSpace(in.Password), "qnhub://") || strings.ContainsAny(in.Password, "\r\n") || in.Password == in.Current {
		sendError(w, 400, "invalid password")
		return
	}
	h.adminAuthMu.Lock()
	defer h.adminAuthMu.Unlock()
	if !h.validAdminCredential(in.Current) {
		sendError(w, 403, "invalid current credential")
		return
	}
	var salt [16]byte
	if _, err := rand.Read(salt[:]); err != nil {
		sendHubError(w, err)
		return
	}
	verifier, err := h.adminVerifier(in.Password, salt[:])
	if err != nil {
		sendHubError(w, err)
		return
	}
	h.mu.Lock()
	if h.closed || !time.Now().Before(h.adminSessions[id]) {
		h.mu.Unlock()
		sendError(w, 401, "admin login required")
		return
	}
	err = writePrivate(filepath.Join(h.cfg.data, "admin-password.v1"), append(salt[:], verifier...))
	if err == nil {
		clear(h.adminSessions)
	}
	h.mu.Unlock()
	if err != nil {
		sendHubError(w, err)
		return
	}
	sendJSON(w, true)
}
