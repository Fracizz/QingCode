package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"net"
	"strconv"
	"strings"
)

// Compact logins retain the full TLS pin. Only the endpoint is encoded, not secret.
func shortAccount(user string, l hubLogin) string {
	pin, _ := hex.DecodeString(l.fingerprint)
	data := binary.BigEndian.AppendUint16(nil, uint16(parsePort(l.port)))
	data = append(data, pin...)
	return user + "@" + base64.RawURLEncoding.EncodeToString(append(data, l.host...))
}

func parseAccount(account string) (hubLogin, string, error) {
	invalid := errors.New("无效的 Hub 账号")
	user, encoded, ok := strings.Cut(account, "@")
	if !ok || !userName.MatchString(user) || len(encoded) > 400 || strings.ContainsAny(encoded, "\r\n") {
		return hubLogin{}, "", invalid
	}
	if l, ok := parseRoute(encoded); ok {
		return l, user, nil
	}
	data, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || len(data) <= 34 {
		return hubLogin{}, "", invalid
	}
	port := binary.BigEndian.Uint16(data)
	host := string(data[34:])
	if port == 0 || (net.ParseIP(host) == nil && !validDNS(host)) {
		return hubLogin{}, "", invalid
	}
	return hubLogin{host: host, port: strconv.Itoa(int(port)), fingerprint: hex.EncodeToString(data[2:34])}, user, nil
}

// A generated 128-bit password maps to the existing bearer format for old servers.
func passwordKey(user, password string) string {
	if isToken(password) {
		return password
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(password)
	if err != nil || len(raw) != 16 || len(password) != 22 || !userName.MatchString(user) {
		return ""
	}
	digest := sha256.Sum256([]byte("qingcode-hub-v1:" + user + ":" + password))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

func newShortLogin(user string, l hubLogin) (string, string, error) {
	var password [16]byte
	if _, err := rand.Read(password[:]); err != nil {
		return "", "", err
	}
	p := base64.RawURLEncoding.EncodeToString(password[:])
	return shortAccount(user, l) + ":" + p, passwordKey(user, p), nil
}
