package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

type testHub struct {
	cfg      config
	identity identity
	client   *http.Client
	cancel   context.CancelFunc
	done     chan error
}

type registration struct {
	Device Device
	Secret string
}

func freeAddress(t *testing.T) string {
	t.Helper()
	socket, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	return socket.Addr().String()
}

func portOf(addr string) int {
	_, port, _ := net.SplitHostPort(addr)
	return parsePort(port)
}

func startTestHub(t *testing.T, cfg config) *testHub {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	fixture := &testHub{cfg: cfg, cancel: cancel, done: make(chan error, 1)}
	go func() { fixture.done <- run(ctx, cfg) }()
	t.Cleanup(func() { fixture.stop(t) })
	client := &http.Client{Timeout: 25 * time.Second}
	fixture.client = client
	finish := time.Now().Add(5 * time.Second)
	for time.Now().Before(finish) {
		select {
		case err := <-fixture.done:
			fixture.done = nil
			t.Fatalf("hub start: %v", err)
		default:
		}
		identity, err := loadIdentity(cfg.data, cfg.host, false)
		if err == nil {
			fixture.identity = identity
			tlsConfig := pinned(cfg.host, identity.fingerprint)
			probe, probeErr := tls.DialWithDialer(&net.Dialer{Timeout: time.Second}, "tcp", cfg.listen, tlsConfig)
			if probeErr == nil {
				_ = probe.Close()
				client.Transport = &http.Transport{TLSClientConfig: tlsConfig}
				return fixture
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("hub did not start")
	return nil
}

func pinned(host, fingerprint string) *tls.Config {
	return &tls.Config{
		ServerName: host, InsecureSkipVerify: true, MinVersion: tls.VersionTLS12,
		VerifyConnection: func(state tls.ConnectionState) error {
			if len(state.PeerCertificates) == 0 {
				return errors.New("missing certificate")
			}
			sum := sha256.Sum256(state.PeerCertificates[0].Raw)
			if hex.EncodeToString(sum[:]) != fingerprint {
				return errors.New("fingerprint does not match")
			}
			return nil
		},
	}
}

func (h *testHub) stop(t *testing.T) {
	t.Helper()
	if h.done == nil {
		return
	}
	h.client.CloseIdleConnections()
	h.cancel()
	select {
	case err := <-h.done:
		h.done = nil
		if err != nil {
			t.Errorf("hub stop: %v", err)
		}
	case <-time.After(6 * time.Second):
		t.Error("hub failed to stop")
	}
}

func (h *testHub) request(ctx context.Context, method, path, secret, body string, dest any) (int, error) {
	r, err := http.NewRequestWithContext(ctx, method, "https://"+h.cfg.listen+path, strings.NewReader(body))
	if err != nil {
		return 0, err
	}
	r.Header.Set("Authorization", "Bearer "+secret)
	response, err := h.client.Do(r)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	if response.StatusCode >= 400 {
		var failure struct{ Error string }
		if err := json.NewDecoder(response.Body).Decode(&failure); err != nil || failure.Error == "" {
			return response.StatusCode, fmt.Errorf("expected JSON error for HTTP %d: %v", response.StatusCode, err)
		}
	} else if err := json.NewDecoder(response.Body).Decode(dest); err != nil {
		return response.StatusCode, err
	}
	return response.StatusCode, nil
}

func (h *testHub) register(t *testing.T, name, fingerprint string) registration {
	t.Helper()
	var d registration
	body := fmt.Sprintf(`{"name":%q,"fingerprint":%q}`, name, fingerprint)
	status, err := h.request(context.Background(), "POST", "/v1/register", h.identity.account, body, &d)
	if status != 200 || err != nil || !isToken(d.Secret) || d.Secret == h.identity.account ||
		d.Device.Name != name || d.Device.Fingerprint != fingerprint || d.Device.Online || d.Device.LastSeenAt != 0 {
		t.Fatalf("invalid registration HTTP %d: %v", status, err)
	}
	return d
}

func (h *testHub) devices(t *testing.T) []Device {
	t.Helper()
	var result struct{ Devices []Device }
	status, err := h.request(context.Background(), "GET", "/v1/devices", h.identity.account, "", &result)
	if status != 200 || err != nil || result.Devices == nil {
		t.Fatalf("list devices HTTP %d: %v", status, err)
	}
	return result.Devices
}

func (h *testHub) waitDevice(t *testing.T, d registration) <-chan string {
	t.Helper()
	result := make(chan string, 1)
	go func() {
		var reply struct{ Stream string }
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		status, err := h.request(ctx, "POST", "/v1/wait", d.Secret, "{}", &reply)
		if status != 200 || err != nil {
			result <- fmt.Sprintf("wait HTTP %d: %v", status, err)
		} else {
			result <- reply.Stream
		}
	}()
	finish := time.Now().Add(2 * time.Second)
	for time.Now().Before(finish) {
		for _, device := range h.devices(t) {
			if device.ID == d.Device.ID && device.Online {
				return result
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("device did not come online")
	return nil
}

func awaitStream(t *testing.T, pending <-chan string) string {
	t.Helper()
	select {
	case stream := <-pending:
		if _, ok := decodeHex(stream, 16); !ok {
			t.Fatalf("expected stream id: %s", stream)
		}
		return stream
	case <-time.After(5 * time.Second):
		t.Fatal("stream never became ready")
		return ""
	}
}

func (h *testHub) upgrade(t *testing.T, secret, stream string, extra []byte, expected int) (net.Conn, *bufio.Reader) {
	t.Helper()
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 3 * time.Second}, "tcp", h.cfg.listen, pinned(h.cfg.host, h.identity.fingerprint))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	body := fmt.Sprintf(`{"stream":%q}`, stream)
	request := fmt.Sprintf("POST /v1/stream HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nConnection: Upgrade\r\nUpgrade: qingcode-relay\r\nContent-Length: %d\r\n\r\n%s", h.cfg.host, secret, len(body), body)
	if _, err := conn.Write(append([]byte(request), extra...)); err != nil {
		t.Fatal(err)
	}
	buffers := bufio.NewReader(conn)
	reply, err := http.ReadResponse(buffers, &http.Request{Method: "POST"})
	if err != nil || reply.StatusCode != expected {
		actual := 0
		if reply != nil {
			actual = reply.StatusCode
		}
		t.Fatalf("upgrade HTTP %d, want %d: %v", actual, expected, err)
	}
	if expected != 101 {
		_ = reply.Body.Close()
		_ = conn.Close()
		return nil, nil
	}
	return conn, buffers
}

func dialPhone(t *testing.T, port int) net.Conn {
	t.Helper()
	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 3*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	return conn
}

func assertRead(t *testing.T, from io.Reader, want []byte) {
	t.Helper()
	got := make([]byte, len(want))
	if _, err := io.ReadFull(from, got); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("relay received %x, want %x: %v", got, want, err)
	}
}

func assertClosed(t *testing.T, from net.Conn) {
	t.Helper()
	_ = from.SetReadDeadline(time.Now().Add(time.Second))
	var data [1]byte
	_, err := from.Read(data[:])
	var netErr net.Error
	if err == nil || (errors.As(err, &netErr) && netErr.Timeout()) {
		t.Fatalf("expected closed socket, got %v", err)
	}
}

func TestIPRelayAuthenticationBuffersRevocationAndRestart(t *testing.T) {
	listen, relay := freeAddress(t), freeAddress(t)
	for relay == listen {
		relay = freeAddress(t)
	}
	cfg := config{listen: listen, host: "127.0.0.1", data: t.TempDir(), firstPort: portOf(relay), lastPort: portOf(relay)}
	h := startTestHub(t, cfg)
	fp := strings.Repeat("a", 64)
	d := h.register(t, "desktop", fp)
	if d.Device.Host != cfg.host || d.Device.Port != cfg.firstPort {
		t.Fatal("unexpected relay address")
	}
	for _, test := range []struct {
		method, path, token, body string
		status                    int
	}{
		{"GET", "/v1/devices", d.Secret, "", 401},
		{"POST", "/v1/wait", h.identity.account, "{}", 401},
		{"POST", "/v1/wait", d.Secret, "null", 400},
		{"POST", "/v1/register", h.identity.account, `{"name":"extra","fingerprint":"` + fp + `"}`, 409},
	} {
		status, err := h.request(context.Background(), test.method, test.path, test.token, test.body, nil)
		if status != test.status || err != nil {
			t.Fatalf("%s HTTP %d, want %d: %v", test.path, status, test.status, err)
		}
	}
	offline := dialPhone(t, d.Device.Port)
	assertClosed(t, offline)
	wait := h.waitDevice(t, d)
	plain := dialPhone(t, d.Device.Port)
	if _, err := plain.Write([]byte("GET / HTTP/1.0\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	assertClosed(t, plain)
	phone := dialPhone(t, d.Device.Port)
	prefix := []byte{0x16, 1, 2, 3, 4}
	if _, err := phone.Write(prefix); err != nil {
		t.Fatal(err)
	}
	id := awaitStream(t, wait)
	h.upgrade(t, h.identity.account, id, nil, 401)
	prebuffered := []byte("device bytes sent with upgrade request")
	desktop, buffered := h.upgrade(t, d.Secret, id, prebuffered, 101)
	assertRead(t, phone, prebuffered)
	assertRead(t, buffered, prefix)
	h.upgrade(t, d.Secret, id, nil, 404)

	before := h.devices(t)[0]
	if !before.Online || before.LastSeenAt <= 0 || before.Bytes != uint64(len(prefix)+len(prebuffered)) {
		t.Fatalf("unexpected live device: %+v", before)
	}
	secretHash := sha256.Sum256([]byte(d.Secret))
	var response struct{ OK bool }
	status, err := h.request(context.Background(), "POST", "/v1/revoke", h.identity.account,
		fmt.Sprintf(`{"id":%q}`, d.Device.ID), &response)
	if status != 200 || err != nil || !response.OK {
		t.Fatalf("revoke HTTP %d: %v", status, err)
	}
	assertClosed(t, phone)
	assertClosed(t, desktop)
	status, err = h.request(context.Background(), "POST", "/v1/wait", d.Secret, "{}", nil)
	if status != 401 || err != nil {
		t.Fatalf("revoked secret HTTP %d: %v", status, err)
	}
	replacement := h.register(t, "replacement", fp)
	if replacement.Device.Port != d.Device.Port || replacement.Secret == d.Secret {
		t.Fatal("relay port was not safely reused")
	}

	h.stop(t)
	reopened := startTestHub(t, cfg)
	if reopened.identity.account != h.identity.account || reopened.identity.fingerprint != h.identity.fingerprint {
		t.Fatal("Hub identity changed")
	}
	devices := reopened.devices(t)
	if len(devices) != 1 || devices[0] != replacement.Device {
		t.Fatal("registration or revocation was lost on restart")
	}
	statePath := filepath.Join(cfg.data, "devices.json")
	persisted, err := readState(statePath, cfg.mode())
	if err != nil || persisted.TotalBytes != before.Bytes {
		t.Fatalf("traffic total not retained: %v", err)
	}
	state, err := os.ReadFile(statePath)
	if err != nil || bytes.Contains(state, []byte(d.Secret)) || bytes.Contains(state, []byte(replacement.Secret)) ||
		bytes.Contains(state, []byte(hex.EncodeToString(secretHash[:]))) {
		t.Fatalf("invalid saved authority: %v", err)
	}
	meta, err := os.Stat(filepath.Join(cfg.data, "account.key"))
	if err != nil || meta.Mode().Perm() != 0600 {
		t.Fatalf("invalid owner key permissions: %v", err)
	}
	login, err := url.Parse(ownerLoginURL(cfg, reopened.identity))
	if err != nil || login.Scheme != "qnhub" || login.Host != "login" || login.Query().Get("key") != h.identity.account ||
		login.Query().Get("fp") != h.identity.fingerprint || login.Query().Get("port") != strconv.Itoa(portOf(h.cfg.listen)) ||
		login.Query().Get("host") != cfg.host {
		t.Fatal("invalid owner login code")
	}
}

func TestSharedPortSNIRoutesDesktopTLS(t *testing.T) {
	for _, mode := range []string{"hub.example.test", "127.0.0.1", "ip-single-port"} {
		t.Run(mode, func(t *testing.T) {
			listen := freeAddress(t)
			port := strconv.Itoa(portOf(listen))
			args := []string{"-listen", listen, "-data", t.TempDir()}
			if mode == "ip-single-port" {
				args = append(args, "-host", "127.0.0.1")
			} else {
				args = append(args, "-ports", port, "-host", mode, "-domain", "relay.example.test")
			}
			cfg, err := parseConfig(args)
			if mode == "ip-single-port" && cfg.domain != "127.0.0.1.qnhub.invalid" {
				t.Fatal("invalid IP route")
			}
			if err != nil || !cfg.sharedPort() {
				t.Fatalf("invalid shared port config: %v", err)
			}
			h := startTestHub(t, cfg)

			one, err := loadIdentity(t.TempDir(), "desktop-one", true)
			if err != nil {
				t.Fatal(err)
			}
			two, err := loadIdentity(t.TempDir(), "desktop-two", true)
			if err != nil {
				t.Fatal(err)
			}
			first := h.register(t, "first", one.fingerprint)
			second := h.register(t, "second", two.fingerprint)
			if first.Device.Host == second.Device.Host || first.Device.Port != second.Device.Port || first.Device.Port != portOf(listen) {
				t.Fatal("device hostnames failed to share the relay port")
			}
			unknown := tls.Client(dialPhone(t, first.Device.Port), pinned("unknown."+cfg.domain, one.fingerprint))
			if err := unknown.Handshake(); err == nil {
				t.Fatal("unknown SNI accepted")
			}
			for i, item := range []struct {
				d   registration
				tls identity
			}{
				{first, one}, {second, two},
			} {
				wait := h.waitDevice(t, item.d)
				host := item.d.Device.Host
				if i == 1 && mode != "ip-single-port" {
					host = "w-" + host
				}
				mobile := tls.Client(dialPhone(t, item.d.Device.Port), pinned(host, item.tls.fingerprint))
				handshake := make(chan error, 1)
				go func() { handshake <- mobile.Handshake() }()
				stream := awaitStream(t, wait)
				if i == 0 {
					h.upgrade(t, second.Secret, stream, nil, 404)
				}
				relay, buffered := h.upgrade(t, item.d.Secret, stream, nil, 101)
				desktop := tls.Server(&prefixedConn{Conn: relay, input: buffered},
					&tls.Config{Certificates: []tls.Certificate{item.tls.certificate}})
				if err := desktop.Handshake(); err != nil {
					t.Fatal(err)
				}
				if err := <-handshake; err != nil {
					t.Fatal(err)
				}
				if desktop.ConnectionState().ServerName != host {
					t.Fatal("phone SNI was not retained inside TLS")
				}
				fromPhone := []byte("mobile payload")
				if _, err := mobile.Write(fromPhone); err != nil {
					t.Fatal(err)
				}
				assertRead(t, desktop, fromPhone)
				fromDesktop := []byte("desktop payload")
				if _, err := desktop.Write(fromDesktop); err != nil {
					t.Fatal(err)
				}
				assertRead(t, mobile, fromDesktop)
				_ = mobile.Close()
			}
			h.stop(t)
			reopened := startTestHub(t, cfg)
			for _, device := range reopened.devices(t) {
				if device.Online || device.LastSeenAt <= 0 || device.Bytes == 0 {
					t.Fatalf("unexpected device after restart: %+v", device)
				}
			}
		})
	}
}
