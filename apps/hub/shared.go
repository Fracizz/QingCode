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
	// 共用端口上电脑与手机都先经过这里，突发量需容纳一次首页刷新的并发连接。
	rate := newIPLimiter(48, 128)
	for {
		conn, err := listener.Listener.Accept()
		if err != nil {
			return err
		}
		if !rate.allow(conn.RemoteAddr().String()) {
			h.events.note("rate_limited", "来源 "+conn.RemoteAddr().String()+" 新连接过快")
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
			h.events.note("probe_full", "等待识别的连接已满")
			_ = conn.Close()
		}
	}
}

func (h *hub) routeShared(conn net.Conn, listener *routedListener, controlSlots chan struct{}) {
	head := readFirstByte(conn)
	if head == nil {
		_ = conn.Close()
		return
	}
	if head[0] != 0x16 {
		if h.cfg.webDevice == "" {
			var handled bool
			conn, handled = h.redirectPortal(conn, head)
			if handled {
				return
			}
		}
		d, prefix := h.readWebRoute(conn, head, nil)
		h.routePublic(conn, d, prefix)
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
	h.routePublic(conn, h.deviceForSNI(name), prefix)
}

func (h *hub) routePublic(conn net.Conn, d *deviceState, prefix []byte) {
	if d == nil {
		_ = conn.Close()
		return
	}
	if !h.publicRate.allow(conn.RemoteAddr().String()) {
		h.events.note("rate_limited", "来源 "+conn.RemoteAddr().String()+" 访问电脑过快")
		_ = conn.Close()
		return
	}
	if counted := acquireConn(conn, h.publicSlots); counted != nil {
		go h.queuePublic(counted, d, prefix)
	} else {
		h.events.note("public_full", "Hub 公网连接已满")
	}
}
