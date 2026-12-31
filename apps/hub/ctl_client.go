package main

import (
	"bytes"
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
	"strings"
	"time"
)

// Hub 使用自签证书，握手时固定登录码中的指纹，验证通过后才发送账户凭据。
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

type hubLogin struct {
	host, port, fingerprint, key string
}

func readLogin(path string) (string, error) {
	if path == "" {
		return "", errors.New("请指定 --login-file")
	}
	// 错误中不能带原始 URL、查询串或被当作文件名传入的登录码。
	file, err := os.Open(path)
	if err != nil {
		return "", errors.New("无法打开登录码文件")
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, 2049))
	if err != nil || len(raw) > 2048 {
		return "", errors.New("登录码读取失败或超过 2048 字节")
	}
	value := strings.TrimSpace(string(raw))
	if user, password, pair := strings.Cut(value, "\n"); pair && userName.MatchString(strings.TrimSuffix(user, "\r")) {
		account := strings.TrimSuffix(user, "\r") + "@" + os.Getenv("QINGCODE_HUB_SERVER")
		if _, _, err := parseAccount(account); err != nil {
			return "", errors.New("两行账号密码文件需要预设 QINGCODE_HUB_SERVER")
		}
		if len(password) != 22 || passwordKey(strings.TrimSuffix(user, "\r"), password) == "" {
			return "", errors.New("无效的 Hub 密码")
		}
		return account + ":" + password, nil
	}
	return value, nil
}

func parseLogin(code string) (hubLogin, error) {
	var login hubLogin
	query, ok := strings.CutPrefix(code, "qnhub://login?")
	invalid := errors.New("无效的 Hub 登录码")
	if !ok {
		account, password, found := strings.Cut(code, ":")
		l, user, err := parseAccount(account)
		if !found || err != nil {
			return login, invalid
		}
		l.key = passwordKey(user, password)
		if l.key == "" {
			return login, invalid
		}
		return l, nil
	}
	if strings.ContainsAny(query, "# \r\n\t") {
		return login, invalid
	}
	q, err := url.ParseQuery(query)
	if err != nil || len(q) != 4 {
		return login, invalid
	}
	for _, key := range []string{"host", "port", "fp", "key"} {
		if len(q[key]) != 1 {
			return login, invalid
		}
	}
	host := q.Get("host")
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") && net.ParseIP(host[1:len(host)-1]) != nil {
		host = host[1 : len(host)-1]
	}
	_, fpOK := decodeHex(q.Get("fp"), 32)
	if (net.ParseIP(host) == nil && !validDNS(host)) || parsePort(q.Get("port")) == 0 || !fpOK || !isToken(q.Get("key")) {
		return login, invalid
	}
	return hubLogin{host, q.Get("port"), q.Get("fp"), q.Get("key")}, nil
}

func (l hubLogin) address() string { return net.JoinHostPort(l.host, l.port) }

func (l hubLogin) request(method, path string, body []byte, result any) error {
	client := http.Client{
		Timeout:       10 * time.Second,
		Transport:     &http.Transport{TLSClientConfig: pinned(l.host, l.fingerprint), DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	req, err := http.NewRequest(method, "https://"+l.address()+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+l.key)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusUnauthorized, http.StatusForbidden:
		return errors.New("Hub 拒绝访问，请检查登录码或账户是否已生效")
	case http.StatusNotFound:
		return errors.New("找不到该设备或当前账户没有访问权限")
	default:
		return fmt.Errorf("Hub 请求失败 (HTTP %d)", resp.StatusCode)
	}
	const limit = 1 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || len(data) > limit || json.Unmarshal(data, result) != nil {
		return errors.New("无效的 Hub 响应")
	}
	return nil
}

type deviceList struct {
	Devices []Device
	Account string
	Role    string
}

func (l hubLogin) devices() ([]Device, error) {
	result, err := l.list()
	if err != nil {
		return nil, err
	}
	return result.Devices, nil
}
func (l hubLogin) list() (*deviceList, error) {
	var result deviceList
	if err := l.request(http.MethodGet, "/v1/devices", nil, &result); err != nil {
		return nil, err
	}
	if result.Devices == nil {
		return nil, errors.New("Hub 未返回设备列表")
	}
	for _, d := range result.Devices {
		_, ok := decodeHex(d.ID, 16)
		if !ok || !validName(d.Name) || (d.User != "" && !userName.MatchString(d.User)) {
			return nil, errors.New("Hub 返回的设备信息无效")
		}
	}
	if result.Account != "" && !userName.MatchString(result.Account) || result.Role != "" && result.Role != "owner" && result.Role != "member" {
		return nil, errors.New("无效的 Hub 账户信息")
	}
	return &result, nil
}

func (l hubLogin) revoke(id string) error {
	if _, ok := decodeHex(id, 16); !ok {
		return errors.New("请指定完整的 32 位小写设备 ID")
	}
	body, _ := json.Marshal(map[string]string{"id": id})
	var result struct{ OK bool }
	if err := l.request(http.MethodPost, "/v1/revoke", body, &result); err != nil {
		return err
	}
	if !result.OK {
		return errors.New("Hub 未确认撤销")
	}
	return nil
}
