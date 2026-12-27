package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"math/big"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/brutella/hap"
	"github.com/brutella/hap/accessory"
	qr "github.com/skip2/go-qrcode"
)

const deviceName = "Twinkle Off"

func newSwitch(send func() error) *accessory.Switch {
	a := accessory.NewSwitch(accessory.Info{Name: deviceName, Manufacturer: "Twinkle Tray", Model: "Monitor Button", SerialNumber: "TT-HK-01", Firmware: "1.0.0"})
	on := a.Switch.On
	on.OnSetRemoteValue(func(v bool) error {
		if !v {
			return nil
		}
		return send()
	})
	on.OnValueRemoteUpdate(func(v bool) {
		if v {
			time.AfterFunc(time.Second, func() { on.SetValue(false) })
		}
	})
	return a
}

func newServer(dir string, send func() error) (*hap.Server, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	s, err := hap.NewServer(hap.NewFsStore(dir), newSwitch(send).A)
	if err != nil {
		return nil, err
	}
	s.Addr = ":51839"
	// A fresh code is displayed on each unpaired launch. Existing pairings use the persistent HAP store.
	for {
		n, err := rand.Int(rand.Reader, big.NewInt(100000000))
		if err != nil {
			return nil, err
		}
		s.Pin = fmt.Sprintf("%08d", n.Int64())
		if !hap.InvalidPins[s.Pin] {
			break
		}
	}
	s.SetupId = strings.ToUpper(rand.Text()[:4])
	return s, nil
}

func uri(s *hap.Server) string {
	n, _ := strconv.ParseUint(s.Pin, 10, 32)
	bits := uint64(accessory.TypeSwitch)<<31 | 2<<27 | n
	return fmt.Sprintf("X-HM://%09s%s", strings.ToUpper(strconv.FormatUint(bits, 36)), s.SetupId)
}

func pin(s *hap.Server) string { return s.Pin[:3] + "-" + s.Pin[3:5] + "-" + s.Pin[5:] }

func serve(ctx context.Context, dir string, run *session) (err error) {
	defer func() {
		if v := recover(); v != nil {
			err = fmt.Errorf("HomeKit: %v", v)
		}
	}()
	s, err := newServer(dir, run.push)
	if err != nil {
		return err
	}
	png, err := qr.Encode(uri(s), qr.Medium, 396)
	if err != nil {
		return err
	}
	data := &pairPage{Code: pin(s), Image: base64.StdEncoding.EncodeToString(png)}
	mu.Lock()
	run.hap = s
	run.page = data
	mu.Unlock()
	return s.ListenAndServe(ctx)
}
