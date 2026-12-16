package main

import (
	"net"
	"sync"
	"time"
)

const (
	maxSourceEntries = 4096
	sourceRetention  = time.Minute
)

type sourceState struct {
	tokens float64
	last   time.Time
}

type ipLimiter struct {
	mu       sync.Mutex
	entries  map[string]sourceState
	rate     float64
	capacity float64
	sweep    time.Time
}

func newIPLimiter(rate, capacity float64) *ipLimiter {
	return &ipLimiter{entries: make(map[string]sourceState), rate: rate, capacity: capacity}
}

func (l *ipLimiter) allow(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	if ip := net.ParseIP(host); ip != nil && ip.To4() == nil {
		host = ip.Mask(net.CIDRMask(64, 128)).String()
	}
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.After(l.sweep) {
		for key, value := range l.entries {
			if now.Sub(value.last) > sourceRetention {
				delete(l.entries, key)
			}
		}
		l.sweep = now.Add(15 * time.Second)
	}
	entry, exists := l.entries[host]
	if exists {
		entry.tokens = min(l.capacity, entry.tokens+now.Sub(entry.last).Seconds()*l.rate)
	} else {
		if len(l.entries) >= maxSourceEntries {
			return false
		}
		entry.tokens = l.capacity
	}
	entry.last = now
	allowed := entry.tokens >= 1
	if allowed {
		entry.tokens--
	}
	l.entries[host] = entry
	return allowed
}

type countedConn struct {
	net.Conn
	slots chan struct{}
	once  sync.Once
}

func (c *countedConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() { <-c.slots })
	return err
}

type boundedListener struct {
	net.Listener
	slots chan struct{}
}

func acquireConn(conn net.Conn, slots chan struct{}) net.Conn {
	select {
	case slots <- struct{}{}:
		return &countedConn{Conn: conn, slots: slots}
	default:
		_ = conn.Close()
		return nil
	}
}

func (l *boundedListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if counted := acquireConn(conn, l.slots); counted != nil {
			return counted, nil
		}
	}
}
