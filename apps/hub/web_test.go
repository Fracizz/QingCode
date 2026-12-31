package main

import (
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

func TestWebRoute(t *testing.T) {
	id := strings.Repeat("a", 32)
	device := &deviceState{}
	h := &hub{cfg: config{domain: "relay.example.test"}, devices: map[string]*deviceState{id: device}}
	host := "w-" + id + "." + h.cfg.domain
	for _, tc := range []struct {
		host, path string
		ok         bool
	}{
		{host, "/web/", true},
		{host + ":16003", "/web/session", true},
		{host, "/web/workbench/events?device=one", true},
		{host, "/v1/register", false},
		{host, "/pair", false},
		{host, "/web-other", false},
		{id + "." + h.cfg.domain, "/web/", false},
		{host + ".invalid", "/web/", false},
	} {
		t.Run(tc.host+tc.path, func(t *testing.T) {
			request := "POST " + tc.path + " HTTP/1.1\r\nHost: " + tc.host + "\r\nContent-Length: 4\r\n\r\nbody"
			server, client := net.Pipe()
			defer server.Close()
			go func() {
				defer client.Close()
				_, _ = io.WriteString(client, request)
			}()
			got, prefix := h.readWebRoute(server, readFirstByte(server), nil)
			if (got == device) != tc.ok {
				t.Fatalf("unexpected web route, matched=%t", got == device)
			}
			if tc.ok {
				rest, err := io.ReadAll(server)
				if err != nil || string(prefix)+string(rest) != request {
					t.Fatal("relay changed request bytes")
				}
			}
		})
	}
}

func TestIPWebRoute(t *testing.T) {
	id := strings.Repeat("a", 32)
	device := &deviceState{diskDevice: diskDevice{ID: id, Port: 16004}}
	other := &deviceState{diskDevice: diskDevice{ID: strings.Repeat("b", 32), Port: 16005}}
	h := &hub{cfg: config{host: "127.0.0.1", domain: "127.0.0.1.qnhub.invalid", firstPort: 16003},
		devices: map[string]*deviceState{id: device, other.ID: other}}
	for _, tc := range []struct {
		name, method, host, path string
		selected, shared, ok     bool
		deviceOnPort             *deviceState
	}{
		{"default disabled", "GET", "127.0.0.1:16003", "/web/", false, true, false, nil},
		{"shared root", "GET", "127.0.0.1:16003", "/", true, true, true, nil},
		{"shared pairing", "POST", "127.0.0.1:16003", "/web/session", true, true, true, nil},
		{"shared synthetic host", "GET", id + ".127.0.0.1.qnhub.invalid:16003", "/web/", true, true, false, nil},
		{"shared wrong port", "GET", "127.0.0.1:16004", "/web/", true, true, false, nil},
		{"shared native route", "POST", "127.0.0.1:16003", "/pair", true, true, false, nil},
		{"dedicated web port", "GET", "127.0.0.1:16004", "/web/", true, false, true, device},
		{"another dedicated port", "GET", "127.0.0.1:16005", "/web/", true, false, false, other},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h.cfg.domain = ""
			if tc.shared {
				h.cfg.domain = "127.0.0.1.qnhub.invalid"
			}
			h.cfg.webDevice = ""
			if tc.selected {
				h.cfg.webDevice = id
			}
			if h.describeLocked(device, time.Time{}).WebHTTP != tc.selected || h.describeLocked(other, time.Time{}).WebHTTP {
				t.Fatal("wrong HTTP web capability")
			}
			server, client := net.Pipe()
			defer server.Close()
			go func() {
				defer client.Close()
				_, _ = io.WriteString(client, tc.method+" "+tc.path+" HTTP/1.1\r\nHost: "+tc.host+"\r\n\r\n")
			}()
			got, _ := h.readWebRoute(server, readFirstByte(server), tc.deviceOnPort)
			if (tc.ok && got != device) || (!tc.ok && got != nil) {
				t.Fatalf("unexpected device routed: %v", got)
			}
		})
	}
}

func TestPortalBookmarks(t *testing.T) {
	h := &hub{cfg: config{host: "127.0.0.1", listen: ":16003"}}
	for path, want := range map[string]string{
		"/web/":              "/web/",
		"/web/workbench/":    "/web/?view=desktop",
		"/web/?view=desktop": "/web/?view=desktop",
		"/web/?view=mobile":  "/web/?view=mobile",
		"/web/?view=auto":    "/web/?view=auto",
	} {
		server, client := net.Pipe()
		go h.redirectPortal(server, []byte{'G'})
		_, _ = io.WriteString(client, "ET "+path+" HTTP/1.1\r\nHost: 127.0.0.1:16003\r\n\r\n")
		response, err := io.ReadAll(client)
		client.Close()
		if err != nil || !strings.Contains(string(response), "Location: https://127.0.0.1:16003"+want+"\r\n") {
			t.Fatalf("redirect %s: %q %v", path, response, err)
		}
	}
}
