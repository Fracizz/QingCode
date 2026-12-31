package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// An additional password belongs to one immutable member scope. Old and new
// desktops still verify grants with their own credential, never a stored digest.
type memberPassword struct {
	User    string
	Scope   string
	Salt    string
	Digest  string
	Wrapped []byte
}

func passwordFile(dir, scope string) string {
	return filepath.Join(dir, "users", scope+".password")
}

func digestKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

func (p memberPassword) context() string {
	return "qingcode-hub/member-password/v1/" + p.User + "/" + p.Scope + "/" + p.Salt
}

func (p memberPassword) password(original string) string {
	mac := hmac.New(sha256.New, []byte(original))
	mac.Write([]byte(p.context()))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)[:16])
}

func wrappingCipher(key string) (cipher.AEAD, error) {
	raw := sha256.Sum256([]byte("qingcode-hub/wrap/v1/" + key))
	block, err := aes.NewCipher(raw[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func (p *memberPassword) seal(original string) error {
	key := passwordKey(p.User, p.password(original))
	p.Digest = digestKey(key)
	aead, err := wrappingCipher(key)
	if err != nil {
		return err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err = rand.Read(nonce); err != nil {
		return err
	}
	p.Wrapped = aead.Seal(nonce, nonce, []byte(original), []byte(p.context()))
	return nil
}

func (p memberPassword) grantKeys(login string) (original, additional string, ok bool) {
	original = login
	if digestKey(login) == p.Digest {
		aead, err := wrappingCipher(login)
		if err != nil || len(p.Wrapped) <= aead.NonceSize() {
			return "", "", false
		}
		n := aead.NonceSize()
		raw, err := aead.Open(nil, p.Wrapped[:n], p.Wrapped[n:], []byte(p.context()))
		if err != nil {
			return "", "", false
		}
		original = string(raw)
	}
	additional = passwordKey(p.User, p.password(original))
	return original, additional, digestKey(original) == p.Scope && digestKey(additional) == p.Digest
}

func readPasswords(dir string, users map[string]string) map[string]memberPassword {
	result := map[string]memberPassword{}
	for scope, name := range users {
		data, err := readPrivate(passwordFile(dir, scope))
		var p memberPassword
		if err == nil && json.Unmarshal(data, &p) == nil && p.User == name && p.Scope == scope {
			if _, ok := decodeHex(p.Digest, 32); ok {
				result[p.Digest] = p
			}
		}
	}
	return result
}

// Local administrator opt-in. Only a matching, already authenticated member can
// complete the request. No user-provided path is handled by the daemon.
var enrollmentMu sync.Mutex

func (h *hub) enrollPassword(scope, user, original string) {
	if scope == "" || user == "" || digestKey(original) != scope {
		return
	}
	path := passwordFile(h.cfg.data, scope)
	if _, err := os.Lstat(path + ".request"); err != nil {
		return
	}
	enrollmentMu.Lock()
	defer enrollmentMu.Unlock()
	data, err := readPrivate(path + ".request")
	if err != nil {
		return
	}
	salt := strings.TrimSpace(string(data))
	if _, ok := decodeHex(salt, 16); !ok {
		return
	}
	info, err := os.Stat(path + ".request")
	if err != nil || time.Since(info.ModTime()) > 5*time.Minute {
		return
	}
	if _, err = os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return
	}
	current, err := readPrivate(memberFile(h.cfg.data, user))
	if err != nil || string(current) != scope {
		return
	}
	p := memberPassword{User: user, Scope: scope, Salt: salt}
	if p.seal(original) != nil {
		return
	}
	record, err := json.Marshal(p)
	if err != nil {
		return
	}
	account := shortAccount(user, hubLogin{host: h.cfg.host, port: strconv.Itoa(h.controlPort()), fingerprint: h.fingerprint})
	if writeLoginFile(path+".issued", account+":"+p.password(original)) != nil {
		return
	}
	if err = writePrivate(path, record); err != nil {
		os.Remove(path + ".issued")
		return
	}
	os.Remove(path + ".request")
}

// Re-running after interruption can collect the private result but cannot
// silently replace an existing password.
func addMemberPassword(dir, user, out string) error {
	return issueMemberPassword(dir, user, out, false)
}

func issueMemberPassword(dir, user, out string, v2 bool) error {
	if out == "" {
		return errors.New("请指定 --out")
	}
	member, err := readPrivate(memberFile(dir, user))
	if err != nil {
		return err
	}
	scope := string(member)
	if _, ok := decodeHex(scope, 32); !ok {
		return errors.New("无效的用户摘要")
	}
	path := passwordFile(dir, scope)
	if _, err = os.Lstat(out); !errors.Is(err, os.ErrNotExist) {
		return errors.New("请指定新的输出文件")
	}
	if _, err = os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		if info, err := os.Stat(path + ".request"); err == nil && time.Since(info.ModTime()) > 5*time.Minute {
			os.Remove(path + ".request")
		}
		salt, err := newID()
		if err != nil {
			return err
		}
		if err = writeLoginFile(path+".request", salt); err != nil {
			return err
		}
		defer os.Remove(path + ".request")
		until := time.Now().Add(5 * time.Minute)
		for {
			if _, err = os.Lstat(path); err == nil {
				break
			}
			if time.Now().After(until) {
				return errors.New("等待原账号登录超时，请在电脑打开我的设备后重试")
			}
			time.Sleep(250 * time.Millisecond)
		}
	}
	code, err := readPrivate(path + ".issued")
	if err != nil {
		return errors.New("此用户已有附加密码，不能重复签发")
	}
	value := strings.TrimSpace(string(code))
	l, err := parseLogin(value)
	record := readPasswords(dir, map[string]string{scope: user})
	if err != nil || record[digestKey(l.key)].Scope != scope {
		return errors.New("附加密码与原账号不匹配")
	}
	if v2 {
		value, err = routeFile(value)
		if err != nil {
			return err
		}
	}
	if err = writeLoginFile(out, value); err != nil {
		return err
	}
	return os.Remove(path + ".issued")
}
