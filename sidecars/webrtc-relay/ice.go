package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

var (
	tailscaleCGNAT *net.IPNet
	tailscaleULA   *net.IPNet
	clashFakeV4    *net.IPNet
	clashFakeV6    *net.IPNet
	globalV6       *net.IPNet

	dohClient = &http.Client{Timeout: 3 * time.Second}
)

func init() {
	_, tailscaleCGNAT, _ = net.ParseCIDR("100.64.0.0/10")
	_, tailscaleULA, _ = net.ParseCIDR("fd7a:115c:a1e0::/48")
	_, clashFakeV4, _ = net.ParseCIDR("198.18.0.0/15")
	_, clashFakeV6, _ = net.ParseCIDR("fdfe::/16")
	_, globalV6, _ = net.ParseCIDR("2000::/3")
}

func isAllowedCandidateIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() || ip.IsMulticast() {
		return false
	}
	if tailscaleCGNAT.Contains(ip) || tailscaleULA.Contains(ip) {
		return false
	}
	if clashFakeV4.Contains(ip) || clashFakeV6.Contains(ip) {
		return false
	}
	// RFC 1918 addresses (including 172.16/12) can be physical LANs.
	// Exclude container interfaces by name, not by their possible subnet.
	if ip.To4() != nil {
		return ip.IsGlobalUnicast()
	}
	return globalV6.Contains(ip)
}

func isAllowedInterface(name string) bool {
	lower := strings.ToLower(name)
	for _, prefix := range []string{"lo", "tailscale", "meta", "docker", "vethernet (docker", "br-", "veth", "tun", "wg"} {
		if strings.HasPrefix(lower, prefix) {
			return false
		}
	}
	return true
}

func resolveRealIPv4ViaDoH(ctx context.Context, host string) string {
	if ip := net.ParseIP(host); ip != nil {
		return host
	}
	lookup, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	if addrs, err := net.DefaultResolver.LookupIP(lookup, "ip4", host); err == nil {
		for _, ip := range addrs {
			if ip.IsGlobalUnicast() && !clashFakeV4.Contains(ip) {
				return ip.String()
			}
		}
	}

	reqURL := fmt.Sprintf("https://dns.alidns.com/resolve?name=%s&type=1", url.QueryEscape(host))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return host
	}
	resp, err := dohClient.Do(req)
	if err == nil {
		defer resp.Body.Close()
		var parsed struct {
			Answer []struct {
				Type int    `json:"type"`
				Data string `json:"data"`
			} `json:"Answer"`
		}
		if json.NewDecoder(resp.Body).Decode(&parsed) == nil {
			for _, ans := range parsed.Answer {
				if ans.Type == 1 {
					if ip := net.ParseIP(ans.Data); ip.To4() != nil && ip.IsGlobalUnicast() && !clashFakeV4.Contains(ip) {
						return ip.To4().String()
					}
				}
			}
		}
	}
	return host
}

func normalizeStunURL(ctx context.Context, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "stun:") {
		return trimmed
	}
	hostPort := strings.TrimPrefix(trimmed, "stun:")
	host, port, err := net.SplitHostPort(hostPort)
	if err != nil {
		return trimmed
	}
	return "stun:" + net.JoinHostPort(resolveRealIPv4ViaDoH(ctx, host), port)
}

// A new peer gets a snapshot. Neither health checks nor new offers wait for
// DNS. Use the configured URL until resolved, and refresh on demand after TTL.
type stunPool struct {
	mu      sync.Mutex
	entries []stunEntry
	resolve func(context.Context, string) string
}

type stunEntry struct {
	raw, current string
	refreshing   bool
	expires      time.Time
}

func newStunPool(raw []string, resolve func(context.Context, string) string) *stunPool {
	pool := &stunPool{resolve: resolve}
	for _, s := range raw {
		if s = strings.TrimSpace(s); s != "" {
			pool.entries = append(pool.entries, stunEntry{raw: s, current: s})
		}
	}
	pool.snapshot()
	return pool
}

func (p *stunPool) snapshot() []webrtc.ICEServer {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.entries) == 0 {
		return nil
	}
	urls := make([]string, len(p.entries))
	for i := range p.entries {
		entry := &p.entries[i]
		urls[i] = entry.current
		if !entry.refreshing && time.Now().After(entry.expires) {
			entry.refreshing = true
			go p.refresh(entry)
		}
	}
	return []webrtc.ICEServer{{URLs: urls}}
}

func (p *stunPool) refresh(entry *stunEntry) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	result := p.resolve(ctx, entry.raw)
	p.mu.Lock()
	defer p.mu.Unlock()
	entry.refreshing = false
	if result == entry.raw {
		// Retry a failed lookup soon, retaining the last working address.
		entry.expires = time.Now().Add(30 * time.Second)
		return
	}
	entry.current = result
	entry.expires = time.Now().Add(5 * time.Minute)
}
