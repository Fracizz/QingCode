package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

//go:embed portal.html
var portalHTML []byte

//go:embed portal.js
var portalJS []byte

// All mutable fields are protected by h.mu. A browser can route to one desktop
// at a time. Never forward a Hub cookie or account key to the relay.
type portalSession struct {
	scope   string
	expires time.Time
	tickets map[string]string
	cookies map[string]string
	active  *portalRoute
}

type portalRoute struct {
	transport *http.Transport
	device    *deviceState
	ctx       context.Context
	cancel    context.CancelFunc
}

type portalDevice struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Online bool   `json:"online"`
}

func (h *hub) portalHost() string {
	_, port, _ := net.SplitHostPort(h.cfg.listen)
	if port == "443" {
		return strings.TrimSuffix(net.JoinHostPort(h.cfg.host, port), ":443")
	}
	return net.JoinHostPort(h.cfg.host, port)
}

func (h *hub) portalCookie() string {
	_, port, _ := net.SplitHostPort(h.cfg.listen)
	return "__Host-qn-portal-" + port
}

func (h *hub) dropPortalLocked(id string) {
	if s := h.sessions[id]; s != nil && s.active != nil {
		s.active.cancel()
	}
	delete(h.sessions, id)
}

func (h *hub) sweepPortalLocked() {
	for id, expires := range h.adminSessions {
		if h.closed || time.Now().After(expires) {
			delete(h.adminSessions, id)
		}
	}
	for id, s := range h.sessions {
		if h.closed || time.Now().After(s.expires) || s.scope != "" && h.users[s.scope] == "" {
			h.dropPortalLocked(id)
		}
	}
}

func (h *hub) validBrowserRequest(w http.ResponseWriter, r *http.Request) bool {
	if !strings.EqualFold(r.Host, h.portalHost()) || r.TLS == nil || r.URL.IsAbs() {
		http.NotFound(w, r)
		return false
	}
	if (r.Method != http.MethodGet && r.Method != http.MethodHead || r.Header.Get("Origin") != "") && r.Header.Get("Origin") != "https://"+r.Host {
		sendError(w, 403, "invalid origin")
		return false
	}
	return true
}

func (h *hub) portal(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if !h.validBrowserRequest(w, r) {
		return
	}
	if path == "/" || path == "/web" {
		http.Redirect(w, r, "/web/", 302)
		return
	}
	var sid string
	if c, err := r.Cookie(h.portalCookie()); err == nil {
		sid = c.Value
	}
	h.mu.Lock()
	s := h.sessions[sid]
	if s != nil && (time.Now().After(s.expires) || s.scope != "" && h.users[s.scope] == "") {
		h.dropPortalLocked(sid)
		s = nil
	}
	var route *portalRoute
	if s != nil {
		route = s.active
	}
	h.mu.Unlock()
	switch path {
	case "/web/session":
		if r.Method == "POST" {
			sendError(w, 405, "use Hub login")
			return
		}
	case "/web/hub/login":
		if r.Method != "POST" {
			sendError(w, 405, "POST required")
			return
		}
		if !h.controlRate.allow(r.RemoteAddr) {
			sendError(w, 429, "too many requests")
			return
		}
		h.portalLogin(w, r, sid)
		return
	case "/web/hub/password":
		h.changeMemberPassword(w, r, sid, s)
		return
	case "/web/hub/logout":
		if r.Method != "POST" {
			sendError(w, 405, "POST required")
			return
		}
		h.mu.Lock()
		h.dropPortalLocked(sid)
		h.mu.Unlock()
		http.SetCookie(w, h.browserCookie("", -1))
		sendJSON(w, true)
		return
	case "/web/hub/devices":
		if s == nil {
			sendError(w, 401, "login required")
			return
		}
		devices := []portalDevice{}
		h.mu.Lock()
		name := h.users[s.scope]
		for _, d := range h.devices {
			if d.Scope == s.scope && d.ClientKind != "node" {
				devices = append(devices, portalDevice{d.ID, d.Name, d.onlineLocked(time.Now())})
			}
		}
		h.mu.Unlock()
		sendJSON(w, map[string]any{"account": name, "devices": devices, "suffix": h.accountSuffix()})
		return
	case "/web/hub/select":
		if s == nil {
			sendError(w, 401, "login required")
			return
		}
		h.portalSelect(w, r, sid, s)
		return
	case "/web/hub/portal.js":
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Write(portalJS)
		return
	}
	entry := path == "/web/" && (route == nil || r.URL.Query().Get("open") == "")
	if path == "/web/hub/" || entry || path == "/web/workbench/" && route == nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		w.Write(portalHTML)
		return
	}
	if route == nil {
		sendError(w, 401, "login required")
		return
	}
	if path == "/web/" && r.URL.Query().Get("open") != route.device.ID {
		http.Redirect(w, r, "/web/", 302)
		return
	}
	h.portalProxy(w, r, s, route)
}

func (h *hub) browserCookie(value string, age int) *http.Cookie {
	return &http.Cookie{Name: h.portalCookie(), Value: value, Path: "/", MaxAge: age, HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode}
}

func (h *hub) portalLogin(w http.ResponseWriter, r *http.Request, old string) {
	var input struct {
		Account, Password string
		Remember          bool
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&input) != nil {
		sendError(w, 400, "invalid input")
		return
	}
	user := strings.TrimSpace(input.Account)
	var key string
	if strings.HasPrefix(user, "qnhub://") {
		l, err := parseLogin(user)
		if err == nil && input.Password == "" && strings.EqualFold(l.host, h.cfg.host) && l.fingerprint == h.fingerprint && l.port == strconv.Itoa(h.controlPort()) {
			key, user = l.key, ""
		}
	} else {
		if strings.Contains(user, "@") {
			if input.Password == "" {
				user, input.Password, _ = strings.Cut(user, ":")
			}
			l, name, err := parseAccount(user)
			if err != nil || !strings.EqualFold(l.host, h.cfg.host) || (l.fingerprint != "" && l.fingerprint != h.fingerprint) || l.port != strconv.Itoa(h.controlPort()) {
				sendError(w, 401, "invalid login")
				return
			}
			user = name
		}
		key = h.memberKey(user, input.Password)
	}
	scope, ok := h.accountScope(sha256.Sum256([]byte(key)))
	if !ok || key == "" {
		sendError(w, 401, "invalid login")
		return
	}
	id, err := token()
	if err != nil {
		sendError(w, 500, "session unavailable")
		return
	}
	age := 0
	duration := 12 * time.Hour
	if input.Remember {
		duration = 30 * 24 * time.Hour
		age = int(duration.Seconds())
	}
	s := &portalSession{scope: scope, expires: time.Now().Add(duration), tickets: map[string]string{}, cookies: map[string]string{}}
	h.mu.Lock()
	if scope != "" && h.users[scope] == "" || user != "" && user != h.users[scope] {
		h.mu.Unlock()
		sendError(w, 401, "invalid login")
		return
	}
	original, additional := key, ""
	for _, p := range h.passwords {
		if p.Scope == scope {
			var valid bool
			original, additional, valid = p.grantKeys(key)
			if !valid {
				h.mu.Unlock()
				sendError(w, 401, "invalid login")
				return
			}
			break
		}
	}
	// Bind one browser grant per owned device to this login, without retaining the key.
	for _, d := range h.devices {
		if d.Scope != scope {
			continue
		}
		nonce, err := newID()
		if err != nil {
			h.mu.Unlock()
			sendError(w, 500, "session unavailable")
			return
		}
		payload := fmt.Sprintf("qn-portal-v1:%s:%d:%s", d.ID, s.expires.Unix(), nonce)
		grantKey := original
		if d.Additional {
			if additional == "" {
				continue
			}
			grantKey = additional
		}
		mac := hmac.New(sha256.New, []byte(grantKey))
		mac.Write([]byte(payload))
		s.tickets[d.ID] = payload + ":" + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	}
	h.dropPortalLocked(old)
	h.sessions[id] = s
	h.mu.Unlock()
	http.SetCookie(w, h.browserCookie(id, age))
	sendJSON(w, true)
}

func (h *hub) controlPort() int {
	_, port, _ := net.SplitHostPort(h.cfg.listen)
	return parsePort(port)
}

func (h *hub) portalSelect(w http.ResponseWriter, r *http.Request, sid string, s *portalSession) {
	var in struct {
		ID      string
		Desktop bool
	}
	if r.Method != "POST" || json.NewDecoder(http.MaxBytesReader(w, r.Body, 512)).Decode(&in) != nil {
		sendError(w, 400, "invalid selection")
		return
	}
	h.mu.Lock()
	d := h.devices[in.ID]
	if h.sessions[sid] != s || d == nil || d.Scope != s.scope || d.ClientKind == "node" {
		h.mu.Unlock()
		sendError(w, 404, "device unavailable")
		return
	}
	if !d.onlineLocked(time.Now()) {
		h.mu.Unlock()
		sendError(w, 503, "device offline")
		return
	}
	if d.ClientKind != "desktop" {
		h.mu.Unlock()
		sendError(w, 409, "desktop update required")
		return
	}
	ticket, cookie := s.tickets[d.ID], s.cookies[d.ID]
	if ticket == "" && cookie == "" {
		h.mu.Unlock()
		sendError(w, 410, "sign in again")
		return
	}
	if s.active != nil {
		s.active.cancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	route := &portalRoute{device: d, ctx: ctx, cancel: cancel}
	route.transport = h.portalTransport(route)
	context.AfterFunc(ctx, route.transport.CloseIdleConnections)
	s.active = route
	h.mu.Unlock()
	status := h.openPortalSession(r.Context(), s, route, ticket, cookie, in.Desktop)
	h.mu.Lock()
	if s.active != route || h.sessions[sid] != s {
		status = 410
	} else if status != 200 {
		route.cancel()
		s.active = nil
	}
	h.mu.Unlock()
	if status != 200 {
		sendError(w, status, "desktop session unavailable")
		return
	}
	sendJSON(w, true)
}

// Preserve explicit legacy IP bindings and wildcard desktop hosts.
func (h *hub) redirectPortal(conn net.Conn, head []byte) (net.Conn, bool) {
	var captured bytes.Buffer
	req, err := http.ReadRequest(bufio.NewReader(io.TeeReader(io.LimitReader(io.MultiReader(bytes.NewReader(head), conn), 64*1024), &captured)))
	if err != nil {
		conn.Close()
		return nil, true
	}
	if !strings.EqualFold(req.Host, h.portalHost()) {
		return &prefixedConn{Conn: conn, input: io.MultiReader(bytes.NewReader(captured.Bytes()[1:]), conn)}, false
	}
	defer conn.Close()
	if (req.Method == "GET" || req.Method == "HEAD") && (req.URL.Path == "/" || req.URL.Path == "/web" || req.URL.Path == "/web/" || req.URL.Path == "/web/workbench/") {
		path := req.URL.Path
		view := req.URL.Query().Get("view")
		if path == "/web/workbench/" {
			path = "/web/?view=desktop"
		} else if path == "/web/" && (view == "desktop" || view == "mobile" || view == "auto") {
			path += "?view=" + view
		}
		_ = conn.SetWriteDeadline(time.Now().Add(probeTimeout))
		fmt.Fprintf(conn, "HTTP/1.1 302 Found\r\nLocation: https://%s%s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", h.portalHost(), path)
	}
	return nil, true
}
