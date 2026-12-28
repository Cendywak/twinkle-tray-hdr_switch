package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"math/big"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/brutella/hap"
	"github.com/brutella/hap/accessory"
	qr "github.com/skip2/go-qrcode"
)

const defaultDeviceName = "Twinkle Off"
const defaultSerial = "TT-HK-01"
const defaultPort = 51839

type accessoryIdentity struct {
	Name   string
	Serial string
	Port   int
}

func identityFromArgs(name, serial string, port int) accessoryIdentity {
	id := accessoryIdentity{Name: defaultDeviceName, Serial: defaultSerial, Port: defaultPort}
	if value := strings.TrimSpace(name); value != "" {
		id.Name = value
	}
	if value := strings.TrimSpace(serial); value != "" {
		id.Serial = value
	}
	if port > 0 && port < 65536 {
		id.Port = port
	}
	return id
}

func newSwitch(send func() error, id accessoryIdentity) *accessory.Switch {
	a := accessory.NewSwitch(accessory.Info{
		Name:         id.Name,
		Manufacturer: "Twinkle Tray",
		Model:        "Monitor Button",
		SerialNumber: id.Serial,
		Firmware:     "1.0.0",
	})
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

func newServer(dir string, send func() error, id accessoryIdentity) (*hap.Server, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	s, err := hap.NewServer(hap.NewFsStore(dir), newSwitch(send, id).A)
	if err != nil {
		return nil, err
	}
	s.Addr = listenAddr(id.Port)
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

func listenAddr(port int) string {
	if port <= 0 || port >= 65536 {
		port = defaultPort
	}
	return fmt.Sprintf(":%d", port)
}

func pickListenAddr(preferred string) (string, error) {
	if preferred == "" {
		preferred = listenAddr(defaultPort)
	}
	ln, err := net.Listen("tcp", preferred)
	if err != nil {
		ln, err = net.Listen("tcp", ":0")
		if err != nil {
			return "", err
		}
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	_, port, splitErr := net.SplitHostPort(addr)
	if splitErr != nil {
		return "", splitErr
	}
	return ":" + port, nil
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
	s, err := newServer(dir, run.push, run.identity)
	if err != nil {
		return err
	}
	addr, err := pickListenAddr(s.Addr)
	if err != nil {
		return err
	}
	s.Addr = addr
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
