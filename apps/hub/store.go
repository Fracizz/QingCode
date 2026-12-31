package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type diskDevice struct {
	Additional  bool   `json:"additional,omitempty"`
	ClientKind  string `json:"clientKind,omitempty"`
	Scope       string `json:"scope,omitempty"`
	ID          string `json:"id"`
	Name        string `json:"name"`
	Port        int    `json:"port"`
	Fingerprint string `json:"fingerprint"`
	LastSeenAt  int64  `json:"lastSeenAt"`
	Bytes       uint64 `json:"bytes"`
	SecretHash  string `json:"secretHash"`
}

type diskState struct {
	Version    int          `json:"version"`
	Mode       string       `json:"mode"`
	TotalBytes uint64       `json:"totalBytes"`
	Devices    []diskDevice `json:"devices"`
}

type identity struct {
	account     string
	certificate tls.Certificate
	fingerprint string
}

func token() (string, error) {
	var data [32]byte
	if _, err := rand.Read(data[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(data[:]), nil
}

func isToken(value string) bool {
	return len(value) == 43 && strings.IndexFunc(value, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_')
	}) == -1
}

func newID() (string, error) {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(data[:]), nil
}

func decodeHex(value string, count int) ([]byte, bool) {
	if len(value) != count*2 || value != strings.ToLower(value) {
		return nil, false
	}
	decoded, err := hex.DecodeString(value)
	return decoded, err == nil
}

func loadIdentity(dir, host string, create bool) (identity, error) {
	var result identity
	accountPath := filepath.Join(dir, "account.key")
	account, err := readPrivate(accountPath)
	if errors.Is(err, os.ErrNotExist) && create {
		key, randomErr := token()
		if randomErr != nil {
			return result, randomErr
		}
		account = []byte(key + "\n")
		err = writePrivate(accountPath, account)
	}
	if err != nil {
		return result, fmt.Errorf("account key: %w", err)
	}
	result.account = strings.TrimSpace(string(account))
	if !isToken(result.account) {
		return result, errors.New("invalid account key")
	}
	certPath := filepath.Join(dir, "tls.pem")
	cert, err := readPrivate(certPath)
	if errors.Is(err, os.ErrNotExist) && create {
		cert, err = makeCertificate(host)
		if err == nil {
			err = writePrivate(certPath, cert)
		}
	}
	if err != nil {
		return result, fmt.Errorf("TLS identity: %w", err)
	}
	result.certificate, err = tls.X509KeyPair(cert, cert)
	if err != nil {
		return result, fmt.Errorf("TLS identity: %w", err)
	}
	fingerprint := sha256.Sum256(result.certificate.Certificate[0])
	result.fingerprint = hex.EncodeToString(fingerprint[:])
	return result, nil
}

func makeCertificate(host string) ([]byte, error) {
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: serial.Add(serial, big.NewInt(1)),
		Subject:      pkix.Name{CommonName: "QingCode Hub"},
		NotBefore:    now.Add(-5 * time.Minute),
		NotAfter:     now.AddDate(10, 0, 0),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	if ip := net.ParseIP(host); ip != nil {
		template.IPAddresses = []net.IP{ip}
	} else {
		template.DNSNames = []string{host}
	}
	cert, err := x509.CreateCertificate(rand.Reader, template, template, &private.PublicKey, private)
	if err != nil {
		return nil, err
	}
	key, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return nil, err
	}
	return append(
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert}),
		pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key})...,
	), nil
}

func readState(path, mode string) (diskState, error) {
	var state diskState
	data, err := readPrivate(path)
	if errors.Is(err, os.ErrNotExist) {
		return diskState{Version: 1, Mode: mode}, nil
	}
	if err != nil {
		return state, err
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return state, fmt.Errorf("read device state: %w", err)
	}
	if state.Version != 1 || state.Mode != mode {
		return state, errors.New("device state version or port mode does not match this server")
	}
	return state, nil
}

func readPrivate(path string) ([]byte, error) {
	stat, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !stat.Mode().IsRegular() || stat.Mode().Perm() != 0600 {
		return nil, fmt.Errorf("%s must be a regular file with mode 0600", filepath.Base(path))
	}
	return os.ReadFile(path)
}

func writePrivate(path string, contents []byte) error {
	dir := filepath.Dir(path)
	file, err := os.CreateTemp(dir, ".hub-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if _, err = file.Write(contents); err != nil {
		return err
	}
	if err = file.Sync(); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	if err = os.Rename(file.Name(), path); err != nil {
		return err
	}
	// rename 已提交状态，目录同步失败时不能回滚内存里的授权状态。
	if parent, openErr := os.Open(dir); openErr == nil {
		_ = parent.Sync()
		_ = parent.Close()
	}
	return nil
}
