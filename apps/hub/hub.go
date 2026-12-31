package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

const (
	waitTimeout = 20 * time.Second
	onlineGrace = 30 * time.Second
	// 手机首页刷新会按「主机 × Agent」并发发起请求，上限与电脑端同时转发的 64 条一致。
	maxPerDevice = 64
	// 一次长轮询最多交出的待转发连接数，电脑端随后并行领取。
	maxWaitBatch   = 32
	maxPublicConns = 256
)

type Device struct {
	Additional  bool   `json:"additional,omitempty"`
	Portal      bool   `json:"portal,omitempty"`
	WebHTTP     bool   `json:"webHttp,omitempty"`
	User        string `json:"user,omitempty"`
	ID          string `json:"id"`
	Name        string `json:"name"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	Fingerprint string `json:"fingerprint"`
	Online      bool   `json:"online"`
	LastSeenAt  int64  `json:"lastSeenAt"`
	Bytes       uint64 `json:"bytes"`
}

type deviceState struct {
	diskDevice
	changed chan struct{}
	poller  *longPoll
	lease   time.Time
	streams map[string]*relayStream
	active  int
}

type longPoll struct{ replaced bool }

type relayStream struct {
	id      string
	seq     uint64
	public  net.Conn
	relay   net.Conn
	prefix  []byte
	issued  bool
	matched chan struct{}
	done    chan struct{}
}

type hub struct {
	cfg           config
	path          string
	fingerprint   string
	sessions      map[string]*portalSession
	adminSessions map[string]time.Time
	adminAuthMu   sync.Mutex // Serialize password verification and session issuance with password changes.
	passwordMu    sync.Mutex // Bound password derivation without blocking relay traffic.
	membersMu     sync.Mutex // Serialize account file changes with the periodic reload.
	accountHash   [32]byte
	users         map[string]string
	passwords     map[string]memberPassword

	mu         sync.Mutex
	devices    map[string]*deviceState
	byPort     map[int]*deviceState
	bySecret   map[[32]byte]*deviceState
	totalBytes uint64
	streamSeq  uint64
	closed     bool
	dirty      bool

	relays      sync.WaitGroup
	publicSlots chan struct{}
	publicRate  *ipLimiter
	controlRate *ipLimiter
	events      *eventLog
}

var (
	errNoPorts        = errors.New("no relay port available")
	errDeviceMissing  = errors.New("device not found")
	errDeviceRevoked  = errors.New("device not authorized")
	errPollReplaced   = errors.New("poll replaced")
	errServerClosed   = errors.New("hub shutting down")
	errStreamNotFound = errors.New("stream not available")
)

func openHub(cfg config, account string) (*hub, error) {
	h := &hub{
		adminSessions: make(map[string]time.Time),
		sessions:      make(map[string]*portalSession), cfg: cfg, path: filepath.Join(cfg.data, "devices.json"), accountHash: sha256.Sum256([]byte(account)),
		devices: make(map[string]*deviceState), byPort: make(map[int]*deviceState),
		bySecret: make(map[[32]byte]*deviceState), publicSlots: make(chan struct{}, maxPublicConns),
		publicRate: newIPLimiter(16, 64), controlRate: newIPLimiter(12, 48), events: newEventLog(),
	}
	state, err := readState(h.path, cfg.mode())
	if err != nil {
		return nil, err
	}
	h.totalBytes = state.TotalBytes
	for _, saved := range state.Devices {
		_, idOK := decodeHex(saved.ID, 16)
		secret, secretOK := decodeHex(saved.SecretHash, 32)
		_, fpOK := decodeHex(saved.Fingerprint, 32)
		if !idOK || !secretOK || !fpOK || !validName(saved.Name) || saved.LastSeenAt < 0 ||
			!cfg.validDevicePort(saved.Port) || h.devices[saved.ID] != nil ||
			(cfg.domain == "" && h.byPort[saved.Port] != nil) || h.bySecret[[32]byte(secret)] != nil {
			return nil, errors.New("invalid device state or relay port unavailable")
		}
		h.addDeviceLocked(saved, [32]byte(secret))
	}
	return h, h.reloadMembers()
}

func (h *hub) addDeviceLocked(saved diskDevice, secret [32]byte) *deviceState {
	d := &deviceState{diskDevice: saved, changed: make(chan struct{}), streams: make(map[string]*relayStream)}
	h.devices[d.ID] = d
	if h.cfg.domain == "" {
		h.byPort[d.Port] = d
	}
	h.bySecret[secret] = d
	return d
}

func (d *deviceState) notifyLocked() {
	close(d.changed)
	d.changed = make(chan struct{})
}

func (d *deviceState) onlineLocked(now time.Time) bool {
	return d.poller != nil || d.active > 0 || now.Before(d.lease)
}

func (h *hub) describeLocked(d *deviceState, now time.Time) Device {
	host, port := h.cfg.host, d.Port
	if h.cfg.domain != "" {
		host, port = d.ID+"."+h.cfg.domain, h.cfg.firstPort
	}
	return Device{
		Additional: d.Additional, Portal: true, WebHTTP: h.cfg.domainWebHTTP() || h.cfg.webDevice == d.ID, User: h.users[d.Scope], ID: d.ID, Name: d.Name, Port: port, Host: host, Fingerprint: d.Fingerprint,
		Online: d.onlineLocked(now), LastSeenAt: d.LastSeenAt, Bytes: d.Bytes,
	}
}

func (h *hub) listDevices(scope string) []Device {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	devices := make([]Device, 0, len(h.devices))
	for _, d := range h.devices {
		if scope == "" || d.Scope == scope {
			devices = append(devices, h.describeLocked(d, now))
		}
	}
	sort.Slice(devices, func(i, j int) bool {
		if devices[i].Port != devices[j].Port {
			return devices[i].Port < devices[j].Port
		}
		return devices[i].ID < devices[j].ID
	})
	return devices
}

func (h *hub) register(scope, name, fingerprint string, additional bool) (Device, string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return Device{}, "", errServerClosed
	}
	if scope != "" {
		if h.users[scope] == "" {
			return Device{}, "", errDeviceRevoked
		}
		count := 0
		for _, existing := range h.devices {
			if existing.Scope == scope {
				count++
			}
		}
		if count >= 16 {
			return Device{}, "", errNoPorts
		}
	}
	port := 0
	if h.cfg.domain == "" {
		for candidate := h.cfg.firstPort; candidate <= h.cfg.lastPort; candidate++ {
			if h.byPort[candidate] == nil {
				port = candidate
				break
			}
		}
		if port == 0 {
			return Device{}, "", errNoPorts
		}
	} else if len(h.devices) >= maxDomainDevices {
		return Device{}, "", errNoPorts
	}
	id, err := newID()
	if err != nil {
		return Device{}, "", err
	}
	secret, err := token()
	if err != nil {
		return Device{}, "", err
	}
	digest := sha256.Sum256([]byte(secret))
	saved := diskDevice{Scope: scope, Additional: additional,
		ID: id, Name: name, Port: port, Fingerprint: fingerprint, SecretHash: hex.EncodeToString(digest[:]),
	}
	d := h.addDeviceLocked(saved, digest)
	if err := h.saveLocked(); err != nil {
		delete(h.bySecret, digest)
		delete(h.byPort, port)
		delete(h.devices, id)
		return Device{}, "", err
	}
	return h.describeLocked(d, time.Now()), secret, nil
}

func (h *hub) revoke(scope, id string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return errServerClosed
	}
	d := h.devices[id]
	if d == nil || (scope != "" && d.Scope != scope) {
		return errDeviceMissing
	}
	delete(h.devices, id)
	if err := h.saveLocked(); err != nil {
		h.devices[id] = d
		return err
	}
	h.disconnectLocked(d)
	return nil
}

func (h *hub) disconnectLocked(d *deviceState) {
	secret, _ := decodeHex(d.SecretHash, 32)
	delete(h.bySecret, [32]byte(secret))
	delete(h.byPort, d.Port)
	d.notifyLocked()
	for _, stream := range d.streams {
		h.removeStreamLocked(d, stream)
	}
}

func (h *hub) findDevice(auth [32]byte) *deviceState {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.bySecret[auth]
}

func (h *hub) touchLocked(d *deviceState) {
	now := time.Now()
	d.LastSeenAt = now.UnixMilli()
	d.lease = now.Add(onlineGrace)
	h.dirty = true
}

// waitForStream 交出等待电脑领取的连接，按到达顺序排列。batch 为 false 时只交一条，兼容旧版电脑。
func (h *hub) waitForStream(ctx context.Context, d *deviceState, batch bool) ([]string, error) {
	timeout := time.NewTimer(waitTimeout)
	defer timeout.Stop()
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.checkDeviceLocked(d); err != nil {
		return nil, err
	}
	poll := &longPoll{}
	if d.poller != nil {
		d.poller.replaced = true
		d.notifyLocked()
	}
	d.poller = poll
	h.touchLocked(d)
	defer func() {
		if d.poller == poll {
			d.poller = nil
		}
	}()
	for {
		if err := h.checkDeviceLocked(d); err != nil {
			return nil, err
		}
		if poll.replaced {
			return nil, errPollReplaced
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if ids := issueStreamsLocked(d, batch); len(ids) > 0 {
			return ids, nil
		}
		changed := d.changed
		h.mu.Unlock()
		select {
		case <-changed:
			h.mu.Lock()
		case <-ctx.Done():
			h.mu.Lock()
			return nil, ctx.Err()
		case <-timeout.C:
			h.mu.Lock()
			return nil, nil
		}
	}
}

func issueStreamsLocked(d *deviceState, batch bool) []string {
	pending := make([]*relayStream, 0, len(d.streams))
	for _, stream := range d.streams {
		if stream.prefix != nil && !stream.issued {
			pending = append(pending, stream)
		}
	}
	// 先到的手机连接先领取，避免某个请求一直排在后面直到超时。
	sort.Slice(pending, func(i, j int) bool { return pending[i].seq < pending[j].seq })
	limit := 1
	if batch {
		limit = maxWaitBatch
	}
	ids := make([]string, 0, min(limit, len(pending)))
	for _, stream := range pending[:min(limit, len(pending))] {
		stream.issued = true
		ids = append(ids, stream.id)
	}
	return ids
}

func (h *hub) checkDeviceLocked(d *deviceState) error {
	if h.closed {
		return errServerClosed
	}
	if h.devices[d.ID] != d {
		return errDeviceRevoked
	}
	return nil
}

func (h *hub) removeStreamLocked(d *deviceState, stream *relayStream) {
	if d.streams[stream.id] != stream {
		return
	}
	delete(d.streams, stream.id)
	close(stream.done)
	_ = stream.public.Close()
	if stream.relay == nil {
		close(stream.matched)
	} else {
		d.active--
		// 关闭底层连接，避免 TLS close_notify 等待未读取数据的客户端。
		relay := stream.relay
		if secure, ok := relay.(*tls.Conn); ok {
			relay = secure.NetConn()
		}
		_ = relay.Close()
	}
}

func (h *hub) addTraffic(d *deviceState, n int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	d.Bytes += uint64(n)
	h.totalBytes += uint64(n)
	h.dirty = true
}

func (h *hub) saveLocked() error {
	devices := make([]diskDevice, 0, len(h.devices))
	for _, d := range h.devices {
		devices = append(devices, d.diskDevice)
	}
	sort.Slice(devices, func(i, j int) bool { return devices[i].ID < devices[j].ID })
	data, err := json.Marshal(diskState{Version: 1, Mode: h.cfg.mode(), TotalBytes: h.totalBytes, Devices: devices})
	if err != nil {
		return err
	}
	if err := writePrivate(h.path, data); err != nil {
		return err
	}
	h.dirty = false
	return nil
}

func (h *hub) flush() error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.dirty {
		return nil
	}
	return h.saveLocked()
}

func (h *hub) stop() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	h.sweepPortalLocked()
	for _, d := range h.devices {
		d.notifyLocked()
		for _, stream := range d.streams {
			h.removeStreamLocked(d, stream)
		}
	}
}
