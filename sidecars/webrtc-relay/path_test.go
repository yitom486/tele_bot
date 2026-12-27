package main

import (
	"net/netip"
	"testing"

	"github.com/pion/webrtc/v4"
)

func TestSelectedScope(t *testing.T) {
	links := []netip.Prefix{
		netip.MustParsePrefix("192.168.12.2/23"),
		netip.MustParsePrefix("240e:1234::2/64"),
	}
	for _, c := range []struct{ local, remote, want string }{
		{"192.168.12.2", "192.168.13.101", "lan"},
		{"192.168.12.2", "192.168.14.101", "unknown"},
		{"192.168.12.2", "192.168.12.2", "unknown"},
		{"192.168.12.3", "192.168.12.101", "unknown"},
		{"192.168.12.2", "100.100.0.1", "unknown"},
		{"192.168.12.2", "198.18.0.2", "unknown"},
		{"192.168.12.2", "device.local", "unknown"},
		{"192.168.12.2", "1.1.1.1", "public"},
		{"240e:1234::2", "240e:1234::4", "lan"},
		{"240e:1234::2", "2606:4700:4700::1111", "public"},
	} {
		pair := &webrtc.ICECandidatePair{
			Local:  &webrtc.ICECandidate{Address: c.local, Typ: webrtc.ICECandidateTypeHost},
			Remote: &webrtc.ICECandidate{Address: c.remote, Typ: webrtc.ICECandidateTypePrflx},
		}
		if got := selectedScope(pair, links); got != c.want {
			t.Errorf("%s -> %s: got %s want %s", c.local, c.remote, got, c.want)
		}
		pair.Remote.Typ = webrtc.ICECandidateTypeRelay
		if got := selectedScope(pair, links); got != "relay" {
			t.Errorf("relay classified as %s", got)
		}
	}
	if selectedScope(nil, links) != "unknown" {
		t.Error("missing pair must not imply direct")
	}
}
