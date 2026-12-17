package daemon

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"strings"
	"testing"

	"github.com/mt-use/mtused/internal/broker"
	"github.com/mt-use/mtused/internal/protocol"
)

type fakeSession struct{ starts int }

func (f *fakeSession) Start(context.Context) error {
	f.starts++
	return fmt.Errorf("%w (status=7)", broker.ErrForcedLogout)
}
func (f *fakeSession) SetEventHandler(broker.EventHandler) {}
func (f *fakeSession) Snapshot(context.Context) (broker.Snapshot, error) {
	return broker.Snapshot{}, nil
}
func (f *fakeSession) Quote(context.Context, string) (protocol.Tick, error) {
	return protocol.Tick{}, nil
}
func (f *fakeSession) Candles(context.Context, string, string, int) ([]protocol.Candle, error) {
	return nil, nil
}
func (f *fakeSession) DataQuality(context.Context, string) (broker.DataQuality, error) {
	return broker.DataQuality{}, nil
}
func (f *fakeSession) SymbolInfo(context.Context, string) (protocol.SymbolInfo, error) {
	return protocol.SymbolInfo{}, nil
}
func (f *fakeSession) PlaceOrder(context.Context, broker.OrderRequest) (*protocol.TradeResult, error) {
	return nil, nil
}
func (f *fakeSession) ClosePosition(context.Context, int64, float64) (*protocol.TradeResult, error) {
	return nil, nil
}
func (f *fakeSession) ModifyPosition(context.Context, int64, float64, float64) (*protocol.TradeResult, error) {
	return nil, nil
}
func (f *fakeSession) ModifyOrder(context.Context, int64, float64, float64, float64) (*protocol.TradeResult, error) {
	return nil, nil
}
func (f *fakeSession) CancelOrder(context.Context, int64) (*protocol.TradeResult, error) {
	return nil, nil
}
func (f *fakeSession) Close() error { return nil }

func TestSessionLoopDoesNotRetryAfterCmd15AndLogsEvent(t *testing.T) {
	var out bytes.Buffer
	oldWriter, oldFlags := log.Writer(), log.Flags()
	log.SetOutput(&out)
	log.SetFlags(0)
	defer func() { log.SetOutput(oldWriter); log.SetFlags(oldFlags) }()

	fake := &fakeSession{}
	d := &Daemon{Session: fake, clients: map[*client]bool{}}
	d.sessionLoop(context.Background()) // must return, not retry
	if fake.starts != 1 {
		t.Fatalf("starts = %d, want exactly 1 (no re-login after Cmd15)", fake.starts)
	}
	health := d.health()
	if health["session_up"] != false || !strings.Contains(health["session_error"].(string), "cmd 15") {
		t.Fatalf("health = %v", health)
	}
	if !strings.Contains(out.String(), `"event":"session_dead"`) {
		t.Fatalf("session_dead not persisted to daemon log: %q", out.String())
	}
}

func TestParseTimeframeParamAcceptsNameAndNumericCode(t *testing.T) {
	cases := map[any]string{nil: "M15", "": "M15", "M1": "M1", float64(1): "M1", float64(5): "M5", float64(16388): "H4"}
	for raw, want := range cases {
		got, err := parseTimeframeParam(raw)
		if err != nil || got != want {
			t.Fatalf("parseTimeframeParam(%v) = %q, %v; want %q", raw, got, err, want)
		}
	}
	if _, err := parseTimeframeParam(float64(999)); err == nil {
		t.Fatal("unknown numeric timeframe code was accepted")
	}
	if _, err := parseTimeframeParam(true); err == nil {
		t.Fatal("non-string timeframe was accepted")
	}
}
