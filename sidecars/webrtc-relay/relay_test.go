package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
)

func TestWebRtcRelayEndToEnd(t *testing.T) {
	t.Run("legacy", func(t *testing.T) { testRelay(t, false) })
	t.Run("trickle", func(t *testing.T) { testRelay(t, true) })
}

func testRelay(t *testing.T, trickle bool) {
	largeBody := strings.Repeat("ChunkLine0123456789-", 6000) // ~120 KB (> 24 KB chunk size)
	var seenHeaders sync.Map
	wsClosedSignal := make(chan struct{}, 1)

	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool { return true },
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/ping-up":
			seenHeaders.Store("origin", r.Header.Get("Origin"))
			seenHeaders.Store("transport", r.Header.Get("X-Tele-Bot-Transport"))
			seenHeaders.Store("auth", r.Header.Get("X-Telegram-Init-Data"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"via":"upstream"}`))
		case "/api/sessions/test/uploads/digest/1048576/part":
			raw, err := io.ReadAll(r.Body)
			if err != nil || r.URL.Query().Get("offset") != "0" || r.Method != http.MethodPost ||
				!bytes.Equal(raw, bytes.Repeat([]byte{0, 255, 1, 127}, 256*1024)) {
				http.Error(w, "upload chunk mismatch", http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte("received"))
		case "/api/large":
			raw, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(string(raw) + "|" + largeBody))
		case "/webhook/notify":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"should":"not reach"}`))
		case "/ws":
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer func() {
				_ = conn.Close()
				select {
				case wsClosedSignal <- struct{}{}:
				default:
				}
			}()
			for {
				mt, msg, err := conn.ReadMessage()
				if err != nil {
					return
				}
				if err := conn.WriteMessage(mt, []byte("echo:"+string(msg))); err != nil {
					return
				}
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	cfg := relayConfig{
		UpstreamURL:    upstream.URL,
		PublicOrigin:   "https://agent.example.com",
		InternalSecret: "test-secret-0123456789",
		InstanceID:     "inst-abc",
		StunServers:    nil,
	}
	registry := newPeerRegistry(8)
	defer registry.closeAll()

	relaySrv := httptest.NewServer(buildRelayHandler(cfg, registry, true))
	defer relaySrv.Close()

	// Create real pion WebRTC client PeerConnection
	clientPC, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("NewPeerConnection: %v", err)
	}
	defer clientPC.Close()

	dc, err := clientPC.CreateDataChannel("tele-bot", &webrtc.DataChannelInit{Ordered: ptrBool(true)})
	if err != nil {
		t.Fatalf("CreateDataChannel: %v", err)
	}

	protocol := "tele-bot-upload-v1"
	bulk, err := clientPC.CreateDataChannel("tele-bot", &webrtc.DataChannelInit{Protocol: &protocol})
	if err != nil {
		t.Fatal(err)
	}
	dcOpen := make(chan struct{})
	var incomingMu sync.Mutex
	var envelopes []dcEnvelope
	notify := make(chan struct{}, 64)

	dc.OnOpen(func() { close(dcOpen) })
	receive := func(msg webrtc.DataChannelMessage) {
		var env dcEnvelope
		if json.Unmarshal(msg.Data, &env) == nil {
			incomingMu.Lock()
			envelopes = append(envelopes, env)
			incomingMu.Unlock()
			select {
			case notify <- struct{}{}:
			default:
			}
		}
	}
	dc.OnMessage(receive)
	bulk.OnMessage(receive)

	offer, err := clientPC.CreateOffer(nil)
	if err != nil {
		t.Fatalf("CreateOffer: %v", err)
	}
	gatherDone := webrtc.GatheringCompletePromise(clientPC)
	if err := clientPC.SetLocalDescription(offer); err != nil {
		t.Fatalf("SetLocalDescription: %v", err)
	}
	<-gatherDone

	offerBody, _ := json.Marshal(offerRequest{
		Trickle:     trickle,
		PrincipalID: "telegram:1001",
		SDP:         clientPC.LocalDescription().SDP,
		Type:        clientPC.LocalDescription().Type.String(),
	})
	reqOffer, _ := http.NewRequest(http.MethodPost, relaySrv.URL+"/offer", bytes.NewReader(offerBody))
	reqOffer.Header.Set("Content-Type", "application/json")
	reqOffer.Header.Set("X-Relay-Secret", cfg.InternalSecret)

	respOffer, err := http.DefaultClient.Do(reqOffer)
	if err != nil {
		t.Fatalf("POST /offer: %v", err)
	}
	defer respOffer.Body.Close()
	if respOffer.StatusCode != 200 {
		t.Fatalf("expected 200 on /offer, got %d", respOffer.StatusCode)
	}
	var ans offerResponse
	if err := json.NewDecoder(respOffer.Body).Decode(&ans); err != nil {
		t.Fatalf("decode offerResponse: %v", err)
	}
	if ans.PCID == "" {
		t.Fatalf("expected non-empty pcId")
	}

	// Restart offers must not let another principal replace an existing peer.
	foreign, _ := json.Marshal(offerRequest{PrincipalID: "telegram:9999", PCID: ans.PCID, SDP: clientPC.LocalDescription().SDP, Type: "offer"})
	reqForeign, _ := http.NewRequest(http.MethodPost, relaySrv.URL+"/offer", bytes.NewReader(foreign))
	reqForeign.Header.Set("X-Relay-Secret", cfg.InternalSecret)
	respForeign, err := http.DefaultClient.Do(reqForeign)
	if err != nil {
		t.Fatal(err)
	}
	respForeign.Body.Close()
	if respForeign.StatusCode != http.StatusNotFound {
		t.Fatalf("foreign ICE restart status %d", respForeign.StatusCode)
	}

	// Verify cross-principal /candidate rejection (403)
	candBody, _ := json.Marshal(candidateRequest{
		PrincipalID: "telegram:9999",
		PCID:        ans.PCID,
		Candidate:   webrtc.ICECandidateInit{Candidate: "candidate:1 1 udp 1 127.0.0.1 9 typ host"},
	})
	reqCand, _ := http.NewRequest(http.MethodPost, relaySrv.URL+"/candidate", bytes.NewReader(candBody))
	reqCand.Header.Set("Content-Type", "application/json")
	reqCand.Header.Set("X-Relay-Secret", cfg.InternalSecret)
	respCand, err := http.DefaultClient.Do(reqCand)
	if err != nil {
		t.Fatalf("POST /candidate: %v", err)
	}
	_ = respCand.Body.Close()
	if respCand.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for mismatched principal candidate, got %d", respCand.StatusCode)
	}

	if err := clientPC.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: ans.SDP}); err != nil {
		t.Fatalf("SetRemoteDescription: %v", err)
	}

	snapshot := func(principal, id string, want int) candidateSnapshot {
		t.Helper()
		payload, _ := json.Marshal(gatherRequest{PrincipalID: principal, PCID: ans.PCID, GatherID: id})
		req, _ := http.NewRequest(http.MethodPost, relaySrv.URL+"/candidates", bytes.NewReader(payload))
		req.Header.Set("X-Relay-Secret", cfg.InternalSecret)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatalf("snapshot status %d want %d", resp.StatusCode, want)
		}
		var batch candidateSnapshot
		if want == 200 {
			if err := json.NewDecoder(resp.Body).Decode(&batch); err != nil {
				t.Fatal(err)
			}
		}
		return batch
	}
	drain := func(answer offerResponse) {
		t.Helper()
		if !trickle {
			if answer.GatherID != "" {
				t.Fatal("legacy client unexpectedly requires trickle")
			}
			return
		}
		if answer.GatherID == "" {
			t.Fatal("missing generation")
		}
		snapshot("telegram:9999", answer.GatherID, 404)
		deadline := time.Now().Add(3 * time.Second)
		seen := answer.SDP
		for {
			batch := snapshot("telegram:1001", answer.GatherID, 200)
			for _, candidate := range batch.Candidates {
				if strings.Contains(seen, candidate) {
					continue
				}
				idx := uint16(0)
				if err := clientPC.AddICECandidate(webrtc.ICECandidateInit{Candidate: candidate, SDPMLineIndex: &idx}); err != nil {
					t.Fatal(err)
				}
				seen += candidate
			}
			if batch.Complete {
				if len(batch.Candidates) == 0 {
					t.Fatal("missing final candidates")
				}
				return
			}
			if time.Now().After(deadline) {
				t.Fatal("gathering did not complete")
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	drain(ans)
	select {
	case <-dcOpen:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for DataChannel open")
	}

	// Renegotiate ICE and continue the rest of this test over the original channel.
	restart, err := clientPC.CreateOffer(&webrtc.OfferOptions{ICERestart: true})
	if err != nil {
		t.Fatal(err)
	}
	gatherRestart := webrtc.GatheringCompletePromise(clientPC)
	if err := clientPC.SetLocalDescription(restart); err != nil {
		t.Fatal(err)
	}
	<-gatherRestart
	bodyRestart, _ := json.Marshal(offerRequest{Trickle: trickle, PrincipalID: "telegram:1001", PCID: ans.PCID, SDP: clientPC.LocalDescription().SDP, Type: "offer"})
	reqRestart, _ := http.NewRequest(http.MethodPost, relaySrv.URL+"/offer", bytes.NewReader(bodyRestart))
	reqRestart.Header.Set("X-Relay-Secret", cfg.InternalSecret)
	respRestart, err := http.DefaultClient.Do(reqRestart)
	if err != nil {
		t.Fatal(err)
	}
	defer respRestart.Body.Close()
	var updated offerResponse
	if err := json.NewDecoder(respRestart.Body).Decode(&updated); err != nil || updated.PCID != ans.PCID {
		t.Fatalf("ICE restart status %d, err %v", respRestart.StatusCode, err)
	}
	if err := clientPC.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: updated.SDP}); err != nil {
		t.Fatal(err)
	}

	if trickle {
		snapshot("telegram:1001", ans.GatherID, 409)
	}
	drain(updated)
	sendEnv := func(v any) {
		raw, _ := json.Marshal(v)
		if err := dc.SendText(string(raw)); err != nil {
			t.Fatalf("dc.SendText: %v", err)
		}
	}
	waitMatching := func(pred func(dcEnvelope) bool) dcEnvelope {
		deadline := time.After(5 * time.Second)
		for {
			incomingMu.Lock()
			for _, e := range envelopes {
				if pred(e) {
					incomingMu.Unlock()
					return e
				}
			}
			incomingMu.Unlock()
			select {
			case <-notify:
			case <-deadline:
				t.Fatalf("timeout waiting for matching envelope")
			}
		}
	}

	// 1. Ping/pong + instance check
	sendEnv(map[string]any{"t": "ping", "id": "p1", "ts": 1234})
	pong := waitMatching(func(e dcEnvelope) bool { return e.T == "pong" && e.ID == "p1" })
	switch pong.Scope {
	case "lan", "public", "relay", "unknown":
	default:
		t.Fatal("expected a bounded ICE scope on the pong")
	}
	if pong.Ts != 1234 || pong.Instance != "inst-abc" {
		t.Fatalf("expected ts=1234 & instance=inst-abc, got ts=%d instance=%q", pong.Ts, pong.Instance)
	}

	// 2. HTTP GET /api/ping-up forwarding headers
	sendEnv(map[string]any{
		"t":      "http_req",
		"id":     "h1",
		"method": "GET",
		"path":   "/api/ping-up",
		"headers": map[string]string{
			"x-telegram-init-data": "init=abc",
		},
	})
	head1 := waitMatching(func(e dcEnvelope) bool { return e.T == "http_res_head" && e.ID == "h1" })
	if head1.Status != 200 || head1.Headers["content-type"] != "application/json" {
		t.Fatalf("expected status=200 & application/json, got status=%d headers=%v", head1.Status, head1.Headers)
	}
	chunk1 := waitMatching(func(e dcEnvelope) bool { return e.T == "http_res_chunk" && e.ID == "h1" && e.Done })
	dec1, _ := base64.StdEncoding.DecodeString(chunk1.B64)
	if !strings.Contains(string(dec1), `"via":"upstream"`) {
		t.Fatalf("unexpected upstream body: %s", string(dec1))
	}
	if v, _ := seenHeaders.Load("origin"); v != "https://agent.example.com" {
		t.Fatalf("expected Origin forwarded, got %v", v)
	}
	if v, _ := seenHeaders.Load("transport"); v != "webrtc" {
		t.Fatalf("expected X-Tele-Bot-Transport=webrtc, got %v", v)
	}
	if v, _ := seenHeaders.Load("auth"); v != "init=abc" {
		t.Fatalf("expected X-Telegram-Init-Data forwarded, got %v", v)
	}

	// 3. Large POST + >100 KB chunked response
	sendEnv(map[string]any{
		"t":       "http_req",
		"id":      "h2",
		"method":  "POST",
		"path":    "/api/large",
		"hasBody": true,
	})
	sendEnv(map[string]any{
		"t":    "http_req_chunk",
		"id":   "h2",
		"b64":  base64.StdEncoding.EncodeToString([]byte("HELLO_BODY")),
		"done": true,
	})
	waitMatching(func(e dcEnvelope) bool { return e.T == "http_res_chunk" && e.ID == "h2" && e.Done })
	var assembled bytes.Buffer
	incomingMu.Lock()
	for _, e := range envelopes {
		if e.T == "http_res_chunk" && e.ID == "h2" && e.B64 != "" {
			part, _ := base64.StdEncoding.DecodeString(e.B64)
			assembled.Write(part)
		}
	}
	incomingMu.Unlock()
	if assembled.String() != "HELLO_BODY|"+largeBody {
		t.Fatalf("chunked body mismatch: got len=%d expected=%d", assembled.Len(), len("HELLO_BODY|"+largeBody))
	}

	// Match the Mini App's one-MiB upload parts and 24-KiB DataChannel frames.
	upload := bytes.Repeat([]byte{0, 255, 1, 127}, 256*1024)
	sendEnv(map[string]any{
		"t": "http_req", "id": "upload", "method": "POST",
		"path": "/api/sessions/test/uploads/digest/1048576/part?offset=0", "hasBody": true,
	})
	for pos := 0; pos < len(upload); pos += 24 * 1024 {
		end := min(len(upload), pos+24*1024)
		sendEnv(map[string]any{
			"t": "http_req_chunk", "id": "upload",
			"b64": base64.StdEncoding.EncodeToString(upload[pos:end]), "done": end == len(upload),
		})
	}
	got := waitMatching(func(e dcEnvelope) bool { return e.T == "http_res_chunk" && e.ID == "upload" && e.Done })
	if got.B64 != base64.StdEncoding.EncodeToString([]byte("received")) {
		t.Fatal("failed to relay one-MiB attachment chunk")
	}

	waitMatching(func(e dcEnvelope) bool { return e.T == "upload_ready" })
	if err := bulk.SendText(`{"t":"http_req","id":"bin","method":"POST","path":"/api/sessions/test/uploads/digest/1048576/part?offset=0","hasBody":true}`); err != nil {
		t.Fatal(err)
	}
	for pos := 0; pos < len(upload); pos += chunkRawSize {
		end := min(len(upload), pos+chunkRawSize)
		if err := bulk.Send(append([]byte{3, 'b', 'i', 'n'}, upload[pos:end]...)); err != nil {
			t.Fatal(err)
		}
		if pos == 0 {
			sendEnv(map[string]any{"t": "ping", "id": "parallel"})
			waitMatching(func(e dcEnvelope) bool { return e.T == "pong" && e.ID == "parallel" })
		}
	}
	if err := bulk.SendText(`{"t":"http_req_chunk","id":"bin","done":true}`); err != nil {
		t.Fatal(err)
	}
	binaryResult := waitMatching(func(e dcEnvelope) bool { return e.T == "http_res_chunk" && e.ID == "bin" && e.Done })
	if binaryResult.B64 != got.B64 {
		t.Fatal("binary upload differs from legacy upload")
	}

	// 4. Reject /webhook/notify with 403
	sendEnv(map[string]any{
		"t":      "http_req",
		"id":     "h3",
		"method": "POST",
		"path":   "/webhook/notify",
	})
	head3 := waitMatching(func(e dcEnvelope) bool { return e.T == "http_res_head" && e.ID == "h3" })
	if head3.Status != 403 {
		t.Fatalf("expected status 403 for /webhook/notify, got %d", head3.Status)
	}
	chunk3 := waitMatching(func(e dcEnvelope) bool { return e.T == "http_res_chunk" && e.ID == "h3" && e.Done })
	dec3, _ := base64.StdEncoding.DecodeString(chunk3.B64)
	if !strings.Contains(string(dec3), "Forbidden") {
		t.Fatalf("expected forbidden body for /webhook/notify, got %s", string(dec3))
	}

	// 5. WebSocket open, echo, and cleanup on DC close
	sendEnv(map[string]any{"t": "ws_open", "id": "w1", "path": "/ws?foo=bar"})
	waitMatching(func(e dcEnvelope) bool { return e.T == "ws_opened" && e.ID == "w1" })
	sendEnv(map[string]any{"t": "ws_msg", "id": "w1", "data": "hello-rtc"})
	wsMsg := waitMatching(func(e dcEnvelope) bool { return e.T == "ws_msg" && e.ID == "w1" })
	if wsMsg.Data != "echo:hello-rtc" {
		t.Fatalf("unexpected ws echo: %q", wsMsg.Data)
	}

	_ = clientPC.Close()
	select {
	case <-wsClosedSignal:
	case <-time.After(3 * time.Second):
		t.Fatalf("expected upstream WS connection to close when PeerConnection closed")
	}
}

func ptrBool(v bool) *bool { return &v }
