// The only command that can cross this interface is a one-shot display-off event.
package main

import "C"
import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"
	"unsafe"

	"github.com/brutella/hap"
)

type pairPage struct {
	Code  string `json:"code"`
	Image string `json:"image"`
}

type session struct {
	hap      *hap.Server
	page     *pairPage
	cancel   context.CancelFunc
	since    time.Time
	stopping bool
	press    time.Time
}

var mu sync.Mutex
var current *session
var problem string

// Retain at most one click. Never replay a click after sleep, stop or restart.
func (r *session) push() error {
	mu.Lock()
	defer mu.Unlock()
	if current != r || r.stopping {
		return errors.New("service inactive")
	}
	r.press = time.Now()
	return nil
}

//export TTStart
func TTStart(root *C.char) C.int {
	if root == nil {
		return 0
	}
	dir := C.GoString(root)
	mu.Lock()
	defer mu.Unlock()
	if current != nil || dir == "" {
		return 0
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &session{cancel: cancel, since: time.Now()}
	current = r
	problem = ""
	go func() {
		err := serve(ctx, dir, r)
		mu.Lock()
		defer mu.Unlock()
		if err != nil && ctx.Err() == nil {
			problem = err.Error()
		}
		cancel()
		current = nil
	}()
	return 1
}

//export TTStop
func TTStop() {
	mu.Lock()
	defer mu.Unlock()
	if current != nil {
		current.stopping = true
		current.cancel()
	}
	problem = ""
}

//export TTNext
func TTNext() C.int {
	mu.Lock()
	defer mu.Unlock()
	if current == nil {
		return -1
	}
	if current.stopping || current.press.IsZero() {
		return 0
	}
	t := current.press
	current.press = time.Time{}
	if time.Since(t) > 3*time.Second {
		return 0
	}
	return 1
}

type snapshot struct {
	State string    `json:"state"`
	Error string    `json:"error,omitempty"`
	Pair  *pairPage `json:"pair,omitempty"`
}

func status() snapshot {
	mu.Lock()
	defer mu.Unlock()
	if problem != "" {
		return snapshot{State: "error", Error: problem}
	}
	if current == nil {
		return snapshot{State: "off"}
	}
	if current.stopping {
		return snapshot{State: "stopping"}
	}
	if current.hap == nil || time.Since(current.since) < 1100*time.Millisecond {
		return snapshot{State: "starting"}
	}
	if current.hap.IsPaired() {
		return snapshot{State: "paired"}
	}
	return snapshot{State: "ready", Pair: current.page}
}

//export TTRead
func TTRead(dst *C.char, capacity C.int) C.int {
	b, err := json.Marshal(status())
	if err != nil || dst == nil || int(capacity) < len(b) {
		return -1
	}
	copy(unsafe.Slice((*byte)(unsafe.Pointer(dst)), len(b)), b)
	return C.int(len(b))
}
