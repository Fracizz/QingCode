package main

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const (
	probeTimeout     = 4 * time.Second
	claimTimeout     = 12 * time.Second
	relayIdleTimeout = 2 * time.Minute
	relaySpeed       = 8 * 1024 * 1024
	relayBuffer      = 32 * 1024
)

func (h *hub) servePublic(listener net.Listener, port int) error {
	for {
		conn, err := listener.Accept()
		if err != nil {
			return err
		}
		if !h.publicRate.allow(conn.RemoteAddr().String()) {
			h.events.note("rate_limited", "来源 "+conn.RemoteAddr().String()+" 新连接过快")
			_ = conn.Close()
			continue
		}
		// 取连接进入时的端口授权，防止恰好撤销并重新分配的连接串到下一台电脑。
		h.mu.Lock()
		d := h.byPort[port]
		allowed := !h.closed && (h.cfg.domain != "" || (d != nil && d.onlineLocked(time.Now())))
		h.mu.Unlock()
		if !allowed {
			h.events.note("device_offline", "端口 "+strconv.Itoa(port)+" 的电脑不在线")
			_ = conn.Close()
			continue
		}
		go h.acceptPublic(conn, d)
	}
}

func (h *hub) acceptPublic(conn net.Conn, d *deviceState) {
	head := readFirstByte(conn)
	if head == nil {
		_ = conn.Close()
		return
	}
	if head[0] != 0x16 {
		d, head = h.readWebRoute(conn, head, d)
	} else if h.cfg.domain != "" {
		name, buffered, parsed := readServerName(conn, head)
		if parsed {
			d = h.deviceForSNI(name)
		}
		head = buffered
	}
	h.queuePublic(conn, d, head)
}

func readFirstByte(conn net.Conn) []byte {
	if err := conn.SetReadDeadline(time.Now().Add(probeTimeout)); err != nil {
		return nil
	}
	var prefix [1]byte
	if _, err := io.ReadFull(conn, prefix[:]); err != nil {
		return nil
	}
	return prefix[:]
}

func (c config) domainWebHTTP() bool {
	return c.domain != "" && !strings.HasSuffix(c.domain, ".qnhub.invalid")
}

// Inspect only the first request headers for routing. Replay all bytes, including
// any body or WebSocket data already buffered, through the existing relay.
func (h *hub) readWebRoute(conn net.Conn, first []byte, deviceOnPort *deviceState) (*deviceState, []byte) {
	domain := h.cfg.domainWebHTTP()
	if (!domain && h.cfg.webDevice == "") || first[0] < 'A' || first[0] > 'Z' {
		return nil, nil
	}
	var captured bytes.Buffer
	input := io.LimitReader(io.MultiReader(bytes.NewReader(first), conn), 64*1024)
	req, err := http.ReadRequest(bufio.NewReader(io.TeeReader(input, &captured)))
	if err != nil || req.URL.IsAbs() {
		return nil, nil
	}
	entry := !domain && req.URL.Path == "/" && (req.Method == http.MethodGet || req.Method == http.MethodHead)
	if !entry && req.URL.Path != "/web" && !strings.HasPrefix(req.URL.Path, "/web/") {
		return nil, nil
	}
	if !domain {
		// An IP origin belongs to one configured device, even when that device is offline.
		h.mu.Lock()
		device := h.devices[h.cfg.webDevice]
		h.mu.Unlock()
		if device == nil || (h.cfg.domain == "" && device != deviceOnPort) {
			return nil, nil
		}
		port := h.cfg.firstPort
		if deviceOnPort != nil {
			port = deviceOnPort.Port
		}
		if !matchesIPWebHost(req.Host, h.cfg.host, port) {
			return nil, nil
		}
		return device, captured.Bytes()
	}
	host, _, _ := strings.Cut(strings.ToLower(req.Host), ":")
	if !strings.HasPrefix(host, "w-") {
		return nil, nil
	}
	return h.deviceForSNI(host), captured.Bytes()
}

func matchesIPWebHost(authority, ip string, port int) bool {
	host, value, err := net.SplitHostPort(authority)
	if err != nil {
		if port != 80 {
			return false
		}
		host, value = strings.TrimSuffix(strings.TrimPrefix(authority, "["), "]"), "80"
	}
	actual := net.ParseIP(host)
	return actual != nil && value == strconv.Itoa(port) && actual.Equal(net.ParseIP(ip))
}

func (h *hub) deviceForSNI(name string) *deviceState {
	label, ok := strings.CutSuffix(name, "."+h.cfg.domain)
	if !ok {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !strings.HasSuffix(h.cfg.domain, ".qnhub.invalid") {
		label = strings.TrimPrefix(label, "w-")
	}
	return h.devices[label]
}

func (h *hub) queuePublic(conn net.Conn, d *deviceState, head []byte) {
	if d == nil {
		_ = conn.Close()
		return
	}
	id, err := newID()
	if err != nil {
		_ = conn.Close()
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	stream := &relayStream{id: id, public: conn, prefix: head, matched: make(chan struct{}), done: make(chan struct{})}
	h.mu.Lock()
	if h.checkDeviceLocked(d) != nil || !d.onlineLocked(time.Now()) {
		h.mu.Unlock()
		h.events.note("device_offline", "电脑 "+d.ID+" 不在线或已撤销")
		_ = conn.Close()
		return
	}
	if len(d.streams) >= maxPerDevice {
		h.mu.Unlock()
		h.events.note("device_busy", "电脑 "+d.ID+" 待转发连接已满")
		_ = conn.Close()
		return
	}
	h.streamSeq++
	stream.seq = h.streamSeq
	d.streams[id] = stream
	d.notifyLocked()
	h.mu.Unlock()

	timeout := time.NewTimer(claimTimeout)
	defer timeout.Stop()
	select {
	case <-stream.matched:
	case <-timeout.C:
		h.mu.Lock()
		expired := stream.relay == nil
		if expired {
			h.removeStreamLocked(d, stream)
		}
		h.mu.Unlock()
		if expired {
			h.events.note("claim_timeout", "电脑 "+d.ID+" 未及时领取手机连接")
		}
	}
}

// 仅借助 crypto/tls 解析完整 ClientHello，捕获所有读取到的字节，绝不向手机写 TLS 响应。
func readServerName(conn net.Conn, first []byte) (string, []byte, bool) {
	var captured bytes.Buffer
	input := &io.LimitedReader{R: io.MultiReader(bytes.NewReader(first), conn), N: 128 * 1024}
	probe := &helloProbeConn{Conn: conn, Reader: io.TeeReader(input, &captured)}
	var name string
	var parsed bool
	server := tls.Server(probe, &tls.Config{
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			name = strings.ToLower(hello.ServerName)
			parsed = true
			return nil, errTLSProbe
		},
	})
	_ = server.Handshake()
	return name, captured.Bytes(), parsed
}

var errTLSProbe = errors.New("TLS routing probe complete")

type helloProbeConn struct {
	net.Conn
	io.Reader
}

func (c *helloProbeConn) Read(p []byte) (int, error) { return c.Reader.Read(p) }
func (c *helloProbeConn) Write([]byte) (int, error)  { return 0, errTLSProbe }

func (h *hub) claimStream(w http.ResponseWriter, d *deviceState, id string) (*relayStream, *bufio.ReadWriter, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.checkDeviceLocked(d); err != nil {
		return nil, nil, err
	}
	stream := d.streams[id]
	if stream == nil || !stream.issued || stream.relay != nil {
		return nil, nil, errStreamNotFound
	}
	conn, buffers, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return nil, nil, err
	}
	stream.relay = conn
	d.active++
	h.touchLocked(d)
	h.relays.Add(1)
	close(stream.matched)
	return stream, buffers, nil
}

func (h *hub) forward(d *deviceState, stream *relayStream, buffers *bufio.ReadWriter) {
	defer h.relays.Done()
	defer func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.removeStreamLocked(d, stream)
	}()
	_ = stream.relay.SetReadDeadline(time.Time{})
	_ = stream.relay.SetWriteDeadline(time.Now().Add(probeTimeout))
	if _, err := buffers.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + upgradeProtocol + "\r\n\r\n"); err != nil {
		return
	}
	if err := buffers.Flush(); err != nil {
		return
	}
	_ = stream.relay.SetWriteDeadline(time.Time{})

	activity := &relayActivity{start: time.Now()}
	results := make(chan struct{}, 2)
	move := func(dst, src net.Conn, input io.Reader) {
		reader := &relayReader{input: input, conn: src, activity: activity}
		writer := &relayWriter{conn: dst, activity: activity, stop: stream.done, count: func(n int) {
			h.addTraffic(d, n)
		}}
		_, _ = io.CopyBuffer(writer, reader, make([]byte, relayBuffer))
		results <- struct{}{}
	}
	go move(stream.relay, stream.public, io.MultiReader(bytes.NewReader(stream.prefix), stream.public))
	go move(stream.public, stream.relay, buffers.Reader)
	<-results

	// 任意方向结束时关闭两个端点，避免空闲反向长流继续占用连接。
	h.mu.Lock()
	h.removeStreamLocked(d, stream)
	h.mu.Unlock()
	<-results
}

type relayActivity struct {
	start time.Time
	last  atomic.Int64
}

func (a *relayActivity) touch() {
	for {
		previous := a.last.Load()
		now := int64(time.Since(a.start))
		if previous >= now || a.last.CompareAndSwap(previous, now) {
			return
		}
	}
}

func (a *relayActivity) deadline() time.Time {
	return a.start.Add(time.Duration(a.last.Load()) + relayIdleTimeout)
}

type relayReader struct {
	input    io.Reader
	conn     net.Conn
	activity *relayActivity
}

func (r *relayReader) Read(buffer []byte) (int, error) {
	for {
		if err := r.conn.SetReadDeadline(r.activity.deadline()); err != nil {
			return 0, err
		}
		n, err := r.input.Read(buffer)
		if n > 0 || err == nil {
			return n, err
		}
		var timeout net.Error
		if !errors.As(err, &timeout) || !timeout.Timeout() || !time.Now().Before(r.activity.deadline()) {
			return n, err
		}
	}
}

type relayWriter struct {
	conn     net.Conn
	activity *relayActivity
	stop     <-chan struct{}
	count    func(int)
	next     time.Time
}

func (w *relayWriter) Write(data []byte) (int, error) {
	if wait := time.Until(w.next); wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-w.stop:
			return 0, net.ErrClosed
		case <-timer.C:
		}
	}
	if err := w.conn.SetWriteDeadline(time.Now().Add(relayIdleTimeout)); err != nil {
		return 0, err
	}
	n, err := w.conn.Write(data)
	if n > 0 {
		w.activity.touch()
		w.count(n)
		w.next = time.Now().Add(time.Duration(n) * time.Second / relaySpeed)
	}
	return n, err
}
