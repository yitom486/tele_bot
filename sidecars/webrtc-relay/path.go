package main

import (
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"

	"github.com/pion/webrtc/v4"
)

// Snapshot physical interfaces once per negotiation. Keep host bits so a
// candidate on a virtual adapter can't match an overlapping LAN prefix.
func physicalLinks() []netip.Prefix {
	var links []netip.Prefix
	if runtime.GOOS != "linux" {
		return nil
	}
	interfaces, _ := net.Interfaces()
	for _, nic := range interfaces {
		if nic.Flags&net.FlagUp == 0 || nic.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 || !isAllowedInterface(nic.Name) {
			continue
		}
		if _, err := os.Stat(filepath.Join("/sys/class/net", nic.Name, "device")); err != nil {
			continue
		}
		addrs, _ := nic.Addrs()
		for _, addr := range addrs {
			if prefix, err := netip.ParsePrefix(addr.String()); err == nil && prefix.Bits() > 0 {
				links = append(links, prefix)
			}
		}
	}
	return links
}

// The scope describes the selected ICE endpoints, never a guarantee about
// the physical route beyond them. Do not forward addresses, IDs or masks.
func selectedScope(pair *webrtc.ICECandidatePair, links []netip.Prefix) string {
	if pair == nil || pair.Local == nil || pair.Remote == nil {
		return "unknown"
	}
	if pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay {
		return "relay"
	}
	local, err := netip.ParseAddr(pair.Local.Address)
	if err != nil || pair.Local.Typ != webrtc.ICECandidateTypeHost || !isAllowedCandidateIP(local.AsSlice()) {
		return "unknown"
	}
	remote, err := netip.ParseAddr(pair.Remote.Address)
	if err != nil || local == remote || local.BitLen() != remote.BitLen() || !isAllowedCandidateIP(remote.AsSlice()) {
		return "unknown"
	}
	matched := false
	for _, link := range links {
		if link.Addr() != local {
			continue
		}
		matched = true
		if link.Contains(remote) {
			return "lan"
		}
	}
	if matched && !remote.IsPrivate() {
		return "public"
	}
	return "unknown"
}

func (m *managedPeer) pathScope() string {
	sctp := m.pc.SCTP()
	if sctp == nil || sctp.Transport() == nil || sctp.Transport().ICETransport() == nil {
		return "unknown"
	}
	pair, err := sctp.Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil {
		return "unknown"
	}
	m.mu.Lock()
	links := m.links
	m.mu.Unlock()
	return selectedScope(pair, links)
}
