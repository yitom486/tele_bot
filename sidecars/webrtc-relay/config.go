package main

import (
	"log"
	"os"
	"strings"
	"time"
)

const (
	maxConcurrentPCs    = 32
	idleSweepTimeout    = 30 * time.Minute
	gatherTimeout       = 4 * time.Second
	maxReqBodyBytes     = 8 * 1024 * 1024
	maxRespBodyBytes    = 16 * 1024 * 1024
	maxWsReassemblySize = 4 * 1024 * 1024
	chunkRawSize        = 24 * 1024
	uploadProtocol      = "tele-bot-upload-v1"
)

type relayConfig struct {
	ListenAddr     string
	UpstreamURL    string
	PublicOrigin   string
	InternalSecret string
	InstanceID     string
	StunServers    []string
}

func loadRelayConfigFromEnv() relayConfig {
	listenAddr := strings.TrimSpace(os.Getenv("RTC_LISTEN_ADDR"))
	if listenAddr == "" {
		listenAddr = "127.0.0.1:18990"
	}
	upstreamURL := strings.TrimSpace(os.Getenv("RTC_UPSTREAM_URL"))
	if upstreamURL == "" {
		upstreamURL = "http://127.0.0.1:8788"
	}
	secret := strings.TrimSpace(os.Getenv("RTC_INTERNAL_SECRET"))
	if secret == "" {
		secret = randomHex(16)
		log.Printf("[webrtc-relay] generated ephemeral RTC_INTERNAL_SECRET")
	}
	stunRaw := strings.TrimSpace(os.Getenv("RTC_STUN_SERVERS"))
	var stuns []string
	if stunRaw == "" {
		stuns = []string{
			"stun:stun.miwifi.com:3478",
			"stun:stun.chat.bilibili.com:3478",
			"stun:stun.hitv.com:3478",
		}
	} else {
		stuns = strings.Split(stunRaw, ",")
	}
	return relayConfig{
		ListenAddr:     listenAddr,
		UpstreamURL:    upstreamURL,
		PublicOrigin:   strings.TrimSpace(os.Getenv("RTC_PUBLIC_ORIGIN")),
		InternalSecret: secret,
		InstanceID:     strings.TrimSpace(os.Getenv("RTC_INSTANCE_ID")),
		StunServers:    stuns,
	}
}
