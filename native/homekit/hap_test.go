package main

import (
	"net/http"
	"regexp"
	"testing"
	"time"

	"github.com/brutella/hap"
)

func TestMomentarySwitch(t *testing.T) {
	calls := 0
	on := newSwitch(func() error {
		calls++
		return nil
	}).Switch.On
	write := func(value bool) {
		t.Helper()
		if _, status := on.SetValueRequest(value, &http.Request{}); status != 0 {
			t.Fatalf("write %v returned %d", value, status)
		}
	}
	write(true)
	if calls != 1 || !on.Value() {
		t.Fatal("on did not trigger display-off")
	}
	deadline := time.Now().Add(3 * time.Second)
	for on.Value() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if on.Value() || calls != 1 {
		t.Fatal("switch should reset without a second command")
	}
	write(true)
	write(false)
	if on.Value() || calls != 2 {
		t.Fatal("an off write must never operate the monitor")
	}
}

func TestPendingEvent(t *testing.T) {
	run := &session{}
	current = run
	t.Cleanup(func() { current = nil })
	if run.push() != nil || run.push() != nil || TTNext() != 1 || TTNext() != 0 {
		t.Fatal("pending clicks should coalesce and be consumed once")
	}
	run.press = time.Now().Add(-4 * time.Second)
	if TTNext() != 0 {
		t.Fatal("expired press was replayed")
	}
	run.stopping = true
	if run.push() == nil || TTNext() != 0 {
		t.Fatal("a stopped accessory must not accept new presses")
	}
}

func TestPairingCode(t *testing.T) {
	s, err := newServer(t.TempDir(), func() error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	if hap.InvalidPins[s.Pin] || !regexp.MustCompile(`^[0-9]{3}-[0-9]{2}-[0-9]{3}$`).MatchString(pin(s)) {
		t.Fatal("invalid setup code")
	}
	if !regexp.MustCompile(`^X-HM://[0-9A-Z]{13}$`).MatchString(uri(s)) {
		t.Fatal("invalid QR payload")
	}
}
