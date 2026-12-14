package main

import (
	"bytes"
	"io"
	"net"
	"strings"
	"sync"
	"time"
)

const maxSharedProbes = 256

type routedListener struct {
	net.Listener
	ready chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func (l *routedListener) Accept() (net.Conn, error) {
	select {
	case <-l.done:
		return nil, net.ErrClosed
	case conn := <-l.ready:
		return conn, nil
	}
}

func (l *routedListener) Close() error {
	var err error
	l.once.Do(func() {
		close(l.done)
		err = l.Listener.Close()
	})
	return err
}

type prefixedConn struct {
	net.Conn
	input io.Reader
}

func (c *prefixedConn) Read(p []byte) (int, error) { return c.input.Read(p) }

func (h *hub) serveShared(listener *routedListener, controlSlots chan struct{}) error {
	probeSlots := make(chan struct{}, maxSharedProbes)
	rate := newIPLimiter(24, 48)
	for {
		conn, err := listener.Listener.Accept()
		if err != nil {
			return err
		}
		if !rate.allow(conn.RemoteAddr().String()) {
			_ = conn.Close()
			continue
		}
		select {
		case probeSlots <- struct{}{}:
			go func() {
				defer func() { <-probeSlots }()
				h.routeShared(conn, listener, controlSlots)
			}()
		default:
			_ = conn.Close()
		}
	}
}

func (h *hub) routeShared(conn net.Conn, listener *routedListener, controlSlots chan struct{}) {
	head := readTLSFirstByte(conn)
	if head == nil {
		_ = conn.Close()
		return
	}
	name, prefix, parsed := readServerName(conn, head)
	if !parsed {
		_ = conn.Close()
		return
	}
	if strings.EqualFold(name, h.cfg.host) || (name == "" && net.ParseIP(h.cfg.host) != nil) {
		counted := acquireConn(conn, controlSlots)
		if counted != nil {
			_ = counted.SetReadDeadline(time.Time{})
			replay := &prefixedConn{Conn: counted, input: io.MultiReader(bytes.NewReader(prefix), counted)}
			select {
			case listener.ready <- replay:
			case <-listener.done:
				_ = counted.Close()
			}
		}
		return
	}
	d := h.deviceForSNI(name)
	if d == nil || !h.publicRate.allow(conn.RemoteAddr().String()) {
		_ = conn.Close()
		return
	}
	if counted := acquireConn(conn, h.publicSlots); counted != nil {
		go h.queuePublic(counted, d, prefix)
	}
}
