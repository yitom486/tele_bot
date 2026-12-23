package main

import (
	"context"
	"net"
	"reflect"
	"testing"
	"time"
)

func TestCandidatePolicy(t *testing.T) {
	for _, ip := range []string{"172.16.1.8", "172.20.10.2", "172.31.8.9", "10.0.0.2", "192.168.1.9", "2001:db8::1"} {
		if !isAllowedCandidateIP(net.ParseIP(ip)) {
			t.Errorf("rejected LAN/global IP %s", ip)
		}
	}
	for _, ip := range []string{"127.0.0.1", "100.64.0.3", "198.18.0.1", "169.254.0.1", "::1", "fe80::1", "fdfe::1"} {
		if isAllowedCandidateIP(net.ParseIP(ip)) {
			t.Errorf("allowed excluded IP %s", ip)
		}
	}
	for _, name := range []string{"docker0", "veth03", "br-abcdef", "vEthernet (DockerNAT)", "tun0", "wg0"} {
		if isAllowedInterface(name) {
			t.Errorf("allowed virtual interface %s", name)
		}
	}
	if !isAllowedInterface("Wi-Fi") {
		t.Error("rejected Wi-Fi")
	}
}

func TestSTUNRefreshIsParallelNonBlockingAndCached(t *testing.T) {
	raw := []string{"stun:a:1", "stun:b:2", "stun:c:3"}
	started := make(chan string, 10)
	unblock := make(chan struct{})
	resolve := func(ctx context.Context, s string) string {
		started <- s
		select {
		case <-ctx.Done():
			return s
		case <-unblock:
			return s + "-resolved"
		}
	}
	pool := newStunPool(raw, resolve)
	for range raw {
		select {
		case <-started:
		case <-time.After(time.Second):
			t.Fatal("lookups did not start concurrently")
		}
	}
	// Each new peer can take a snapshot while all three DNS calls are blocked.
	if urls := pool.snapshot()[0].URLs; !reflect.DeepEqual(urls, raw) {
		t.Fatal(urls)
	}
	close(unblock)
	deadline := time.Now().Add(time.Second)
	for !reflect.DeepEqual(pool.snapshot()[0].URLs, []string{"stun:a:1-resolved", "stun:b:2-resolved", "stun:c:3-resolved"}) {
		if time.Now().After(deadline) {
			t.Fatal("resolved addresses not published")
		}
		time.Sleep(time.Millisecond)
	}
	if len(started) != 0 {
		t.Fatal("duplicate DNS refresh")
	}
	pool.mu.Lock()
	pool.entries[1].expires = time.Time{}
	pool.mu.Unlock()
	pool.snapshot()
	select {
	case s := <-started:
		if s != raw[1] {
			t.Fatal(s)
		}
	case <-time.After(time.Second):
		t.Fatal("expired DNS was not refreshed")
	}
}
