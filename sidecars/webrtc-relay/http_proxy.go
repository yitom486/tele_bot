package main

import (
	"bytes"
	"encoding/base64"
	"io"
	"net/http"
	"strings"
)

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

type pendingHTTPReq struct {
	method  string
	path    string
	headers map[string]string
	buf     bytes.Buffer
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
