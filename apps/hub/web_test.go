package main

import (
	"io"
	"net"
	"strings"
	"testing"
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
			got, prefix := h.readWebRoute(server, readFirstByte(server))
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
