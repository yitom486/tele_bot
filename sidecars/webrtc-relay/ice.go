package main

import (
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
	dockerBridge   *net.IPNet
	lan192         *net.IPNet
	lan10          *net.IPNet
	globalV6       *net.IPNet

	stunCacheMu sync.Mutex
	stunIPCache = map[string]string{}
	dohClient   = &http.Client{Timeout: 3 * time.Second}
)

func init() {
	_, tailscaleCGNAT, _ = net.ParseCIDR("100.64.0.0/10")
	_, tailscaleULA, _ = net.ParseCIDR("fd7a:115c:a1e0::/48")
	_, clashFakeV4, _ = net.ParseCIDR("198.18.0.0/15")
	_, clashFakeV6, _ = net.ParseCIDR("fdfe::/16")
	_, dockerBridge, _ = net.ParseCIDR("172.16.0.0/12")
	_, lan192, _ = net.ParseCIDR("192.168.0.0/16")
	_, lan10, _ = net.ParseCIDR("10.0.0.0/8")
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
	if dockerBridge.Contains(ip) {
		return false
	}
	if ip4 := ip.To4(); ip4 != nil {
		return lan192.Contains(ip4) || lan10.Contains(ip4) || !ip4.IsPrivate()
	}
	return globalV6.Contains(ip)
}

func isAllowedInterface(name string) bool {
	lower := strings.ToLower(name)
	for _, prefix := range []string{"lo", "tailscale", "meta", "docker", "br-", "veth", "tun", "wg"} {
		if strings.HasPrefix(lower, prefix) {
			return false
		}
	}
	return true
}

func resolveRealIPv4ViaDoH(host string) string {
	if ip := net.ParseIP(host); ip != nil {
		return host
	}
	stunCacheMu.Lock()
	if cached, ok := stunIPCache[host]; ok {
		stunCacheMu.Unlock()
		return cached
	}
	stunCacheMu.Unlock()

	if addrs, err := net.LookupIP(host); err == nil {
		for _, ip := range addrs {
			if ip4 := ip.To4(); ip4 != nil && !clashFakeV4.Contains(ip4) && !ip4.IsLoopback() {
				res := ip4.String()
				stunCacheMu.Lock()
				stunIPCache[host] = res
				stunCacheMu.Unlock()
				return res
			}
		}
	}

	reqURL := fmt.Sprintf("https://dns.alidns.com/resolve?name=%s&type=1", url.QueryEscape(host))
	resp, err := dohClient.Get(reqURL)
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
					if ip := net.ParseIP(ans.Data); ip != nil && ip.To4() != nil && !clashFakeV4.Contains(ip) {
						res := ip.To4().String()
						stunCacheMu.Lock()
						stunIPCache[host] = res
						stunCacheMu.Unlock()
						return res
					}
				}
			}
		}
	}
	return host
}

func normalizeStunURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "stun:") {
		return trimmed
	}
	hostPort := strings.TrimPrefix(trimmed, "stun:")
	host, port, err := net.SplitHostPort(hostPort)
	if err != nil {
		return trimmed
	}
	return "stun:" + net.JoinHostPort(resolveRealIPv4ViaDoH(host), port)
}

func resolveStunServers(raw []string) []webrtc.ICEServer {
	var urls []string
	for _, s := range raw {
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			continue
		}
		urls = append(urls, normalizeStunURL(trimmed))
	}
	if len(urls) == 0 {
		return nil
	}
	return []webrtc.ICEServer{{URLs: urls}}
}
