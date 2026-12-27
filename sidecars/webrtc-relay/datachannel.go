package main

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
)

type dcEnvelope struct {
	T        string            `json:"t"`
	ID       string            `json:"id,omitempty"`
	Ts       int64             `json:"ts,omitempty"`
	Instance string            `json:"instance,omitempty"`
	Scope    string            `json:"scope,omitempty"`
	Status   int               `json:"status,omitempty"`
	Method   string            `json:"method,omitempty"`
	Path     string            `json:"path,omitempty"`
	Headers  map[string]string `json:"headers,omitempty"`
	HasBody  bool              `json:"hasBody,omitempty"`
	B64      string            `json:"b64,omitempty"`
	Done     bool              `json:"done,omitempty"`
	Data     string            `json:"data,omitempty"`
	Code     int               `json:"code,omitempty"`
	Reason   string            `json:"reason,omitempty"`
}

type dcSession struct {
	peer       *managedPeer
	dc         *webrtc.DataChannel
	cfg        relayConfig
	instanceID string
	httpClient *http.Client
	writeMu    sync.Mutex

	reqMu      sync.Mutex
	pendingReq map[string]*pendingHTTPReq

	wsMu      sync.Mutex
	wsConns   map[string]*upstreamWS
	wsPending map[string]*strings.Builder
	closed    atomic.Bool
}

func newDCSession(peer *managedPeer, dc *webrtc.DataChannel, cfg relayConfig, instanceID string) *dcSession {
	return &dcSession{
		peer:       peer,
		dc:         dc,
		cfg:        cfg,
		instanceID: instanceID,
		httpClient: &http.Client{
			Timeout: 30 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		pendingReq: map[string]*pendingHTTPReq{},
		wsConns:    map[string]*upstreamWS{},
		wsPending:  map[string]*strings.Builder{},
	}
}

func (s *dcSession) sendJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if s.closed.Load() {
		return io.ErrClosedPipe
	}
	return s.dc.SendText(string(raw))
}

func (s *dcSession) closeAllUpstreamWS() {
	s.wsMu.Lock()
	s.closed.Store(true)
	conns := make([]*upstreamWS, 0, len(s.wsConns))
	for _, c := range s.wsConns {
		conns = append(conns, c)
	}
	s.wsConns = map[string]*upstreamWS{}
	s.wsPending = map[string]*strings.Builder{}
	s.wsMu.Unlock()

	for _, c := range conns {
		c.mu.Lock()
		_ = c.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseGoingAway, "datachannel closed"),
			time.Now().Add(300*time.Millisecond),
		)
		_ = c.conn.Close()
		c.mu.Unlock()
	}

	s.reqMu.Lock()
	s.pendingReq = map[string]*pendingHTTPReq{}
	s.reqMu.Unlock()
}

func (s *dcSession) handleMessage(msg webrtc.DataChannelMessage) {
	s.peer.touch()
	if !msg.IsString && s.dc.Protocol() == uploadProtocol {
		s.handleUploadFrame(msg.Data)
		return
	}
	var env dcEnvelope
	if err := json.Unmarshal(msg.Data, &env); err != nil {
		return
	}
	switch env.T {
	case "ping":
		_ = s.sendJSON(map[string]any{
			"t":        "pong",
			"id":       env.ID,
			"ts":       env.Ts,
			"instance": s.instanceID,
			"scope":    s.peer.pathScope(),
		})
	case "http_req":
		s.handleHTTPStart(env)
	case "http_req_chunk":
		s.handleHTTPChunk(env, nil)
	case "http_req_cancel":
		s.reqMu.Lock()
		delete(s.pendingReq, env.ID)
		s.reqMu.Unlock()
	case "ws_open":
		go s.handleWSOpen(env)
	case "ws_msg":
		s.handleWSMsg(env.ID, env.Data)
	case "ws_msg_chunk":
		s.handleWSMsgChunk(env)
	case "ws_close":
		s.handleWSClientClose(env.ID, env.Code, env.Reason)
	}
}
