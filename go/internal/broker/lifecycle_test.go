package broker

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/mt-use/mtused/internal/protocol"
)

func TestProxyURLAcceptsSocks5(t *testing.T) {
	for _, raw := range []string{"socks5://127.0.0.1:10808", "socks5h://user:pass@127.0.0.1:10808", "http://127.0.0.1:8080"} {
		t.Setenv("MT_USE_PROXY", raw)
		t.Setenv("NO_PROXY", "")
		t.Setenv("no_proxy", "")
		proxy, err := proxyURL("terminal.example.com")
		if err != nil || proxy == nil {
			t.Fatalf("proxyURL(%q) = %v, %v", raw, proxy, err)
		}
	}
	t.Setenv("MT_USE_PROXY", "ftp://127.0.0.1:21")
	if _, err := proxyURL("terminal.example.com"); err == nil {
		t.Fatal("unsupported proxy scheme accepted")
	}
}

func TestCmd15ErrorPreservedForWaitersAndSend(t *testing.T) {
	session := newMT5Session(Endpoint{}, nil)
	result := make(chan error, 1)
	go func() {
		_, err := session.waitFor(context.Background(), protocol.CmdSymbols, 5*time.Second)
		result <- err
	}()
	time.Sleep(20 * time.Millisecond)
	dead := errors.New("forced logout by server (cmd 15); not re-logging in automatically (status=7)")
	session.closeWithError(dead)
	// A later generic close must not overwrite the root error.
	session.close()
	select {
	case err := <-result:
		if !errors.Is(err, dead) {
			t.Fatalf("waiter error = %v, want %v", err, dead)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("waiter did not return")
	}
	if err := session.send(protocol.CmdSymbols, nil); !errors.Is(err, dead) {
		t.Fatalf("send error = %v, want %v", err, dead)
	}
}

func TestDispatchCmd15IsTerminal(t *testing.T) {
	d := &DirectSession{session: newMT5Session(Endpoint{}, nil)}
	var events []string
	d.handler = func(eventType string, payload any) { events = append(events, eventType) }
	d.dispatch(&protocol.Frame{Cmd: protocol.CmdLoginStatus, Status: 0, Payload: []byte{7, 0, 0, 0}})
	if !errors.Is(d.deadErr, ErrForcedLogout) {
		t.Fatalf("deadErr = %v, want ErrForcedLogout", d.deadErr)
	}
	if len(events) != 1 || events[0] != "session_dead" {
		t.Fatalf("events = %v", events)
	}
	if err := d.Start(context.Background()); !errors.Is(err, ErrForcedLogout) {
		t.Fatalf("Start after Cmd15 = %v, want terminal error without re-login", err)
	}
	if err := d.reconnect(context.Background()); !errors.Is(err, ErrForcedLogout) {
		t.Fatalf("reconnect after Cmd15 = %v, want terminal error", err)
	}
}

func TestOnCloseDuringStartDoesNotSpawnReconnect(t *testing.T) {
	d := &DirectSession{starting: true}
	session := newMT5Session(Endpoint{}, nil)
	d.session = session
	d.wireOnClose(session)
	var events []string
	d.handler = func(eventType string, payload any) { events = append(events, eventType) }
	session.onClose(errors.New("boom"))
	time.Sleep(50 * time.Millisecond)
	if d.session != session {
		t.Fatal("reconnect replaced session during initial Start")
	}
	if len(events) != 1 || events[0] != "connection_error" {
		t.Fatalf("events = %v", events)
	}
}

func TestDispatchCmd15ZeroStateIsHealthyLoginStatus(t *testing.T) {
	d := &DirectSession{session: newMT5Session(Endpoint{}, nil)}
	var events []string
	d.handler = func(eventType string, payload any) { events = append(events, eventType) }
	d.dispatch(&protocol.Frame{Cmd: protocol.CmdLoginStatus, Status: 0, Payload: []byte{0, 0, 0, 0}})
	if d.deadErr != nil || d.closing {
		t.Fatalf("healthy Cmd15 marked dead: deadErr=%v closing=%v", d.deadErr, d.closing)
	}
	if len(events) != 1 || events[0] != "login_status" {
		t.Fatalf("events = %v", events)
	}
}
