package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"
)

func (h *hub) portalTarget(route *portalRoute) *url.URL {
	host, port := h.cfg.host, route.device.Port
	if h.cfg.domain != "" {
		port = h.cfg.firstPort
	}
	if h.cfg.domainWebHTTP() {
		host = "w-" + route.device.ID + "." + h.cfg.domain
	}
	if port != 80 {
		host = net.JoinHostPort(host, strconv.Itoa(port))
	}
	return &url.URL{Scheme: "http", Host: host}
}

// Reuse the desktop's outbound stream. No dial target is taken from the browser.
func (h *hub) portalTransport(route *portalRoute) *http.Transport {
	return &http.Transport{
		MaxIdleConnsPerHost: 6, IdleConnTimeout: 4 * time.Second, ResponseHeaderTimeout: 30 * time.Second,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			if route.ctx.Err() != nil {
				return nil, context.Canceled
			}
			client, server := net.Pipe()
			counted := acquireConn(server, h.publicSlots)
			if counted == nil {
				client.Close()
				return nil, errors.New("relay busy")
			}
			// An empty, non-nil prefix is ready for the desktop to claim.
			go h.queuePublic(counted, route.device, []byte{})
			return client, nil
		},
	}
}

func (h *hub) savePortalCookie(s *portalSession, route *portalRoute, response *http.Response) {
	for _, c := range response.Cookies() {
		if c.Name != "qn-mobile" && !strings.HasPrefix(c.Name, "qn-mobile-") {
			continue
		}
		h.mu.Lock()
		if s.active == route && route.ctx.Err() == nil {
			s.cookies[route.device.ID] = (&http.Cookie{Name: c.Name, Value: c.Value}).String()
			delete(s.tickets, route.device.ID)
		}
		h.mu.Unlock()
	}
	response.Header.Del("Set-Cookie")
}

func (h *hub) openPortalSession(parent context.Context, s *portalSession, route *portalRoute, ticket, cookie string, desktop bool) int {
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	stop := context.AfterFunc(route.ctx, cancel)
	defer stop()
	target := h.portalTarget(route)
	method := "GET"
	var body io.Reader
	if cookie == "" {
		method = "POST"
		data, _ := json.Marshal(map[string]string{"portalTicket": ticket, "deviceName": "QingCode · Hub Web"})
		body = strings.NewReader(string(data))
	}
	req, err := http.NewRequestWithContext(ctx, method, target.String()+"/web/session", body)
	if err != nil {
		return 502
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	} else {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Origin", target.String())
	resp, err := route.transport.RoundTrip(req)
	if err != nil {
		return 502
	}
	defer resp.Body.Close()
	if resp.StatusCode == 401 {
		return 410
	}
	if resp.StatusCode != 200 {
		return 502
	}
	var session struct{ Workbench string }
	if json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&session) != nil {
		return 502
	}
	if cookie == "" {
		h.savePortalCookie(s, route, resp)
		h.mu.Lock()
		cookie = s.cookies[route.device.ID]
		h.mu.Unlock()
		if cookie == "" {
			return 502
		}
	}
	if desktop && session.Workbench != "ready" {
		return 409
	}
	return 200
}

func (h *hub) portalProxy(w http.ResponseWriter, r *http.Request, s *portalSession, route *portalRoute) {
	if r.Header.Get("Service-Worker") != "" {
		http.NotFound(w, r)
		return
	}
	h.mu.Lock()
	cookie := s.cookies[route.device.ID]
	valid := s.active == route && h.devices[route.device.ID] == route.device && route.device.Scope == s.scope
	h.mu.Unlock()
	if !valid {
		sendError(w, 401, "selection expired")
		return
	}
	target := h.portalTarget(route)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(route.ctx, cancel)
	defer stop()
	controller := http.NewResponseController(w)
	_ = controller.SetWriteDeadline(time.Time{})
	_ = controller.SetReadDeadline(time.Time{})
	var signOut bool
	proxy := httputil.ReverseProxy{
		Transport: route.transport,
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			p.Out.Host = target.Host
			p.Out.Header.Del("Cookie")
			p.Out.Header.Del("Authorization")
			p.Out.Header.Del("Referer")
			if cookie != "" {
				p.Out.Header.Set("Cookie", cookie)
			}
			if r.Header.Get("Origin") != "" {
				p.Out.Header.Set("Origin", target.String())
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			if r.URL.Path == "/web/session" {
				resp.Header.Set("X-QingCode-Hub-Device", route.device.ID)
			}
			if r.URL.Path == "/web/session" && resp.StatusCode == 200 {
				h.savePortalCookie(s, route, resp)
				if r.Method == "DELETE" {
					signOut = true
					http.SetCookie(w, h.browserCookie("", -1))
				}
			}
			resp.Header.Del("Set-Cookie")
			resp.Header.Set("Cache-Control", "no-store")
			if resp.Header.Get("Location") == "/web/" {
				resp.Header.Set("Location", "/web/?open="+route.device.ID)
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if ctx.Err() == nil {
				sendError(w, 502, "desktop unavailable")
			}
		},
		ErrorLog: portalLogger,
	}
	proxy.ServeHTTP(w, r.WithContext(ctx))
	if signOut {
		h.mu.Lock()
		for id, session := range h.sessions {
			if session == s {
				h.dropPortalLocked(id)
				break
			}
		}
		h.mu.Unlock()
	}
}

var portalLogger = log.New(io.Discard, "", 0)
