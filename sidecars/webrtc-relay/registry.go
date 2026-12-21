package main

import (
	"log"
	"sync"
	"time"
)

type peerRegistry struct {
	mu    sync.Mutex
	items []*managedPeer
	max   int
}

func newPeerRegistry(max int) *peerRegistry {
	return &peerRegistry{max: max}
}

func (r *peerRegistry) add(peer *managedPeer) {
	r.mu.Lock()
	var evicted []*managedPeer
	r.items = append(r.items, peer)
	for len(r.items) > r.max {
		oldest := r.items[0]
		r.items = r.items[1:]
		evicted = append(evicted, oldest)
	}
	r.mu.Unlock()
	for _, old := range evicted {
		old.close()
	}
}

func (r *peerRegistry) get(id string) *managedPeer {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, item := range r.items {
		if item.id == id {
			return item
		}
	}
	return nil
}

func (r *peerRegistry) remove(id string) *managedPeer {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, item := range r.items {
		if item.id == id {
			r.items = append(r.items[:i], r.items[i+1:]...)
			return item
		}
	}
	return nil
}

func (r *peerRegistry) sweepOnce(ttl time.Duration) int {
	cutoff := time.Now().Add(-ttl)
	var expired []*managedPeer
	r.mu.Lock()
	kept := r.items[:0]
	for _, item := range r.items {
		item.mu.Lock()
		activeAt := item.lastActive
		item.mu.Unlock()
		if activeAt.Before(cutoff) {
			expired = append(expired, item)
		} else {
			kept = append(kept, item)
		}
	}
	r.items = kept
	r.mu.Unlock()
	for _, item := range expired {
		item.close()
	}
	return len(expired)
}

func (r *peerRegistry) sweepLoop(stop <-chan struct{}, ttl time.Duration) {
	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			if n := r.sweepOnce(ttl); n > 0 {
				log.Printf("[webrtc-relay] swept %d idle peer(s)", n)
			}
		}
	}
}

func (r *peerRegistry) closeAll() {
	r.mu.Lock()
	items := make([]*managedPeer, len(r.items))
	copy(items, r.items)
	r.items = nil
	r.mu.Unlock()
	for _, item := range items {
		item.close()
	}
}
