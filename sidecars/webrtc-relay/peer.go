package main

import (
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

type managedPeer struct {
	negotiation sync.Mutex
	gatherID    string // guarded by negotiation, replaced on each ICE restart
	id          string
	principalID string
	pc          *webrtc.PeerConnection
	mu          sync.Mutex
	lastActive  time.Time
	cleanupFn   func()
}

func (m *managedPeer) touch() {
	m.mu.Lock()
	m.lastActive = time.Now()
	m.mu.Unlock()
}

func (m *managedPeer) close() {
	m.mu.Lock()
	fn := m.cleanupFn
	m.cleanupFn = nil
	m.mu.Unlock()
	if fn != nil {
		fn()
	}
	_ = m.pc.Close()
}
