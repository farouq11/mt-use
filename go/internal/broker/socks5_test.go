package broker

import (
	"io"
	"net"
	"net/url"
	"testing"
	"time"
)

func fakeSocksServer(t *testing.T) (addr string, gotTarget chan string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	gotTarget = make(chan string, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		head := make([]byte, 3)
		if _, err := io.ReadFull(conn, head); err != nil {
			return
		}
		_, _ = conn.Write([]byte{0x05, 0x00})
		request := make([]byte, 4)
		if _, err := io.ReadFull(conn, request); err != nil {
			return
		}
		lengthByte := make([]byte, 1)
		if _, err := io.ReadFull(conn, lengthByte); err != nil {
			return
		}
		hostBytes := make([]byte, int(lengthByte[0])+2)
		if _, err := io.ReadFull(conn, hostBytes); err != nil {
			return
		}
		gotTarget <- string(hostBytes[:len(hostBytes)-2])
		_, _ = conn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x1f, 0x90})
		_, _ = conn.Write([]byte("tunneled"))
		time.Sleep(100 * time.Millisecond)
	}()
	return listener.Addr().String(), gotTarget
}

func TestSocks5ConnectDomainTarget(t *testing.T) {
	addr, gotTarget := fakeSocksServer(t)
	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	proxy := &url.URL{Scheme: "socks5h"}
	if err := socks5Connect(conn, proxy, "terminal.example.com", 443); err != nil {
		t.Fatal(err)
	}
	select {
	case target := <-gotTarget:
		if target != "terminal.example.com" {
			t.Fatalf("socks target = %q, want domain name (remote DNS)", target)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("fake socks server saw no connect")
	}
	buf := make([]byte, 8)
	if _, err := io.ReadFull(conn, buf); err != nil {
		t.Fatal(err)
	}
	if string(buf) != "tunneled" {
		t.Fatalf("tunneled payload = %q", buf)
	}
}
