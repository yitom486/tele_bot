package main

import (
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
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

type dcEnvelope struct {
	T        string            `json:"t"`
	ID       string            `json:"id,omitempty"`
	Ts       int64             `json:"ts,omitempty"`
	Instance string            `json:"instance,omitempty"`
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

func isAllowedHTTPPath(raw string) bool {
	if raw == "" || !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") {
		return false
	}
	if strings.ContainsAny(raw, "\r\n\x00") || strings.Contains(raw, "://") {
		return false
	}
	pathOnly := strings.SplitN(raw, "?", 2)[0]
	if strings.Contains(pathOnly, "..") || strings.Contains(pathOnly, "//") {
		return false
	}
	return strings.HasPrefix(pathOnly, "/api/") || pathOnly == "/health"
}

func isAllowedWSPath(raw string) bool {
	if raw == "" || !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") {
		return false
	}
	if strings.ContainsAny(raw, "\r\n\x00") || strings.Contains(raw, "://") {
		return false
	}
	pathOnly := strings.SplitN(raw, "?", 2)[0]
	if strings.Contains(pathOnly, "..") || strings.Contains(pathOnly, "//") {
		return false
	}
	return pathOnly == "/ws" || pathOnly == "/ws/terminal"
}

func toUpstreamWSURL(upstreamHTTP, reqPath string) (string, error) {
	u, err := url.Parse(upstreamHTTP)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return "", fmt.Errorf("unsupported upstream scheme %q", u.Scheme)
	}
	parsedReq, err := url.Parse(reqPath)
	if err != nil {
		return "", err
	}
	u.Path = strings.TrimRight(u.Path, "/") + parsedReq.Path
	u.RawQuery = parsedReq.RawQuery
	return u.String(), nil
}

type managedPeer struct {
	negotiation sync.Mutex
	id          string
	principalID string
	pc          *webrtc.PeerConnection
	mu          sync.Mutex
	lastActive  time.Time
	cleanupFn   func()
}

func (m *managedPeer) touch() {
	m.mu.Lock()
	m.lastActive = time.Now()
	m.mu.Unlock()
}

func (m *managedPeer) close() {
	m.mu.Lock()
	fn := m.cleanupFn
	m.cleanupFn = nil
	m.mu.Unlock()
	if fn != nil {
		fn()
	}
	_ = m.pc.Close()
}

type peerRegistry struct {
	mu    sync.Mutex
	items []*managedPeer
	max   int
}

func newPeerRegistry(max int) *peerRegistry {
	return &peerRegistry{max: max}
}

func (r *peerRegistry) add(peer *managedPeer) {
	r.mu.Lock()
	var evicted []*managedPeer
	r.items = append(r.items, peer)
	for len(r.items) > r.max {
		oldest := r.items[0]
		r.items = r.items[1:]
		evicted = append(evicted, oldest)
	}
	r.mu.Unlock()
	for _, old := range evicted {
		old.close()
	}
}

func (r *peerRegistry) get(id string) *managedPeer {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, item := range r.items {
		if item.id == id {
			return item
		}
	}
	return nil
}

func (r *peerRegistry) remove(id string) *managedPeer {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, item := range r.items {
		if item.id == id {
			r.items = append(r.items[:i], r.items[i+1:]...)
			return item
		}
	}
	return nil
}

func (r *peerRegistry) sweepOnce(ttl time.Duration) int {
	cutoff := time.Now().Add(-ttl)
	var expired []*managedPeer
	r.mu.Lock()
	kept := r.items[:0]
	for _, item := range r.items {
		item.mu.Lock()
		activeAt := item.lastActive
		item.mu.Unlock()
		if activeAt.Before(cutoff) {
			expired = append(expired, item)
		} else {
			kept = append(kept, item)
		}
	}
	r.items = kept
	r.mu.Unlock()
	for _, item := range expired {
		item.close()
	}
	return len(expired)
}

func (r *peerRegistry) sweepLoop(stop <-chan struct{}, ttl time.Duration) {
	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			if n := r.sweepOnce(ttl); n > 0 {
				log.Printf("[webrtc-relay] swept %d idle peer(s)", n)
			}
		}
	}
}

func (r *peerRegistry) closeAll() {
	r.mu.Lock()
	items := make([]*managedPeer, len(r.items))
	copy(items, r.items)
	r.items = nil
	r.mu.Unlock()
	for _, item := range items {
		item.close()
	}
}

type pendingHTTPReq struct {
	method  string
	path    string
	headers map[string]string
	buf     bytes.Buffer
}

type upstreamWS struct {
	conn *websocket.Conn
	mu   sync.Mutex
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
	// Binary upload frames contain a one-byte request ID length, the ASCII
	// request ID, then raw bytes. Only a JSON completion frame may dispatch.
	if !msg.IsString && s.dc.Protocol() == uploadProtocol {
		if len(msg.Data) < 3 {
			return
		}
		n := int(msg.Data[0])
		if n == 0 || n > 64 || len(msg.Data) <= 1+n || len(msg.Data)-1-n > chunkRawSize {
			return
		}
		s.handleHTTPChunk(dcEnvelope{ID: string(msg.Data[1 : 1+n])}, msg.Data[1+n:])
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

func (s *dcSession) sendHTTPError(id, msg string) {
	_ = s.sendJSON(map[string]any{
		"t":     "http_res_err",
		"id":    id,
		"error": msg,
	})
}

func (s *dcSession) sendHTTPForbidden(id string) {
	_ = s.sendJSON(map[string]any{
		"t":       "http_res_head",
		"id":      id,
		"status":  403,
		"headers": map[string]string{"content-type": "application/json"},
	})
	_ = s.sendJSON(map[string]any{
		"t":    "http_res_chunk",
		"id":   id,
		"b64":  base64.StdEncoding.EncodeToString([]byte(`{"ok":false,"error":"Forbidden path"}`)),
		"done": true,
	})
}

func (s *dcSession) handleHTTPStart(env dcEnvelope) {
	if !isAllowedHTTPPath(env.Path) {
		s.sendHTTPForbidden(env.ID)
		return
	}
	method := strings.ToUpper(strings.TrimSpace(env.Method))
	if method == "" {
		method = http.MethodGet
	}
	if !env.HasBody && env.B64 == "" {
		go s.dispatchHTTP(env.ID, method, env.Path, env.Headers, nil)
		return
	}
	if !env.HasBody && env.B64 != "" {
		body, err := base64.StdEncoding.DecodeString(env.B64)
		if err != nil {
			s.sendHTTPError(env.ID, "invalid base64 request body")
			return
		}
		if len(body) > maxReqBodyBytes {
			s.sendHTTPError(env.ID, "request body too large")
			return
		}
		go s.dispatchHTTP(env.ID, method, env.Path, env.Headers, body)
		return
	}

	req := &pendingHTTPReq{
		method:  method,
		path:    env.Path,
		headers: env.Headers,
	}
	if env.B64 != "" {
		chunk, err := base64.StdEncoding.DecodeString(env.B64)
		if err != nil {
			s.sendHTTPError(env.ID, "invalid base64 request chunk")
			return
		}
		if len(chunk) > maxReqBodyBytes {
			s.sendHTTPError(env.ID, "request body exceeds 8MB limit")
			return
		}
		req.buf.Write(chunk)
	}
	if env.Done {
		go s.dispatchHTTP(env.ID, req.method, req.path, req.headers, req.buf.Bytes())
		return
	}

	s.reqMu.Lock()
	if s.dc.Protocol() == uploadProtocol {
		// Parts are serialized. Bound unfinished data even after a lost cancel.
		clear(s.pendingReq)
	}
	s.pendingReq[env.ID] = req
	s.reqMu.Unlock()
}

func (s *dcSession) handleHTTPChunk(env dcEnvelope, chunk []byte) {
	s.reqMu.Lock()
	req := s.pendingReq[env.ID]
	if req == nil {
		s.reqMu.Unlock()
		return
	}
	if env.B64 != "" {
		var err error
		chunk, err = base64.StdEncoding.DecodeString(env.B64)
		if err != nil {
			delete(s.pendingReq, env.ID)
			s.reqMu.Unlock()
			s.sendHTTPError(env.ID, "invalid base64 chunk")
			return
		}
	}
	if len(chunk) > 0 {
		if req.buf.Len()+len(chunk) > maxReqBodyBytes {
			delete(s.pendingReq, env.ID)
			s.reqMu.Unlock()
			s.sendHTTPError(env.ID, "request body exceeds 8MB limit")
			return
		}
		req.buf.Write(chunk)
	}
	if env.Done {
		delete(s.pendingReq, env.ID)
		s.reqMu.Unlock()
		go s.dispatchHTTP(env.ID, req.method, req.path, req.headers, req.buf.Bytes())
		return
	}
	s.reqMu.Unlock()
}

func isHopByHopHeader(k string) bool {
	switch strings.ToLower(k) {
	case "host", "connection", "upgrade", "keep-alive", "transfer-encoding", "proxy-connection", "origin", "content-length":
		return true
	default:
		return false
	}
}

func (s *dcSession) dispatchHTTP(id, method, reqPath string, headers map[string]string, body []byte) {
	if !isAllowedHTTPPath(reqPath) {
		s.sendHTTPForbidden(id)
		return
	}
	targetURL := strings.TrimRight(s.cfg.UpstreamURL, "/") + reqPath
	var bodyReader io.Reader
	if len(body) > 0 {
		bodyReader = bytes.NewReader(body)
	}
	httpReq, err := http.NewRequest(method, targetURL, bodyReader)
	if err != nil {
		s.sendHTTPError(id, err.Error())
		return
	}
	for k, v := range headers {
		if isHopByHopHeader(k) {
			continue
		}
		httpReq.Header.Set(k, v)
	}
	if s.cfg.PublicOrigin != "" {
		httpReq.Header.Set("Origin", s.cfg.PublicOrigin)
	}
	httpReq.Header.Set("X-Tele-Bot-Transport", "webrtc")

	resp, err := s.httpClient.Do(httpReq)
	if err != nil {
		s.sendHTTPError(id, err.Error())
		return
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBodyBytes+1))
	if err != nil {
		s.sendHTTPError(id, err.Error())
		return
	}
	if len(rawResp) > maxRespBodyBytes {
		s.sendHTTPError(id, "upstream response exceeds 16MB limit")
		return
	}

	respHeaders := map[string]string{}
	for k, vals := range resp.Header {
		lk := strings.ToLower(k)
		if isHopByHopHeader(lk) || lk == "content-encoding" {
			continue
		}
		respHeaders[lk] = strings.Join(vals, ", ")
	}

	if err := s.sendJSON(map[string]any{
		"t":       "http_res_head",
		"id":      id,
		"status":  resp.StatusCode,
		"headers": respHeaders,
	}); err != nil {
		return
	}

	if len(rawResp) == 0 {
		_ = s.sendJSON(map[string]any{
			"t":    "http_res_chunk",
			"id":   id,
			"b64":  "",
			"done": true,
		})
		return
	}

	for offset := 0; offset < len(rawResp); offset += chunkRawSize {
		end := offset + chunkRawSize
		if end > len(rawResp) {
			end = len(rawResp)
		}
		if err := s.sendJSON(map[string]any{
			"t":    "http_res_chunk",
			"id":   id,
			"b64":  base64.StdEncoding.EncodeToString(rawResp[offset:end]),
			"done": end == len(rawResp),
		}); err != nil {
			return
		}
	}
}

func (s *dcSession) sendWSClose(id string, code int, reason string) {
	if code == 0 {
		code = 1000
	}
	_ = s.sendJSON(map[string]any{
		"t":      "ws_close",
		"id":     id,
		"code":   code,
		"reason": reason,
	})
}

func (s *dcSession) handleWSOpen(env dcEnvelope) {
	if !isAllowedWSPath(env.Path) {
		s.sendWSClose(env.ID, 1008, "forbidden websocket path")
		return
	}
	wsURL, err := toUpstreamWSURL(s.cfg.UpstreamURL, env.Path)
	if err != nil {
		s.sendWSClose(env.ID, 1011, err.Error())
		return
	}

	dialHeaders := http.Header{}
	if s.cfg.PublicOrigin != "" {
		dialHeaders.Set("Origin", s.cfg.PublicOrigin)
	}
	dialHeaders.Set("X-Tele-Bot-Transport", "webrtc")

	dialer := websocket.Dialer{HandshakeTimeout: 8 * time.Second}
	conn, _, err := dialer.Dial(wsURL, dialHeaders)
	if err != nil {
		s.sendWSClose(env.ID, 1011, err.Error())
		return
	}

	wrapped := &upstreamWS{conn: conn}
	s.wsMu.Lock()
	if s.closed.Load() {
		s.wsMu.Unlock()
		_ = conn.Close()
		return
	}
	s.wsConns[env.ID] = wrapped
	s.wsMu.Unlock()

	if err := s.sendJSON(map[string]any{
		"t":  "ws_opened",
		"id": env.ID,
	}); err != nil {
		s.removeAndCloseWS(env.ID)
		return
	}

	for {
		msgType, data, err := conn.ReadMessage()
		if err != nil {
			code := 1000
			reason := ""
			if ce, ok := err.(*websocket.CloseError); ok {
				code = ce.Code
				reason = ce.Text
			}
			s.wsMu.Lock()
			delete(s.wsConns, env.ID)
			delete(s.wsPending, env.ID)
			s.wsMu.Unlock()
			s.sendWSClose(env.ID, code, reason)
			return
		}
		if msgType != websocket.TextMessage {
			continue
		}
		s.peer.touch()
		text := string(data)
		if len(text) <= chunkRawSize {
			if err := s.sendJSON(map[string]any{
				"t":    "ws_msg",
				"id":   env.ID,
				"data": text,
			}); err != nil {
				s.removeAndCloseWS(env.ID)
				return
			}
			continue
		}

		for offset := 0; offset < len(text); {
			end := offset + chunkRawSize
			if end >= len(text) {
				end = len(text)
			} else {
				for end > offset && !utf8.RuneStart(text[end]) {
					end--
				}
				if end == offset {
					_, width := utf8.DecodeRuneInString(text[offset:])
					end = offset + width
				}
			}
			if err := s.sendJSON(map[string]any{
				"t":    "ws_msg_chunk",
				"id":   env.ID,
				"data": text[offset:end],
				"done": end == len(text),
			}); err != nil {
				s.removeAndCloseWS(env.ID)
				return
			}
			offset = end
		}
	}
}

func (s *dcSession) removeAndCloseWS(id string) {
	s.wsMu.Lock()
	c := s.wsConns[id]
	delete(s.wsConns, id)
	delete(s.wsPending, id)
	s.wsMu.Unlock()
	if c != nil {
		c.mu.Lock()
		_ = c.conn.Close()
		c.mu.Unlock()
	}
}

func (s *dcSession) handleWSMsg(id, data string) {
	s.wsMu.Lock()
	c := s.wsConns[id]
	s.wsMu.Unlock()
	if c == nil {
		return
	}
	c.mu.Lock()
	err := c.conn.WriteMessage(websocket.TextMessage, []byte(data))
	c.mu.Unlock()
	if err != nil {
		s.removeAndCloseWS(id)
		s.sendWSClose(id, 1011, err.Error())
	}
}

func (s *dcSession) handleWSMsgChunk(env dcEnvelope) {
	s.wsMu.Lock()
	c := s.wsConns[env.ID]
	if c == nil {
		s.wsMu.Unlock()
		return
	}
	sb := s.wsPending[env.ID]
	if sb == nil {
		sb = &strings.Builder{}
		s.wsPending[env.ID] = sb
	}
	if sb.Len()+len(env.Data) > maxWsReassemblySize {
		delete(s.wsPending, env.ID)
		s.wsMu.Unlock()
		s.removeAndCloseWS(env.ID)
		s.sendWSClose(env.ID, 1009, "message too large")
		return
	}
	sb.WriteString(env.Data)
	if !env.Done {
		s.wsMu.Unlock()
		return
	}
	full := sb.String()
	delete(s.wsPending, env.ID)
	s.wsMu.Unlock()

	c.mu.Lock()
	err := c.conn.WriteMessage(websocket.TextMessage, []byte(full))
	c.mu.Unlock()
	if err != nil {
		s.removeAndCloseWS(env.ID)
		s.sendWSClose(env.ID, 1011, err.Error())
	}
}

func (s *dcSession) handleWSClientClose(id string, code int, reason string) {
	s.wsMu.Lock()
	c := s.wsConns[id]
	delete(s.wsConns, id)
	delete(s.wsPending, id)
	s.wsMu.Unlock()
	if c == nil {
		return
	}
	if code == 0 {
		code = websocket.CloseNormalClosure
	}
	c.mu.Lock()
	_ = c.conn.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(code, reason),
		time.Now().Add(300*time.Millisecond),
	)
	_ = c.conn.Close()
	c.mu.Unlock()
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
