package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"
)

const upgradeProtocol = "qingcode-relay"

func (h *hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path == "/admin" || strings.HasPrefix(r.URL.Path, "/admin/") {
		h.admin(w, r)
		return
	}
	if r.URL.Path == "/" || r.URL.Path == "/web" || strings.HasPrefix(r.URL.Path, "/web/") {
		h.portal(w, r)
		return
	}
	if !h.controlRate.allow(r.RemoteAddr) {
		sendError(w, http.StatusTooManyRequests, "too many requests")
		return
	}
	var method string
	var management bool
	switch r.URL.Path {
	case "/v1/password":
		h.passwordLogin(w, r)
		return
	case "/v1/devices":
		method, management = http.MethodGet, true
	case "/v1/register", "/v1/revoke":
		method, management = http.MethodPost, true
	case "/v1/wait", "/v1/stream":
		method = http.MethodPost
	default:
		sendError(w, http.StatusNotFound, "not found")
		return
	}
	if r.Method != method {
		w.Header().Set("Allow", method)
		sendError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	credential, ok := bearer(r)
	if !ok {
		sendError(w, http.StatusUnauthorized, "invalid credentials")
		return
	}
	auth := sha256.Sum256([]byte(credential))
	if management {
		scope, allowed := h.accountScope(auth)
		if !allowed {
			sendError(w, http.StatusUnauthorized, "invalid credentials")
			return
		}
		switch r.URL.Path {
		case "/v1/devices":
			h.mu.Lock()
			account := h.users[scope]
			var salt string
			if scope != "" && digestKey(credential) == scope {
				for _, p := range h.passwords {
					if p.Scope == scope {
						salt = p.Salt
						break
					}
				}
			}
			h.mu.Unlock()
			h.enrollPassword(scope, account, credential)
			role := "member"
			if scope == "" {
				role = "owner"
			}
			result := map[string]any{"devices": h.listDevices(scope), "account": account, "role": role, "portal": true}
			if salt != "" {
				result["joinSalt"] = salt
			}
			sendJSON(w, result)
		case "/v1/register":
			h.handleRegister(w, r, scope, scope != "" && digestKey(credential) != scope)
		case "/v1/revoke":
			h.handleRevoke(w, r, scope)
		}
		return
	}
	d := h.findDevice(auth)
	if d == nil {
		sendError(w, http.StatusUnauthorized, "invalid credentials")
		return
	}
	switch r.URL.Path {
	case "/v1/wait":
		h.handleWait(w, r, d)
	case "/v1/stream":
		h.handleStream(w, r, d)
	}
}

func bearer(r *http.Request) (string, bool) {
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		return "", false
	}
	scheme, value, ok := strings.Cut(values[0], " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") || !isToken(value) {
		return "", false
	}
	return value, true
}

func validName(name string) bool {
	return name == strings.TrimSpace(name) && len(name) > 0 && len(name) <= 255 &&
		utf8.ValidString(name) && strings.IndexFunc(name, unicode.IsControl) == -1
}

func (h *hub) handleRegister(w http.ResponseWriter, r *http.Request, scope string, additional bool) {
	var body struct {
		Name        string `json:"name"`
		Fingerprint string `json:"fingerprint"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	body.Name = strings.TrimSpace(body.Name)
	if _, ok := decodeHex(body.Fingerprint, 32); !validName(body.Name) || !ok {
		sendError(w, http.StatusBadRequest, "invalid name or fingerprint")
		return
	}
	d, secret, err := h.register(scope, body.Name, body.Fingerprint, additional)
	if err != nil {
		sendHubError(w, err)
		return
	}
	sendJSON(w, struct {
		Device Device `json:"device"`
		Secret string `json:"secret"`
	}{d, secret})
}

func (h *hub) handleRevoke(w http.ResponseWriter, r *http.Request, scope string) {
	var body struct {
		ID string `json:"id"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if _, ok := decodeHex(body.ID, 16); !ok {
		sendError(w, http.StatusBadRequest, "invalid device id")
		return
	}
	if err := h.revoke(scope, body.ID); err != nil {
		sendHubError(w, err)
		return
	}
	sendJSON(w, struct {
		OK bool `json:"ok"`
	}{true})
}

func (h *hub) handleWait(w http.ResponseWriter, r *http.Request, d *deviceState) {
	var body struct {
		Batch bool `json:"batch"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if kind := r.Header.Get("X-QingCode-Client"); kind == "desktop" || kind == "node" {
		h.mu.Lock()
		if d.ClientKind != kind {
			d.ClientKind = kind
			h.dirty = true
		}
		h.mu.Unlock()
	}
	ids, err := h.waitForStream(r.Context(), d, body.Batch)
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return
	}
	if err != nil {
		sendHubError(w, err)
		return
	}
	var stream *string
	if len(ids) > 0 {
		stream = &ids[0]
	}
	reply := struct {
		Stream  *string  `json:"stream"`
		Streams []string `json:"streams,omitempty"`
	}{Stream: stream}
	if body.Batch {
		reply.Streams = append([]string{}, ids...)
	}
	sendJSON(w, reply)
}

func (h *hub) handleStream(w http.ResponseWriter, r *http.Request, d *deviceState) {
	if r.ProtoMajor != 1 || r.ProtoMinor != 1 || !hasHeaderToken(r.Header.Values("Connection"), "upgrade") ||
		!strings.EqualFold(r.Header.Get("Upgrade"), upgradeProtocol) {
		sendError(w, http.StatusBadRequest, "HTTP/1.1 relay upgrade required")
		return
	}
	var body struct {
		Stream string `json:"stream"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	if _, ok := decodeHex(body.Stream, 16); !ok {
		sendError(w, http.StatusBadRequest, "invalid stream id")
		return
	}
	stream, buffers, err := h.claimStream(w, d, body.Stream)
	if err != nil {
		sendHubError(w, err)
		return
	}
	h.forward(d, stream, buffers)
}

func hasHeaderToken(lines []string, token string) bool {
	for _, line := range lines {
		for _, value := range strings.Split(line, ",") {
			if strings.EqualFold(strings.TrimSpace(value), token) {
				return true
			}
		}
	}
	return false
}

func readJSON(w http.ResponseWriter, r *http.Request, body any) bool {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			sendError(w, http.StatusRequestEntityTooLarge, "body too large")
		} else {
			sendError(w, http.StatusBadRequest, "could not read body")
		}
		return false
	}
	data = bytes.TrimSpace(data)
	if len(data) == 0 || data[0] != '{' || !json.Valid(data) {
		sendError(w, http.StatusBadRequest, "expected a JSON object")
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(body); err != nil {
		sendError(w, http.StatusBadRequest, "invalid request fields")
		return false
	}
	return true
}

func sendHubError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errNoPorts), errors.Is(err, errPollReplaced):
		sendError(w, http.StatusConflict, err.Error())
	case errors.Is(err, errDeviceMissing), errors.Is(err, errStreamNotFound):
		sendError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, errDeviceRevoked):
		sendError(w, http.StatusUnauthorized, err.Error())
	case errors.Is(err, errServerClosed):
		sendError(w, http.StatusServiceUnavailable, err.Error())
	default:
		sendError(w, http.StatusInternalServerError, "internal error")
	}
}

func sendJSON(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func sendError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(struct {
		Error string `json:"error"`
	}{message})
}
