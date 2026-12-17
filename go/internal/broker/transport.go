package broker

import (
	"bufio"
	"bytes"
	"compress/flate"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"net/http"

	"encoding/binary"
	"errors"
	"fmt"
	utls "github.com/refraction-networking/utls"
	"io"
	"net"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/mt-use/mtused/internal/protocol"
)

// defaultUserAgent mirrors the Node client (src/transport.js): the
// broker edge and prop-firm analytics fingerprint the HTTP layer of the
// WSS upgrade, and a bot-looking User-Agent marked every connection as
// automation. Present the Windows Chrome identity a human MT5 web
// terminal presents; MT_USE_USER_AGENT overrides it. The value is part
// of the stable device identity and must not change between restarts.
const defaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

func userAgent() string {
	if ua := strings.TrimSpace(os.Getenv("MT_USE_USER_AGENT")); ua != "" {
		return ua
	}
	return defaultUserAgent
}

// browserPageHeaders sets the Chrome navigation header set for the
// discovery page GET — the one request where Chrome sends client
// hints and Sec-Fetch headers. The Sec-CH-UA major is derived from
// the UA so the two never disagree.
func browserPageHeaders(header http.Header) {
	ua := userAgent()
	major := "131"
	if i := strings.Index(ua, "Chrome/"); i >= 0 {
		rest := ua[i+len("Chrome/"):]
		end := 0
		for end < len(rest) && rest[end] >= '0' && rest[end] <= '9' {
			end++
		}
		if end > 0 {
			major = rest[:end]
		}
	}
	header.Set("User-Agent", ua)
	header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7")
	header.Set("Accept-Language", "en-US,en;q=0.9")
	header.Set("Sec-Ch-Ua", fmt.Sprintf(`"Google Chrome";v="%s", "Chromium";v="%s", "Not_A Brand";v="24"`, major, major))
	header.Set("Sec-Ch-Ua-Mobile", "?0")
	header.Set("Sec-Ch-Ua-Platform", `"Windows"`)
	header.Set("Sec-Fetch-Dest", "document")
	header.Set("Sec-Fetch-Mode", "navigate")
	header.Set("Sec-Fetch-Site", "none")
	header.Set("Sec-Fetch-User", "?1")
	header.Set("Upgrade-Insecure-Requests", "1")
}

// wsUpgradeLines reproduces Chrome's WebSocket upgrade exactly — same
// header set, same order (captured Chromium handshake). Chrome sends
// NO Referer, Accept-Language, Sec-CH-UA or Sec-Fetch on a WS upgrade;
// those belong to the discovery page GET.
func wsUpgradeLines(endpoint Endpoint, key, cookie string) []string {
	host := endpoint.Host
	if endpoint.Port != 443 {
		host = net.JoinHostPort(endpoint.Host, fmt.Sprint(endpoint.Port))
	}
	path := endpoint.Path
	if path == "" {
		path = "/terminal"
	}
	lines := []string{
		"GET " + path + " HTTP/1.1",
		"Host: " + host,
		"Connection: Upgrade",
		"Pragma: no-cache",
		"Cache-Control: no-cache",
		"User-Agent: " + userAgent(),
		"Upgrade: websocket",
		"Origin: https://" + host,
		"Sec-WebSocket-Version: 13",
		"Accept-Encoding: gzip, deflate, br, zstd",
		"Sec-WebSocket-Key: " + key,
		"Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits",
	}
	if cookie != "" {
		lines = append(lines, "Cookie: "+cookie)
	}
	return lines
}

type wsTransport struct {
	conn     net.Conn
	reader   *bufio.Reader
	cookie   string
	onBinary func([]byte)
	onClose  func(error)
	mu       sync.Mutex
	closed   bool
}

func proxyURL(host string) (*url.URL, error) {
	for _, entry := range strings.Split(os.Getenv("NO_PROXY")+","+os.Getenv("no_proxy"), ",") {
		entry = strings.ToLower(strings.TrimSpace(entry))
		if entry == "*" || strings.ToLower(host) == entry || strings.HasSuffix(strings.ToLower(host), "."+strings.TrimPrefix(entry, ".")) {
			return nil, nil
		}
	}
	raw := os.Getenv("MT_USE_PROXY")
	if raw == "" {
		raw = os.Getenv("HTTPS_PROXY")
	}
	if raw == "" {
		raw = os.Getenv("https_proxy")
	}
	if raw == "" {
		raw = os.Getenv("ALL_PROXY")
	}
	if raw == "" {
		return nil, nil
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "http" && parsed.Scheme != "https" && parsed.Scheme != "socks5" && parsed.Scheme != "socks5h") {
		return nil, errors.New("only HTTP CONNECT and SOCKS5 proxies are supported")
	}
	return parsed, nil
}

// socks5Connect performs a SOCKS5 CONNECT with a domain-name target
// (remote DNS), with optional username/password auth.
func socks5Connect(conn net.Conn, proxy *url.URL, host string, port int) error {
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	defer conn.SetDeadline(time.Time{})
	var username, password string
	if proxy.User != nil {
		username = proxy.User.Username()
		password, _ = proxy.User.Password()
	}
	greeting := []byte{0x05, 0x01, 0x00}
	if username != "" {
		greeting = []byte{0x05, 0x02, 0x00, 0x02}
	}
	if _, err := conn.Write(greeting); err != nil {
		return err
	}
	reply := make([]byte, 2)
	if _, err := io.ReadFull(conn, reply); err != nil {
		return err
	}
	if reply[0] != 0x05 || reply[1] == 0xff {
		return fmt.Errorf("socks5: no acceptable auth method")
	}
	if reply[1] == 0x02 {
		auth := []byte{0x01, byte(len(username))}
		auth = append(auth, username...)
		auth = append(auth, byte(len(password)))
		auth = append(auth, password...)
		if _, err := conn.Write(auth); err != nil {
			return err
		}
		if _, err := io.ReadFull(conn, reply); err != nil {
			return err
		}
		if reply[1] != 0x00 {
			return fmt.Errorf("socks5: authentication failed")
		}
	}
	if len(host) > 255 {
		return fmt.Errorf("socks5: host name too long")
	}
	request := []byte{0x05, 0x01, 0x00, 0x03, byte(len(host))}
	request = append(request, host...)
	request = append(request, byte(port>>8), byte(port))
	if _, err := conn.Write(request); err != nil {
		return err
	}
	head := make([]byte, 4)
	if _, err := io.ReadFull(conn, head); err != nil {
		return err
	}
	if head[1] != 0x00 {
		return fmt.Errorf("socks5: connect rejected (code %d)", head[1])
	}
	var addrLen int
	switch head[3] {
	case 0x01:
		addrLen = 4
	case 0x03:
		lengthByte := make([]byte, 1)
		if _, err := io.ReadFull(conn, lengthByte); err != nil {
			return err
		}
		addrLen = int(lengthByte[0])
	case 0x04:
		addrLen = 16
	default:
		return fmt.Errorf("socks5: unknown address type %d", head[3])
	}
	if _, err := io.ReadFull(conn, make([]byte, addrLen+2)); err != nil {
		return err
	}
	return nil
}

func dialTLS(ctx context.Context, endpoint Endpoint) (net.Conn, error) {
	raw, err := dialRaw(ctx, endpoint)
	if err != nil {
		return nil, err
	}
	return wrapTLS(ctx, endpoint, raw)
}

func redialRaw(ctx context.Context, endpoint Endpoint) (net.Conn, error) {
	return dialRaw(ctx, endpoint)
}

func dialRaw(ctx context.Context, endpoint Endpoint) (net.Conn, error) {
	proxy, err := proxyURL(endpoint.Host)
	if err != nil {
		return nil, err
	}
	dialer := &net.Dialer{Timeout: 15 * time.Second}
	var raw net.Conn
	if proxy == nil {
		raw, err = dialer.DialContext(ctx, "tcp", net.JoinHostPort(endpoint.Host, fmt.Sprint(endpoint.Port)))
	} else if proxy.Scheme == "socks5" || proxy.Scheme == "socks5h" {
		// SOCKS5 with remote DNS (socks5h semantics): the broker sees
		// one stable egress IP — the tunnel exit — instead of this
		// VM's rotating direct egress, whose changes can invalidate
		// the resume token and force a password login.
		proxyPort := proxy.Port()
		if proxyPort == "" {
			proxyPort = "1080"
		}
		raw, err = dialer.DialContext(ctx, "tcp", net.JoinHostPort(proxy.Hostname(), proxyPort))
		if err == nil {
			err = socks5Connect(raw, proxy, endpoint.Host, endpoint.Port)
			if err != nil {
				_ = raw.Close()
				raw = nil
			}
		}
	} else {
		proxyPort := proxy.Port()
		if proxyPort == "" {
			proxyPort = "80"
			if proxy.Scheme == "https" {
				proxyPort = "443"
			}
		}
		raw, err = dialer.DialContext(ctx, "tcp", net.JoinHostPort(proxy.Hostname(), proxyPort))
		if err == nil {
			target := net.JoinHostPort(endpoint.Host, fmt.Sprint(endpoint.Port))
			lines := []string{"CONNECT " + target + " HTTP/1.1", "Host: " + target, "Proxy-Connection: Keep-Alive"}
			if proxy.User != nil {
				password, _ := proxy.User.Password()
				auth := base64.StdEncoding.EncodeToString([]byte(proxy.User.Username() + ":" + password))
				lines = append(lines, "Proxy-Authorization: Basic "+auth)
			}
			_ = raw.SetDeadline(time.Now().Add(15 * time.Second))
			if _, err = io.WriteString(raw, strings.Join(lines, "\r\n")+"\r\n\r\n"); err == nil {
				reader := bufio.NewReader(raw)
				status, readErr := reader.ReadString('\n')
				if readErr != nil {
					err = readErr
				} else if !strings.Contains(status, " 200 ") {
					err = fmt.Errorf("proxy CONNECT rejected: %s", strings.TrimSpace(status))
				} else {
					for {
						line, readErr := reader.ReadString('\n')
						if readErr != nil {
							err = readErr
							break
						}
						if line == "\r\n" {
							break
						}
					}
					if err == nil && reader.Buffered() > 0 {
						buffered, _ := reader.Peek(reader.Buffered())
						raw = &bufferedConn{Conn: raw, reader: bufio.NewReader(io.MultiReader(strings.NewReader(string(buffered)), raw))}
					}
				}
			}
			_ = raw.SetDeadline(time.Time{})
		}
	}
	if err != nil {
		return nil, err
	}
	return raw, nil
}

func wrapTLS(ctx context.Context, endpoint Endpoint, raw net.Conn) (net.Conn, error) {
	// Chrome TLS impersonation via uTLS: Go's crypto/tls ClientHello
	// (no GREASE, fixed extension order, no ALPS/ECH) is instantly
	// distinguishable from Chrome's by JA4, and gateways behind
	// fingerprinting edges can see it. HelloChrome_Auto reproduces
	// Chrome's ClientHello including GREASE and per-connection
	// extension shuffling. ALPN offers h2 first like Chrome; MT5
	// gateways select http/1.1 for the WS upgrade. If a gateway ever
	// selects h2, retry once offering http/1.1 only.
	handshake := func(nextProtos []string) (net.Conn, string, error) {
		uconn := utls.UClient(raw, &utls.Config{ServerName: endpoint.Host, NextProtos: nextProtos}, utls.HelloChrome_Auto)
		if err := uconn.HandshakeContext(ctx); err != nil {
			return nil, "", err
		}
		return uconn, uconn.ConnectionState().NegotiatedProtocol, nil
	}
	tlsConn, negotiated, err := handshake([]string{"h2", "http/1.1"})
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	if negotiated == "h2" {
		_ = tlsConn.Close()
		raw2, err := redialRaw(ctx, endpoint)
		if err != nil {
			return nil, err
		}
		raw = raw2
		tlsConn, _, err = handshake([]string{"http/1.1"})
		if err != nil {
			_ = raw.Close()
			return nil, err
		}
	}
	return tlsConn, nil
}

type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

func openWS(ctx context.Context, endpoint Endpoint, cookie string, onBinary func([]byte), onClose func(error)) (*wsTransport, error) {
	conn, err := dialTLS(ctx, endpoint)
	if err != nil {
		return nil, err
	}
	keyBytes := make([]byte, 16)
	if _, err := rand.Read(keyBytes); err != nil {
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(keyBytes)
	lines := wsUpgradeLines(endpoint, key, cookie)
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	if _, err := io.WriteString(conn, strings.Join(lines, "\r\n")+"\r\n\r\n"); err != nil {
		return nil, err
	}
	reader := bufio.NewReader(conn)
	status, err := reader.ReadString('\n')
	if err != nil {
		return nil, err
	}
	if !strings.Contains(status, " 101 ") {
		return nil, fmt.Errorf("WSS upgrade rejected: %s", strings.TrimSpace(status))
	}
	expectedHash := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	expectedAccept := base64.StdEncoding.EncodeToString(expectedHash[:])
	acceptOK := false
	foundCookie := cookie
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return nil, err
		}
		if line == "\r\n" {
			break
		}
		lower := strings.ToLower(line)
		if strings.HasPrefix(lower, "sec-websocket-accept:") && strings.TrimSpace(line[strings.Index(line, ":")+1:]) == expectedAccept {
			acceptOK = true
		}
		if strings.HasPrefix(lower, "set-cookie:") && strings.Contains(line, "wt_dtoken=") {
			foundCookie = strings.TrimSpace(strings.SplitN(line[strings.Index(line, ":")+1:], ";", 2)[0])
		}
	}
	if !acceptOK {
		return nil, errors.New("WSS upgrade failed Sec-WebSocket-Accept verification")
	}
	_ = conn.SetDeadline(time.Time{})
	transport := &wsTransport{conn: conn, reader: reader, cookie: foundCookie, onBinary: onBinary, onClose: onClose}
	go transport.readLoop()
	return transport, nil
}

func encodeWSFrame(opcode byte, payload []byte) ([]byte, error) {
	mask := make([]byte, 4)
	if _, err := rand.Read(mask); err != nil {
		return nil, err
	}
	var header []byte
	switch {
	case len(payload) < 126:
		header = []byte{0x80 | opcode, 0x80 | byte(len(payload))}
	case len(payload) <= 0xffff:
		header = make([]byte, 4)
		header[0] = 0x80 | opcode
		header[1] = 0x80 | 126
		binary.BigEndian.PutUint16(header[2:], uint16(len(payload)))
	default:
		header = make([]byte, 10)
		header[0] = 0x80 | opcode
		header[1] = 0x80 | 127
		binary.BigEndian.PutUint64(header[2:], uint64(len(payload)))
	}
	masked := make([]byte, len(payload))
	for i := range payload {
		masked[i] = payload[i] ^ mask[i%4]
	}
	return append(append(header, mask...), masked...), nil
}

func (t *wsTransport) sendBinary(payload []byte) error {
	frame, err := encodeWSFrame(0x2, payload)
	if err != nil {
		return err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return errors.New("WSS connection is closed")
	}
	_, err = t.conn.Write(frame)
	return err
}

// inflateMessage reverses permessage-deflate (RFC 7692): RSV1 on the
// first frame of a message marks the whole message as raw-deflate with
// the 00 00 FF FF tail stripped. Chrome offers the extension on every
// upgrade; a gateway that accepts it may compress, so inflate here.
func inflateMessage(message []byte) ([]byte, error) {
	reader := flate.NewReader(bytes.NewReader(append(append([]byte(nil), message...), 0x00, 0x00, 0xff, 0xff)))
	defer reader.Close()
	// A sync-flushed deflate stream has no final block, so the reader
	// ends with EOF/UnexpectedEOF after delivering every byte; both
	// mean "complete message" here, not corruption.
	out, err := io.ReadAll(reader)
	if err == io.EOF || err == io.ErrUnexpectedEOF {
		return out, nil
	}
	return out, err
}

func (t *wsTransport) deliver(message []byte, compressed bool) {
	if compressed {
		inflated, err := inflateMessage(message)
		if err != nil {
			t.fail(fmt.Errorf("permessage-deflate inflate failed: %w", err))
			return
		}
		message = inflated
	}
	t.onBinary(message)
}

func (t *wsTransport) readLoop() {
	var fragments []byte
	fragmentCompressed := false
	for {
		header := make([]byte, 2)
		if _, err := io.ReadFull(t.reader, header); err != nil {
			t.fail(err)
			return
		}
		fin := header[0]&0x80 != 0
		rsv1 := header[0]&0x40 != 0
		opcode := header[0] & 0x0f
		masked := header[1]&0x80 != 0
		length := uint64(header[1] & 0x7f)
		if length == 126 {
			extra := make([]byte, 2)
			if _, err := io.ReadFull(t.reader, extra); err != nil {
				t.fail(err)
				return
			}
			length = uint64(binary.BigEndian.Uint16(extra))
		} else if length == 127 {
			extra := make([]byte, 8)
			if _, err := io.ReadFull(t.reader, extra); err != nil {
				t.fail(err)
				return
			}
			length = binary.BigEndian.Uint64(extra)
		}
		if length > 64*1024*1024 {
			t.fail(errors.New("oversized websocket frame"))
			return
		}
		var mask []byte
		if masked {
			mask = make([]byte, 4)
			if _, err := io.ReadFull(t.reader, mask); err != nil {
				t.fail(err)
				return
			}
		}
		payload := make([]byte, length)
		if _, err := io.ReadFull(t.reader, payload); err != nil {
			t.fail(err)
			return
		}
		if masked {
			for i := range payload {
				payload[i] ^= mask[i%4]
			}
		}
		switch opcode {
		case 0x9:
			frame, _ := encodeWSFrame(0xA, payload)
			t.mu.Lock()
			_, _ = t.conn.Write(frame)
			t.mu.Unlock()
		case 0x8:
			t.fail(errors.New("websocket closed by peer"))
			return
		case 0x0:
			fragments = append(fragments, payload...)
			if fin {
				t.deliver(fragments, fragmentCompressed)
				fragments = nil
				fragmentCompressed = false
			}
		case 0x1, 0x2:
			if fin {
				t.deliver(payload, rsv1)
			} else {
				fragments = append([]byte(nil), payload...)
				fragmentCompressed = rsv1
			}
		}
	}
}

func (t *wsTransport) fail(err error) {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	t.closed = true
	t.mu.Unlock()
	_ = t.conn.Close()
	if t.onClose != nil {
		t.onClose(err)
	}
}

func (t *wsTransport) close() {
	frame, _ := encodeWSFrame(0x8, nil)
	t.mu.Lock()
	if !t.closed {
		_, _ = t.conn.Write(frame)
	}
	t.closed = true
	t.mu.Unlock()
	_ = t.conn.Close()
}

type mt5Session struct {
	endpoint  Endpoint
	transport *wsTransport
	cipher    *protocol.Cipher
	serverID  uint16
	cookie    string
	onFrame   func(*protocol.Frame)
	onClose   func(error)
	mu        sync.Mutex
	closed    bool
	termErr   error
	waiters   map[uint16][]chan sessionResult
	queue     []*protocol.Frame
	requestMu sync.Mutex
}

func newMT5Session(endpoint Endpoint, onFrame func(*protocol.Frame)) *mt5Session {
	cipher, _ := protocol.NewCipher(protocol.InitialKey)
	return &mt5Session{endpoint: endpoint, cipher: cipher, onFrame: onFrame, waiters: map[uint16][]chan sessionResult{}}
}

func (s *mt5Session) connect(ctx context.Context) error {
	transport, err := openWS(ctx, s.endpoint, s.cookie, s.receive, s.fail)
	if err != nil {
		return err
	}
	s.transport = transport
	s.cookie = transport.cookie
	hello, err := s.requestNow(ctx, protocol.CmdHello, make([]byte, 64), 15*time.Second)
	if err != nil {
		return err
	}
	if hello == nil || hello.Status != 0 || len(hello.Payload) < 98 {
		return errors.New("MT5 hello handshake failed")
	}
	s.serverID = binary.LittleEndian.Uint16(hello.Payload)
	cipher, err := protocol.NewCipher(hello.Payload[66:98])
	if err != nil {
		return err
	}
	s.cipher = cipher
	return nil
}

func (s *mt5Session) receive(message []byte) {
	frame := protocol.DecodeFrame(s.cipher, message)
	if frame == nil {
		return
	}
	s.mu.Lock()
	waiters := s.waiters[frame.Cmd]
	if len(waiters) > 0 {
		waiter := waiters[0]
		s.waiters[frame.Cmd] = waiters[1:]
		s.mu.Unlock()
		waiter <- sessionResult{frame: frame}
	} else {
		s.queue = append(s.queue, frame)
		if len(s.queue) > 2000 {
			s.queue = s.queue[len(s.queue)-2000:]
		}
		s.mu.Unlock()
	}
	if s.onFrame != nil {
		s.onFrame(frame)
	}
}

type sessionResult struct {
	frame *protocol.Frame
	err   error
}

func (s *mt5Session) fail(err error) {
	if err == nil {
		err = errors.New("WSS connection is closed")
	}
	s.mu.Lock()
	if s.closed {
		// Preserve the first/root error: a later local close must not
		// overwrite Cmd15 or the transport error that killed the session.
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.termErr = err
	waiters := s.waiters
	s.waiters = map[uint16][]chan sessionResult{}
	s.mu.Unlock()
	for _, list := range waiters {
		for _, waiter := range list {
			waiter <- sessionResult{err: err}
		}
	}
	if s.onClose != nil {
		s.onClose(err)
	}
}

func (s *mt5Session) send(cmd uint16, payload []byte) error {
	s.mu.Lock()
	closed, termErr := s.closed, s.termErr
	s.mu.Unlock()
	if closed {
		if termErr != nil {
			return termErr
		}
		return errors.New("WSS connection is closed")
	}
	if s.transport == nil {
		return errors.New("MT5 session is not connected")
	}
	frame, err := protocol.EncodeFrame(s.cipher, cmd, payload)
	if err != nil {
		return err
	}
	return s.transport.sendBinary(frame)
}

func (s *mt5Session) waitFor(ctx context.Context, cmd uint16, timeout time.Duration) (*protocol.Frame, error) {
	s.mu.Lock()
	for i, frame := range s.queue {
		if frame.Cmd == cmd {
			s.queue = append(s.queue[:i], s.queue[i+1:]...)
			s.mu.Unlock()
			return frame, nil
		}
	}
	waiter := make(chan sessionResult, 1)
	s.waiters[cmd] = append(s.waiters[cmd], waiter)
	s.mu.Unlock()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case result := <-waiter:
		return result.frame, result.err
	case <-timer.C:
		s.mu.Lock()
		list := s.waiters[cmd]
		for i, candidate := range list {
			if candidate == waiter {
				s.waiters[cmd] = append(list[:i], list[i+1:]...)
				break
			}
		}
		s.mu.Unlock()
		return nil, fmt.Errorf("timeout waiting for MT5 command %d", cmd)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *mt5Session) requestNow(ctx context.Context, cmd uint16, payload []byte, timeout time.Duration) (*protocol.Frame, error) {
	s.mu.Lock()
	filtered := s.queue[:0]
	for _, frame := range s.queue {
		if frame.Cmd != cmd {
			filtered = append(filtered, frame)
		}
	}
	s.queue = filtered
	s.mu.Unlock()
	type result struct {
		frame *protocol.Frame
		err   error
	}
	resultCh := make(chan result, 1)
	go func() {
		frame, err := s.waitFor(ctx, cmd, timeout)
		resultCh <- result{frame, err}
	}()
	if err := s.send(cmd, payload); err != nil {
		return nil, err
	}
	out := <-resultCh
	return out.frame, out.err
}

func (s *mt5Session) request(ctx context.Context, cmd uint16, payload []byte, timeout time.Duration) (*protocol.Frame, error) {
	s.requestMu.Lock()
	defer s.requestMu.Unlock()
	return s.requestNow(ctx, cmd, payload, timeout)
}

func (s *mt5Session) close() { s.closeWithError(errors.New("WSS connection is closed")) }

func (s *mt5Session) closeWithError(err error) {
	// Record the terminal/root error before closing the socket so any
	// bootstrap request waiting on a frame returns it verbatim instead
	// of a generic local-close error.
	s.fail(err)
	if s.transport != nil {
		s.transport.close()
	}
}
