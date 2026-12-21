package main

import (
	"log"
	"net/http"
)

func main() {
	cfg := loadRelayConfigFromEnv()
	registry := newPeerRegistry(maxConcurrentPCs)
	stopSweep := make(chan struct{})
	defer close(stopSweep)
	go registry.sweepLoop(stopSweep, idleSweepTimeout)

	handler := buildRelayHandler(cfg, registry, false)
	log.Printf("[webrtc-relay] listening on http://%s -> upstream=%s instance=%q", cfg.ListenAddr, cfg.UpstreamURL, cfg.InstanceID)
	if err := http.ListenAndServe(cfg.ListenAddr, handler); err != nil {
		log.Fatalf("[webrtc-relay] fatal: %v", err)
	}
}
