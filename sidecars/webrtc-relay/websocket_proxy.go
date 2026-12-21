package main

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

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

type upstreamWS struct {
	conn *websocket.Conn
	mu   sync.Mutex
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
