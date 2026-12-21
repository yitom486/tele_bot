package main

// Binary upload frames contain a one-byte request ID length, the ASCII
// request ID, then raw bytes. Only a JSON completion frame may dispatch.
func (s *dcSession) handleUploadFrame(data []byte) {
	if len(data) < 3 {
		return
	}
	n := int(data[0])
	if n == 0 || n > 64 || len(data) <= 1+n || len(data)-1-n > chunkRawSize {
		return
	}
	s.handleHTTPChunk(dcEnvelope{ID: string(data[1 : 1+n])}, data[1+n:])
}
