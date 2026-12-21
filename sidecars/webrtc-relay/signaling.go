package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/pion/webrtc/v4"
)

type offerRequest struct {
	PCID        string `json:"pcId,omitempty"`
	PrincipalID string `json:"principalId"`
	SDP         string `json:"sdp"`
	Type        string `json:"type"`
	Instance    string `json:"instance,omitempty"`
}

type offerResponse struct {
	PCID string `json:"pcId"`
	SDP  string `json:"sdp"`
	Type string `json:"type"`
}

type candidateRequest struct {
	PrincipalID string                  `json:"principalId"`
	PCID        string                  `json:"pcId"`
	Candidate   webrtc.ICECandidateInit `json:"candidate"`
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

func secretValid(expected string, req *http.Request) bool {
	got := req.Header.Get("X-Relay-Secret")
	if len(expected) == 0 || len(got) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(expected)) == 1
}

func buildRelayHandler(cfg relayConfig, registry *peerRegistry, disableFilters bool) http.Handler {
	var se webrtc.SettingEngine
	se.SetNetworkTypes([]webrtc.NetworkType{
		webrtc.NetworkTypeUDP4,
		webrtc.NetworkTypeUDP6,
	})
	if !disableFilters {
		se.SetIncludeLoopbackCandidate(false)
		se.SetIPFilter(isAllowedCandidateIP)
		se.SetInterfaceFilter(isAllowedInterface)
	}

	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	iceServers := resolveStunServers(cfg.StunServers)

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	mux.HandleFunc("/offer", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		if !secretValid(cfg.InternalSecret, r) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		var req offerRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "Invalid JSON: "+err.Error(), http.StatusBadRequest)
			return
		}
		if strings.TrimSpace(req.PrincipalID) == "" || strings.TrimSpace(req.SDP) == "" {
			http.Error(w, "principalId and sdp required", http.StatusBadRequest)
			return
		}

		var peer *managedPeer
		pcID := req.PCID
		if pcID != "" {
			peer = registry.get(pcID)
			if peer == nil || peer.principalID != req.PrincipalID {
				http.Error(w, "PeerConnection unavailable", http.StatusNotFound)
				return
			}
			if !peer.negotiation.TryLock() {
				http.Error(w, "Negotiation in progress", http.StatusConflict)
				return
			}
			peer.touch()
		} else {
			pc, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: iceServers})
			if err != nil {
				http.Error(w, "NewPeerConnection failed: "+err.Error(), http.StatusInternalServerError)
				return
			}

			pcID = randomHex(6)
			instanceID := req.Instance
			if instanceID == "" {
				instanceID = cfg.InstanceID
			}
			peer = &managedPeer{
				id:          pcID,
				principalID: req.PrincipalID,
				pc:          pc,
				lastActive:  time.Now(),
			}
			peer.negotiation.Lock()
			registry.add(peer)

			pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
				if state == webrtc.ICEConnectionStateFailed || state == webrtc.ICEConnectionStateClosed {
					if removed := registry.remove(pcID); removed != nil {
						go removed.close()
					}
				}
			})

			pc.OnDataChannel(func(dc *webrtc.DataChannel) {
				if dc.Label() != "tele-bot" {
					return
				}
				session := newDCSession(peer, dc, cfg, instanceID)
				peer.mu.Lock()
				prevCleanup := peer.cleanupFn
				peer.cleanupFn = func() {
					if prevCleanup != nil {
						prevCleanup()
					}
					session.closeAllUpstreamWS()
				}
				peer.mu.Unlock()

				dc.OnClose(func() {
					session.closeAllUpstreamWS()
				})
				dc.OnMessage(session.handleMessage)
				if dc.Protocol() == uploadProtocol {
					dc.OnOpen(func() { _ = session.sendJSON(map[string]string{"t": "upload_ready"}) })
				}
			})

		}
		defer peer.negotiation.Unlock()
		pc := peer.pc
		if err := pc.SetRemoteDescription(webrtc.SessionDescription{
			Type: webrtc.SDPTypeOffer,
			SDP:  req.SDP,
		}); err != nil {
			if removed := registry.remove(pcID); removed != nil {
				removed.close()
			} else {
				_ = pc.Close()
			}
			http.Error(w, "SetRemoteDescription failed: "+err.Error(), http.StatusBadRequest)
			return
		}

		answer, err := pc.CreateAnswer(nil)
		if err != nil {
			if removed := registry.remove(pcID); removed != nil {
				removed.close()
			} else {
				_ = pc.Close()
			}
			http.Error(w, "CreateAnswer failed: "+err.Error(), http.StatusInternalServerError)
			return
		}

		gatherDone := webrtc.GatheringCompletePromise(pc)
		if err := pc.SetLocalDescription(answer); err != nil {
			if removed := registry.remove(pcID); removed != nil {
				removed.close()
			} else {
				_ = pc.Close()
			}
			http.Error(w, "SetLocalDescription failed: "+err.Error(), http.StatusInternalServerError)
			return
		}

		select {
		case <-gatherDone:
		case <-time.After(gatherTimeout):
		}

		localDesc := pc.LocalDescription()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(offerResponse{
			PCID: pcID,
			SDP:  localDesc.SDP,
			Type: localDesc.Type.String(),
		})
	})

	mux.HandleFunc("/candidate", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		if !secretValid(cfg.InternalSecret, r) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		var req candidateRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "Invalid JSON: "+err.Error(), http.StatusBadRequest)
			return
		}
		peer := registry.get(strings.TrimSpace(req.PCID))
		if peer == nil {
			http.Error(w, "PeerConnection not found", http.StatusNotFound)
			return
		}
		if peer.principalID != req.PrincipalID {
			http.Error(w, "Forbidden: principal mismatch", http.StatusForbidden)
			return
		}
		if err := peer.pc.AddICECandidate(req.Candidate); err != nil {
			http.Error(w, "AddICECandidate failed: "+err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	return mux
}
