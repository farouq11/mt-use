package broker

import (
	"bytes"
	"compress/flate"
	"path/filepath"
	"strings"
	"testing"
)

func TestRunDirHonorsEnvOverride(t *testing.T) {
	t.Setenv("MT_USE_RUN_DIR", "/tmp/fixed-run")
	if got := runDir(); got != "/tmp/fixed-run" {
		t.Fatalf("runDir = %q, want env override", got)
	}
	if got := sessionStatePath(12345, "Broker-Server"); got != filepath.Join("/tmp/fixed-run", ".session-Broker-Server-12345.json") {
		t.Fatalf("sessionStatePath = %q, want under MT_USE_RUN_DIR", got)
	}
	if got := deviceIDPath(12345, "Broker-Server"); got != filepath.Join("/tmp/fixed-run", ".device-id-Broker-Server-12345") {
		t.Fatalf("deviceIDPath = %q, want under MT_USE_RUN_DIR", got)
	}
}

func TestWSUpgradeMatchesChromeExactly(t *testing.T) {
	lines := wsUpgradeLines(Endpoint{Host: "terminal.example.com", Port: 443, Path: "/terminal"}, "dGhlIHNhbXBsZSBub25jZQ==", "wt_dtoken=abc")
	want := []string{
		"GET /terminal HTTP/1.1",
		"Host: terminal.example.com",
		"Connection: Upgrade",
		"Pragma: no-cache",
		"Cache-Control: no-cache",
		"User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		"Upgrade: websocket",
		"Origin: https://terminal.example.com",
		"Sec-WebSocket-Version: 13",
		"Accept-Encoding: gzip, deflate, br, zstd",
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
		"Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits",
		"Cookie: wt_dtoken=abc",
	}
	if len(lines) != len(want) {
		t.Fatalf("upgrade lines = %d, want %d:\n%s", len(lines), len(want), strings.Join(lines, "\r\n"))
	}
	for i := range want {
		if lines[i] != want[i] {
			t.Fatalf("line %d = %q, want %q", i, lines[i], want[i])
		}
	}
	head := strings.Join(lines, "\r\n")
	for _, banned := range []string{"mt-used-go", "direct-protocol", "Referer", "Accept-Language", "Sec-Ch-Ua", "Sec-Fetch"} {
		if strings.Contains(head, banned) {
			t.Fatalf("upgrade head carries non-Chrome marker %q:\n%s", banned, head)
		}
	}
}

func TestInflateMessageRoundTrip(t *testing.T) {
	original := []byte("hello permessage-deflate, hello mt5 gateway frames")
	var buf bytes.Buffer
	writer, err := flate.NewWriter(&buf, flate.DefaultCompression)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(original); err != nil {
		t.Fatal(err)
	}
	if err := writer.Flush(); err != nil {
		t.Fatal(err)
	}
	compressed := buf.Bytes()
	// RFC 7692: the sender sync-flushes and strips the last 4 bytes
	// (the empty stored-block tail) before sending.
	if len(compressed) < 4 {
		t.Fatalf("compressed output too short: %d bytes", len(compressed))
	}
	compressed = compressed[:len(compressed)-4]
	inflated, err := inflateMessage(compressed)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(inflated, original) {
		t.Fatalf("inflated = %q, want %q", inflated, original)
	}
}

func TestUserAgentEnvOverride(t *testing.T) {
	t.Setenv("MT_USE_USER_AGENT", "Custom/1.0")
	if got := userAgent(); got != "Custom/1.0" {
		t.Fatalf("userAgent = %q, want env override", got)
	}
}
