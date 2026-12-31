package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	maxRelayPorts    = 256
	maxDomainDevices = 256
	maxControlConns  = 512
)

type config struct {
	listen      string
	host        string
	domain      string
	webDevice   string
	data        string
	firstPort   int
	lastPort    int
	loginCode   bool
	short       bool
	user        string
	disableUser string
}

func parseConfig(args []string) (config, error) {
	var c config
	var ports string
	flags := flag.NewFlagSet("qingcode-hub", flag.ContinueOnError)
	flags.StringVar(&c.listen, "listen", ":16003", "TLS HTTP/1.1 management and desktop relay address")
	flags.StringVar(&c.host, "host", "", "public IP or hostname for the Hub")
	flags.StringVar(&ports, "ports", "", "phone relay port or range (default: share -listen)")
	flags.StringVar(&c.domain, "domain", "", "optional wildcard DNS suffix for the shared relay port")
	flags.StringVar(&c.webDevice, "web-device", "", "device ID to serve at the Hub's IP web address")
	flags.StringVar(&c.data, "data", "./hub-data", "private identity and device state directory")
	flags.StringVar(&c.user, "user", "", "create an isolated user with -login-code (print once)")
	flags.StringVar(&c.disableUser, "disable-user", "", "revoke a user and all of their devices")
	flags.BoolVar(&c.short, "short", false, "generate a compact member login with -login-code -user NAME")
	flags.BoolVar(&c.loginCode, "login-code", false, "print the owner login code for an initialized Hub and exit")
	if err := flags.Parse(args); err != nil {
		return c, err
	}
	if (c.short && c.user == "") || (c.user != "" && (!c.loginCode || !userName.MatchString(c.user))) ||
		(c.disableUser != "" && (c.loginCode || !userName.MatchString(c.disableUser))) {
		return c, errors.New("use -login-code -user NAME or -disable-user NAME with a lowercase name")
	}
	if flags.NArg() != 0 {
		return c, errors.New("unexpected positional arguments")
	}
	_, controlPort, err := net.SplitHostPort(c.listen)
	if err != nil || parsePort(controlPort) == 0 {
		return c, errors.New("-listen must have a valid numeric port")
	}
	if net.ParseIP(c.host) == nil && !validDNS(c.host) {
		return c, errors.New("-host must be a public IP or hostname without a port")
	}
	if c.data == "" {
		return c, errors.New("-data cannot be empty")
	}
	if c.loginCode || c.disableUser != "" {
		return c, nil
	}
	c.domain = strings.ToLower(c.domain)
	if c.domain != "" && (!validDNS(c.domain) || !strings.Contains(c.domain, ".") || len(c.domain) > 218 || net.ParseIP(c.domain) != nil) {
		return c, errors.New("-domain must be a DNS suffix without '*.'")
	}
	if ports == "" {
		ports = controlPort
	}
	// 无域名时 APK 直接拨 IPv4，只把合成名称用于 TLS SNI。管理请求不带 SNI。
	if c.domain == "" && ports == controlPort {
		ip := net.ParseIP(c.host)
		if ip == nil || ip.To4() == nil || ip.String() != c.host {
			return c, errors.New("provide a public IPv4 address, a -domain suffix or separate -ports")
		}
		c.domain = c.host + ".qnhub.invalid"
	}
	first, last, ranged := strings.Cut(ports, "-")
	if !ranged {
		last = first
	}
	c.firstPort, c.lastPort = parsePort(first), parsePort(last)
	if c.firstPort == 0 || c.lastPort < c.firstPort || c.lastPort-c.firstPort >= maxRelayPorts {
		return c, fmt.Errorf("-ports must specify one port or an ascending range of at most %d ports", maxRelayPorts)
	}
	if c.domain != "" && c.firstPort != c.lastPort {
		return c, errors.New("-domain requires one shared port in -ports")
	}
	if port := parsePort(controlPort); port >= c.firstPort && port <= c.lastPort && !c.sharedPort() {
		return c, errors.New("-listen port overlaps -ports")
	}
	if c.webDevice != "" {
		if _, ok := decodeHex(c.webDevice, 16); !ok || net.ParseIP(c.host) == nil ||
			(c.domain != "" && c.domain != c.host+".qnhub.invalid") {
			return c, errors.New("-web-device requires a device ID and an IP relay without wildcard DNS")
		}
	}
	return c, nil
}

func parsePort(value string) int {
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != value {
		return 0
	}
	return n
}

func validDNS(name string) bool {
	if len(name) == 0 || len(name) > 253 {
		return false
	}
	for _, label := range strings.Split(name, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, c := range label {
			if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-') {
				return false
			}
		}
	}
	return true
}

func (c config) mode() string {
	if c.domain != "" {
		return "domain"
	}
	return "ip"
}

func (c config) sharedPort() bool {
	_, port, _ := net.SplitHostPort(c.listen)
	return c.domain != "" && c.firstPort == c.lastPort && parsePort(port) == c.firstPort
}

func (c config) validDevicePort(port int) bool {
	if c.domain != "" {
		return port == 0
	}
	return port >= c.firstPort && port <= c.lastPort
}

func ownerLoginURL(c config, identity identity) string {
	_, port, _ := net.SplitHostPort(c.listen)
	query := url.Values{"host": {c.host}, "port": {port}, "fp": {identity.fingerprint}, "key": {identity.account}}
	return (&url.URL{Scheme: "qnhub", Host: "login", RawQuery: query.Encode()}).String()
}

func main() {
	args := os.Args[1:]
	// 部署包只需一个二进制。另存为 hubctl 时直接进入管理界面，避免无参数时启动服务。
	cli := strings.TrimSuffix(strings.ToLower(filepath.Base(os.Args[0])), ".exe") == "hubctl"
	if !cli && len(args) > 0 && args[0] == "ctl" {
		cli, args = true, args[1:]
	}
	if cli {
		if err := runCLI(args, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, "hubctl:", err)
			os.Exit(1)
		}
		return
	}
	cfg, err := parseConfig(os.Args[1:])
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		log.Fatal(err)
	}
	if cfg.disableUser != "" {
		if err := os.Remove(memberFile(filepath.Clean(cfg.data), cfg.disableUser)); err != nil {
			log.Fatal(err)
		}
		return
	}
	if cfg.loginCode {
		identity, err := loadIdentity(cfg.data, cfg.host, false)
		if err != nil {
			log.Fatal(err)
		}
		if cfg.short {
			_, port, _ := net.SplitHostPort(cfg.listen)
			code, key, err := newShortLogin(cfg.user, hubLogin{host: cfg.host, port: port, fingerprint: identity.fingerprint})
			if err != nil {
				log.Fatal(err)
			}
			if err := publishMember(cfg.data, cfg.user, key); err != nil {
				log.Fatal(err)
			}
			fmt.Println(code)
			return
		}
		if cfg.user != "" {
			identity.account, err = createMember(cfg.data, cfg.user)
			if err != nil {
				log.Fatal(err)
			}
		}
		fmt.Println(ownerLoginURL(cfg, identity))
		return
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, cfg); err != nil {
		log.Fatal(err)
	}
}

func run(ctx context.Context, cfg config) error {
	control, err := net.Listen("tcp", cfg.listen)
	if err != nil {
		return fmt.Errorf("listen for Hub API: %w", err)
	}
	defer control.Close()
	bind, _, _ := net.SplitHostPort(cfg.listen)
	listeners := make([]net.Listener, 0, cfg.lastPort-cfg.firstPort+1)
	if !cfg.sharedPort() {
		for port := cfg.firstPort; port <= cfg.lastPort; port++ {
			listener, err := net.Listen("tcp", net.JoinHostPort(bind, strconv.Itoa(port)))
			if err != nil {
				return fmt.Errorf("listen for relay: %w", err)
			}
			defer listener.Close()
			listeners = append(listeners, listener)
		}
	}

	if err := os.MkdirAll(cfg.data, 0700); err != nil {
		return err
	}
	if info, err := os.Stat(cfg.data); err != nil {
		return err
	} else if info.Mode().Perm()&0022 != 0 {
		return errors.New("-data must not be writable by group or others")
	}
	identity, err := loadIdentity(cfg.data, cfg.host, true)
	if err != nil {
		return err
	}
	h, err := openHub(cfg, identity.account)
	if err != nil {
		return err
	}
	h.fingerprint = identity.fingerprint
	server := &http.Server{
		Handler: h, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 8 * time.Second,
		WriteTimeout: 30 * time.Second, IdleTimeout: 35 * time.Second, MaxHeaderBytes: 8192,
		TLSConfig: &tls.Config{
			Certificates: []tls.Certificate{identity.certificate}, MinVersion: tls.VersionTLS12,
			NextProtos: []string{"http/1.1"},
		},
	}
	stop := make(chan error, len(listeners)+2)
	controlSlots := make(chan struct{}, maxControlConns)
	var apiListener net.Listener = &boundedListener{Listener: control, slots: controlSlots}
	if cfg.sharedPort() {
		routed := &routedListener{Listener: control, ready: make(chan net.Conn), done: make(chan struct{})}
		apiListener = routed
		go func() { stop <- h.serveShared(routed, controlSlots) }()
	}
	for i, listener := range listeners {
		port := cfg.firstPort + i
		bounded := &boundedListener{Listener: listener, slots: h.publicSlots}
		go func() { stop <- h.servePublic(bounded, port) }()
	}
	go func() {
		stop <- server.Serve(tls.NewListener(apiListener, server.TLSConfig))
	}()
	log.Printf("Hub listening on %s, relay ports %d-%d, TLS SHA-256 %s", cfg.listen, cfg.firstPort, cfg.lastPort, identity.fingerprint)

	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	var runErr error
running:
	for {
		select {
		case <-ctx.Done():
			break running
		case runErr = <-stop:
			break running
		case <-ticker.C:
			if err := h.reloadMembers(); err != nil {
				runErr = fmt.Errorf("reload users: %w", err)
				break running
			}
			if err := h.flush(); err != nil {
				log.Printf("save Hub state: %v", err)
			}
		}
	}
	for _, listener := range listeners {
		_ = listener.Close()
	}
	_ = apiListener.Close()
	h.stop()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		_ = server.Close()
	}
	h.relays.Wait()
	return errors.Join(runErr, h.flush())
}
