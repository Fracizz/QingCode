package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"net/netip"
	"os"
	"strconv"
	"strings"
)

// A v2 suffix carries the IPv4 address and big-endian port. The final
// character catches transcription errors. It is not a server identity.
const routeAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

func routeSuffix(l hubLogin) string {
	addr, err := netip.ParseAddr(l.host)
	port := parsePort(l.port)
	if err != nil || !addr.Is4() || port == 0 {
		return ""
	}
	raw := binary.BigEndian.AppendUint16(addr.AsSlice(), uint16(port))
	payload := base64.RawURLEncoding.EncodeToString(raw)
	check := 2
	for _, c := range payload {
		check = (check*33 + strings.IndexRune(routeAlphabet, c)) % 64
	}
	return "2" + payload + string(routeAlphabet[check])
}

func parseRoute(s string) (hubLogin, bool) {
	if len(s) != 10 || s[0] != '2' {
		return hubLogin{}, false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(s[1:9])
	if err != nil || len(raw) != 6 {
		return hubLogin{}, false
	}
	l := hubLogin{host: netip.AddrFrom4([4]byte(raw[:4])).String(), port: strconv.Itoa(int(binary.BigEndian.Uint16(raw[4:])))}
	return l, routeSuffix(l) == s
}

// The third line is the public TLS pin for first use on self-hosted Hubs.
// It never becomes part of the password.
func routeFile(code string) (string, error) {
	account, password, _ := strings.Cut(code, ":")
	l, user, err := parseAccount(account)
	if err != nil || l.fingerprint == "" || routeSuffix(l) == "" || passwordKey(user, password) == "" {
		return "", errors.New("短路由账号需要 IPv4 地址和已核实的证书指纹")
	}
	return user + "@" + routeSuffix(l) + "\n" + password + "\n" + l.fingerprint, nil
}

func readMemberPair(value string) (string, error) {
	lines := strings.Split(strings.ReplaceAll(value, "\r\n", "\n"), "\n")
	if len(lines) == 1 {
		return value, nil
	}
	invalid := errors.New("无效的 Hub 账号、密码或证书指纹")
	if len(lines) > 3 {
		return "", invalid
	}
	account, password := lines[0], lines[1]
	if userName.MatchString(account) {
		account += "@" + os.Getenv("QINGCODE_HUB_SERVER")
	}
	l, user, err := parseAccount(account)
	if err != nil || passwordKey(user, password) == "" {
		return "", invalid
	}
	if len(lines) == 3 {
		if raw, err := hex.DecodeString(lines[2]); err != nil || len(raw) != 32 || l.fingerprint != "" {
			return "", invalid
		}
		l.fingerprint = strings.ToLower(lines[2])
		account = shortAccount(user, l)
	}
	return account + ":" + password, nil
}

// IPv4 Hubs use a portable short route. Domains and IPv6 keep the pinned endpoint.
func (h *hub) accountSuffix() string {
	l := hubLogin{host: h.cfg.host, port: strconv.Itoa(h.controlPort()), fingerprint: h.fingerprint}
	if suffix := routeSuffix(l); suffix != "" {
		return "@" + suffix
	}
	return shortAccount("", l)
}
