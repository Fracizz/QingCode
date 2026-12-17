package main

import (
	"log"
	"sync"
	"time"
)

// 拒绝和超时按原因限频写日志，排查「偶尔连不上」时能看到发生过什么，又不会被扫描流量刷屏。
const eventLogInterval = 10 * time.Second

type eventLog struct {
	mu      sync.Mutex
	entries map[string]*eventEntry
	now     func() time.Time
	printf  func(string, ...any)
}

type eventEntry struct {
	last       time.Time
	suppressed int
}

func newEventLog() *eventLog {
	return &eventLog{entries: make(map[string]*eventEntry), now: time.Now, printf: log.Printf}
}

// note 记录一次事件；同一原因 10 秒内只输出一行，下一行附带期间省略的次数。
func (l *eventLog) note(reason, detail string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	now := l.now()
	entry := l.entries[reason]
	if entry == nil {
		if len(l.entries) >= 64 {
			l.entries = make(map[string]*eventEntry)
		}
		entry = &eventEntry{}
		l.entries[reason] = entry
	}
	if !entry.last.IsZero() && now.Sub(entry.last) < eventLogInterval {
		entry.suppressed++
		l.mu.Unlock()
		return
	}
	suppressed := entry.suppressed
	entry.last, entry.suppressed = now, 0
	l.mu.Unlock()
	if suppressed > 0 {
		l.printf("relay %s: %s (另有 %d 次未记录)", reason, detail, suppressed)
	} else {
		l.printf("relay %s: %s", reason, detail)
	}
}
