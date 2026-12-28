package main

import (
	"net"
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
	}, accessoryIdentity{Name: "Twinkle Off (Desk)", Serial: "TT-TEST01", Port: defaultPort}).Switch.On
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
	if run.push() != nil || run.push() != nil {
		t.Fatal("pending clicks should coalesce")
	}
	remaining := TTNext()
	if remaining <= 0 || remaining > 3000 || TTNext() != 0 {
		t.Fatal("pending clicks should be consumed once with the leftover budget")
	}
	run.press = time.Now().Add(-2500 * time.Millisecond)
	left := remainingPressMS(run.press)
	if left <= 0 || left > 500 {
		t.Fatalf("handover should keep only the unused budget, got %d", left)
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
	s, err := newServer(t.TempDir(), func() error { return nil }, accessoryIdentity{
		Name: "Twinkle Off (Lab)", Serial: "TT-LAB01", Port: defaultPort,
	})
	if err != nil {
		t.Fatal(err)
	}
	if hap.InvalidPins[s.Pin] || !regexp.MustCompile(`^[0-9]{3}-[0-9]{2}-[0-9]{3}$`).MatchString(pin(s)) {
		t.Fatal("invalid setup code")
	}
	if !regexp.MustCompile(`^X-HM://[0-9A-Z]{13}$`).MatchString(uri(s)) {
		t.Fatal("invalid QR payload")
	}
	if s.Addr != ":51839" {
		t.Fatalf("preferred HAP port missing: %s", s.Addr)
	}
}

func TestAccessoryIdentityAndPortFallback(t *testing.T) {
	id := identityFromArgs(" Twinkle Off (Office) ", "TT-OFFICE1", 51839)
	if id.Name != "Twinkle Off (Office)" || id.Serial != "TT-OFFICE1" || id.Port != 51839 {
		t.Fatalf("identity not applied: %+v", id)
	}
	fallback := identityFromArgs("", "", 0)
	if fallback.Name != defaultDeviceName || fallback.Serial != defaultSerial || fallback.Port != defaultPort {
		t.Fatalf("defaults missing: %+v", fallback)
	}

	held, err := net.Listen("tcp", ":51839")
	if err != nil {
		held, err = net.Listen("tcp", ":0")
		if err != nil {
			t.Fatal(err)
		}
	}
	defer held.Close()
	_, port, _ := net.SplitHostPort(held.Addr().String())
	picked, err := pickListenAddr(":" + port)
	if err != nil {
		t.Fatal(err)
	}
	if picked == ":"+port {
		t.Fatal("occupied HAP port should fall back to a free port")
	}
	ln, err := net.Listen("tcp", picked)
	if err != nil {
		t.Fatal(err)
	}
	ln.Close()
}

func TestPressBudgetIsMeasuredFromOriginalClick(t *testing.T) {
	pressed := time.Now().Add(-2750 * time.Millisecond)
	left := remainingPressMS(pressed)
	if left <= 0 || left > 300 {
		t.Fatalf("JS must inherit the leftover budget, got %d ms", left)
	}
	if remainingPressMS(time.Now().Add(-3*time.Second)) != 0 {
		t.Fatal("a press that already consumed the budget must expire")
	}
}
