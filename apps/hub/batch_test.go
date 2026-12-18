package main

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestWaitIssuesPendingStreamsInArrivalOrder(t *testing.T) {
	d := &deviceState{diskDevice: diskDevice{ID: "d"}, changed: make(chan struct{}), streams: map[string]*relayStream{}}
	h := &hub{devices: map[string]*deviceState{"d": d}}
	for _, seq := range []uint64{3, 1, 2} {
		id := fmt.Sprintf("s%d", seq)
		d.streams[id] = &relayStream{id: id, seq: seq, prefix: []byte{0x16}}
	}
	d.streams["probing"] = &relayStream{id: "probing", seq: 0}
	single, err := h.waitForStream(context.Background(), d, false)
	if err != nil || strings.Join(single, ",") != "s1" {
		t.Fatalf("single wait = %v, %v", single, err)
	}
	rest, err := h.waitForStream(context.Background(), d, true)
	if err != nil || strings.Join(rest, ",") != "s2,s3" {
		t.Fatalf("batch wait = %v, %v", rest, err)
	}
	if d.streams["probing"].issued {
		t.Fatal("stream without TLS prefix was issued")
	}
}

func TestWaitBatchOverHTTP(t *testing.T) {
	listen, relay := freeAddress(t), freeAddress(t)
	for relay == listen {
		relay = freeAddress(t)
	}
	cfg := config{listen: listen, host: "127.0.0.1", data: t.TempDir(), firstPort: portOf(relay), lastPort: portOf(relay)}
	h := startTestHub(t, cfg)
	d := h.register(t, "desktop", strings.Repeat("b", 64))
	if status, err := h.request(context.Background(), "POST", "/v1/wait", d.Secret, `{"batch":"yes"}`, nil); status != 400 || err != nil {
		t.Fatalf("invalid batch flag HTTP %d: %v", status, err)
	}
	type reply struct {
		Stream  *string
		Streams []string
	}
	result := make(chan reply, 1)
	go func() {
		var r reply
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		if status, err := h.request(ctx, "POST", "/v1/wait", d.Secret, `{"batch":true}`, &r); status != 200 || err != nil {
			t.Errorf("batch wait HTTP %d: %v", status, err)
		}
		result <- r
	}()
	deadline := time.Now().Add(2 * time.Second)
	for !h.devices(t)[0].Online {
		if time.Now().After(deadline) {
			t.Fatal("device did not come online")
		}
		time.Sleep(20 * time.Millisecond)
	}
	phone := dialPhone(t, d.Device.Port)
	if _, err := phone.Write([]byte{0x16, 1}); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-result:
		if r.Stream == nil || len(r.Streams) != 1 || r.Streams[0] != *r.Stream {
			t.Fatalf("unexpected batch reply: %+v", r)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("batch wait never returned")
	}
}

func TestEventLogThrottlesPerReason(t *testing.T) {
	now := time.Unix(0, 0)
	var lines []string
	l := newEventLog()
	l.now = func() time.Time { return now }
	l.printf = func(format string, args ...any) { lines = append(lines, fmt.Sprintf(format, args...)) }
	l.note("device_busy", "a")
	l.note("device_busy", "b")
	l.note("claim_timeout", "c")
	now = now.Add(eventLogInterval)
	l.note("device_busy", "d")
	want := []string{"relay device_busy: a", "relay claim_timeout: c", "relay device_busy: d (另有 1 次未记录)"}
	if strings.Join(lines, "|") != strings.Join(want, "|") {
		t.Fatalf("lines = %q", lines)
	}
	var missing *eventLog
	missing.note("ignored", "nil logger is safe")
}
