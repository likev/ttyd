package main

import (
	"compress/flate"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

const (
	maxFrameSize   = 16 * 1024 * 1024 // 16 MiB safety cap
	streamWaitTime = 10 * time.Second
)

type certReloader struct {
	certPath string
	keyPath  string

	mu      sync.RWMutex
	cert    *tls.Certificate
	certMod time.Time
	keyMod  time.Time
}

func newCertReloader(certPath, keyPath string) (*certReloader, error) {
	r := &certReloader{certPath: certPath, keyPath: keyPath}
	if _, err := r.getCertificate(nil); err != nil {
		return nil, err
	}
	return r, nil
}

func (r *certReloader) getCertificate(_ *tls.ClientHelloInfo) (*tls.Certificate, error) {
	cInfo, err := os.Stat(r.certPath)
	if err != nil {
		r.mu.RLock()
		cached := r.cert
		r.mu.RUnlock()
		if cached != nil {
			return cached, nil
		}
		return nil, err
	}
	kInfo, err := os.Stat(r.keyPath)
	if err != nil {
		r.mu.RLock()
		cached := r.cert
		r.mu.RUnlock()
		if cached != nil {
			return cached, nil
		}
		return nil, err
	}

	r.mu.RLock()
	if r.cert != nil && cInfo.ModTime().Equal(r.certMod) && kInfo.ModTime().Equal(r.keyMod) {
		cert := r.cert
		r.mu.RUnlock()
		return cert, nil
	}
	r.mu.RUnlock()

	pair, err := tls.LoadX509KeyPair(r.certPath, r.keyPath)
	if err != nil {
		r.mu.RLock()
		cached := r.cert
		r.mu.RUnlock()
		if cached != nil {
			log.Printf("[wt-bridge] cert reload error (keeping previous cert): %v", err)
			return cached, nil
		}
		return nil, err
	}

	r.mu.Lock()
	r.cert = &pair
	r.certMod = cInfo.ModTime()
	r.keyMod = kInfo.ModTime()
	r.mu.Unlock()
	log.Printf("[wt-bridge] loaded TLS certificate from %s", r.certPath)
	return &pair, nil
}

func generateSelfSignedCert() (tls.Certificate, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "ttyd-wt-bridge"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(10 * 365 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"localhost", "t.iread.fun"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  priv,
	}, nil
}

func buildOriginChecker(allowedCSV string) func(*http.Request) bool {
	if strings.TrimSpace(allowedCSV) == "" {
		return func(r *http.Request) bool { return true }
	}
	allowed := make(map[string]struct{})
	for _, part := range strings.Split(allowedCSV, ",") {
		p := strings.TrimSpace(strings.TrimRight(part, "/"))
		if p != "" {
			allowed[strings.ToLower(p)] = struct{}{}
		}
	}
	return func(r *http.Request) bool {
		origin := strings.ToLower(strings.TrimRight(r.Header.Get("Origin"), "/"))
		if origin == "" {
			return true
		}
		_, ok := allowed[origin]
		return ok
	}
}

func dialUpstreamWS(ctx context.Context, upstreamBase string, r *http.Request) (*websocket.Conn, *http.Response, error) {
	u, err := url.Parse(upstreamBase)
	if err != nil {
		return nil, nil, err
	}
	if r.URL.RawQuery != "" {
		q, err := url.ParseQuery(r.URL.RawQuery)
		if err == nil {
			q.Del("compress")
			encoded := q.Encode()
			if encoded != "" {
				if u.RawQuery != "" {
					u.RawQuery += "&" + encoded
				} else {
					u.RawQuery = encoded
				}
			}
		}
	}

	hdr := http.Header{}
	for _, key := range []string{"Authorization", "Cookie", "Origin", "User-Agent", "X-Forwarded-For"} {
		if v := r.Header.Get(key); v != "" {
			hdr.Set(key, v)
		}
	}
	if hdr.Get("X-Forwarded-For") == "" {
		if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
			hdr.Set("X-Forwarded-For", host)
		}
	}

	dialer := websocket.Dialer{
		Subprotocols:      []string{"tty"},
		HandshakeTimeout:  10 * time.Second,
		EnableCompression: false, // Loopback WS: skip redundant zlib compression
		ReadBufferSize:    65536,
		WriteBufferSize:   65536,
	}
	return dialer.DialContext(ctx, u.String(), hdr)
}

func writeFrame(w io.Writer, payload []byte, buf *[]byte) error {
	need := 4 + len(payload)
	if cap(*buf) < need {
		*buf = make([]byte, need)
	}
	frame := (*buf)[:need]
	binary.BigEndian.PutUint32(frame[:4], uint32(len(payload)))
	copy(frame[4:], payload)
	_, err := w.Write(frame)
	return err
}

func readFrame(r io.Reader, hdr []byte, buf *[]byte) ([]byte, error) {
	if _, err := io.ReadFull(r, hdr[:4]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(hdr[:4])
	if n > maxFrameSize {
		return nil, fmt.Errorf("frame too large: %d bytes", n)
	}
	if cap(*buf) < int(n) {
		*buf = make([]byte, n)
	}
	payload := (*buf)[:n]
	if n > 0 {
		if _, err := io.ReadFull(r, payload); err != nil {
			return nil, err
		}
	}
	return payload, nil
}

func bridgeSession(sess *webtransport.Session, ws *websocket.Conn, remote string, compressOut bool) {
	defer ws.Close()

	ctx, cancel := context.WithTimeout(sess.Context(), streamWaitTime)
	stream, err := sess.AcceptStream(ctx)
	cancel()
	if err != nil {
		log.Printf("[wt-bridge] %s accept stream failed: %v", remote, err)
		_ = sess.CloseWithError(1006, "no bidirectional stream opened")
		return
	}
	defer stream.Close()

	var (
		closeOnce sync.Once
		wsCode    = webtransport.SessionErrorCode(1000)
		wsReason  = ""
		wg        sync.WaitGroup
		flateMu   sync.Mutex
		flateW    *flate.Writer
	)
	if compressOut {
		fw, err := flate.NewWriter(stream, flate.BestSpeed)
		if err != nil {
			log.Printf("[wt-bridge] %s flate init failed: %v", remote, err)
			_ = sess.CloseWithError(1006, "flate init failed")
			return
		}
		flateW = fw
	}
	finish := func(code webtransport.SessionErrorCode, reason string, drainStream bool) {
		closeOnce.Do(func() {
			wsCode = code
			wsReason = reason
			// Flush & close deflate stream and send graceful QUIC stream FIN before CONNECTION_CLOSE
			flateMu.Lock()
			if flateW != nil {
				_ = flateW.Close()
				flateW = nil
			}
			flateMu.Unlock()
			_ = stream.Close()
			_ = ws.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
				time.Now().Add(time.Second),
			)
			_ = ws.Close()
			if drainStream {
				select {
				case <-sess.Context().Done():
				case <-time.After(150 * time.Millisecond):
				}
			}
			_ = sess.CloseWithError(wsCode, wsReason)
		})
	}

	// Pump 1: WS (ttyd) -> WebTransport stream (with optional stateful deflate-raw compression)
	wg.Add(1)
	go func() {
		defer wg.Done()
		var outBuf []byte
		for {
			msgType, payload, err := ws.ReadMessage()
			if err != nil {
				code := webtransport.SessionErrorCode(1006)
				reason := ""
				var closeErr *websocket.CloseError
				if errors.As(err, &closeErr) {
					if closeErr.Code >= 0 {
						code = webtransport.SessionErrorCode(closeErr.Code)
					}
					reason = closeErr.Text
				}
				finish(code, reason, true)
				return
			}
			if msgType != websocket.BinaryMessage && msgType != websocket.TextMessage {
				continue
			}
			if compressOut {
				flateMu.Lock()
				if flateW == nil {
					flateMu.Unlock()
					return
				}
				err = writeFrame(flateW, payload, &outBuf)
				if err == nil {
					err = flateW.Flush()
				}
				flateMu.Unlock()
			} else {
				err = writeFrame(stream, payload, &outBuf)
			}
			if err != nil {
				finish(1006, "wt write failed", false)
				return
			}
		}
	}()

	// Pump 2: WebTransport stream -> WS (ttyd)
	wg.Add(1)
	go func() {
		defer wg.Done()
		var hdr [4]byte
		var inBuf []byte
		for {
			payload, err := readFrame(stream, hdr[:], &inBuf)
			if err != nil {
				if errors.Is(err, io.EOF) {
					finish(1000, "client closed stream", false)
				} else {
					finish(1006, "wt read failed", false)
				}
				return
			}
			if err := ws.WriteMessage(websocket.BinaryMessage, payload); err != nil {
				finish(1006, "ws write failed", true)
				return
			}
		}
	}()

	wg.Wait()
	_ = sess.CloseWithError(wsCode, wsReason)
}

func main() {
	listenAddr := flag.String("listen", "127.0.0.1:7681", "UDP address for HTTP/3 WebTransport server")
	upstreamURL := flag.String("upstream", "ws://127.0.0.1:7681/ws", "Upstream ttyd WebSocket URL")
	wtPath := flag.String("path", "/wt", "HTTP/3 path for WebTransport endpoint")
	certPath := flag.String("cert", "", "Optional TLS certificate PEM path (hot-reloaded on change)")
	keyPath := flag.String("key", "", "Optional TLS private key PEM path (hot-reloaded on change)")
	allowedOrigins := flag.String("allowed-origins", "", "Optional comma-separated allowed Origin list (empty = allow all)")
	flag.Parse()

	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS13,
		NextProtos: []string{http3.NextProtoH3},
	}

	if *certPath != "" && *keyPath != "" {
		reloader, err := newCertReloader(*certPath, *keyPath)
		if err != nil {
			log.Fatalf("[wt-bridge] failed to load TLS cert/key: %v", err)
		}
		tlsCfg.GetCertificate = reloader.getCertificate
	} else {
		cert, err := generateSelfSignedCert()
		if err != nil {
			log.Fatalf("[wt-bridge] failed to generate self-signed cert: %v", err)
		}
		tlsCfg.Certificates = []tls.Certificate{cert}
		log.Printf("[wt-bridge] using ephemeral self-signed TLS certificate")
	}

	mux := http.NewServeMux()
	h3Server := &http3.Server{
		Addr:      *listenAddr,
		Handler:   mux,
		TLSConfig: tlsCfg,
		QUICConfig: &quic.Config{
			EnableDatagrams:                  true,
			EnableStreamResetPartialDelivery: true,
			KeepAlivePeriod:                  15 * time.Second,
			MaxIdleTimeout:                   60 * time.Second,
		},
	}
	webtransport.ConfigureHTTP3Server(h3Server)

	wtServer := &webtransport.Server{
		H3:          h3Server,
		CheckOrigin: buildOriginChecker(*allowedOrigins),
	}

	handler := func(w http.ResponseWriter, r *http.Request) {
		wsConn, resp, err := dialUpstreamWS(r.Context(), *upstreamURL, r)
		if err != nil {
			status := http.StatusBadGateway
			if resp != nil && resp.StatusCode >= 400 {
				status = resp.StatusCode
			}
			log.Printf("[wt-bridge] %s upstream ws dial failed (status=%d): %v", r.RemoteAddr, status, err)
			http.Error(w, "upstream websocket error", status)
			return
		}

		sess, err := wtServer.Upgrade(w, r)
		if err != nil {
			wsConn.Close()
			log.Printf("[wt-bridge] %s webtransport upgrade failed: %v", r.RemoteAddr, err)
			return
		}

		compressOut := r.URL.Query().Get("compress") == "deflate"
		log.Printf("[wt-bridge] WT session opened from %s -> %s (compress=%v)", r.RemoteAddr, *upstreamURL, compressOut)
		go func() {
			bridgeSession(sess, wsConn, r.RemoteAddr, compressOut)
			log.Printf("[wt-bridge] WT session closed from %s", r.RemoteAddr)
		}()
	}

	cleanPath := "/" + strings.Trim(strings.TrimSpace(*wtPath), "/")
	mux.HandleFunc(cleanPath, handler)
	mux.HandleFunc(cleanPath+"/", handler)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		sig := <-sigCh
		log.Printf("[wt-bridge] received %v, shutting down", sig)
		_ = wtServer.Close()
	}()

	log.Printf("[wt-bridge] listening on udp://%s%s -> %s", *listenAddr, cleanPath, *upstreamURL)
	if err := wtServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("[wt-bridge] server error: %v", err)
	}
}
