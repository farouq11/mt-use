package broker

import (
	"context"
	"time"

	"github.com/mt-use/mtused/internal/protocol"
)

type MockSession struct{}

func (MockSession) Start(context.Context) error { return nil }
func (MockSession) Close() error                { return nil }
func (MockSession) Snapshot(context.Context) (Snapshot, error) {
	quote, _ := MockSession{}.Quote(context.Background(), "XAUUSD")
	return Snapshot{
		Account:   &protocol.Account{Login: 10001, Balance: 6000, Currency: "USD", TradeMode: 0, Leverage: 100, Server: "Mock-Demo"},
		Positions: []any{}, Orders: []any{}, Quotes: map[string]protocol.Tick{"XAUUSD": quote},
	}, nil
}
func (MockSession) Quote(_ context.Context, symbol string) (protocol.Tick, error) {
	now := time.Now()
	return protocol.Tick{Symbol: symbol, TA: 75, Digits: 2, Bid: 3738.50, Ask: 3738.88, Time: now.Unix(), TimeSource: "mock", Spread: 38, SpreadPrice: 0.38, ReceivedAt: now.UnixMilli()}, nil
}
func (MockSession) Candles(_ context.Context, _ string, _ string, count int) ([]protocol.Candle, error) {
	candles := make([]protocol.Candle, count)
	start := int32(time.Now().Unix() - int64(count*900))
	for i := range candles {
		candles[i] = protocol.Candle{Time: start + int32(i*900), Open: 3738, High: 3740, Low: 3736, Close: 3739, TickVolume: 1000}
	}
	return candles, nil
}

func (MockSession) SetEventHandler(EventHandler) {}
func (MockSession) PlaceOrder(_ context.Context, _ OrderRequest) (*protocol.TradeResult, error) {
	return &protocol.TradeResult{Retcode: 10009, Deal: 1, Order: 1, Comment: "mock"}, nil
}
func (MockSession) ClosePosition(_ context.Context, _ int64, _ float64) (*protocol.TradeResult, error) {
	return &protocol.TradeResult{Retcode: 10009, Deal: 2, Comment: "mock"}, nil
}
func (MockSession) ModifyPosition(_ context.Context, ticket int64, _ float64, _ float64) (*protocol.TradeResult, error) {
	return &protocol.TradeResult{Retcode: 10009, Order: ticket, Comment: "mock"}, nil
}
func (MockSession) ModifyOrder(_ context.Context, ticket int64, _ float64, _ float64, _ float64) (*protocol.TradeResult, error) {
	return &protocol.TradeResult{Retcode: 10009, Order: ticket, Comment: "mock"}, nil
}
func (MockSession) CancelOrder(_ context.Context, _ int64) (*protocol.TradeResult, error) {
	return &protocol.TradeResult{Retcode: 10009, Order: 1, Comment: "mock"}, nil
}

func (MockSession) SymbolInfo(_ context.Context, symbol string) (protocol.SymbolInfo, error) {
	if symbol == "XAUUSD" {
		return protocol.SymbolInfo{Name: symbol, Digits: 2, Point: 0.01, ContractSize: 100, TickSize: 0.01, TickValue: 1, VolumeMin: 0.01, VolumeMax: 50, VolumeStep: 0.01}, nil
	}
	return protocol.SymbolInfo{Name: symbol, Digits: 5, Point: 0.00001, ContractSize: 100000, TickSize: 0.00001, TickValue: 1, VolumeMin: 0.01, VolumeMax: 50, VolumeStep: 0.01}, nil
}

func (MockSession) DataQuality(_ context.Context, symbol string) (DataQuality, error) {
	return DataQuality{Symbol: symbol, OK: true, QuoteBid: 3738.50, QuoteAsk: 3738.88, M1Close: 3738.70, M5Close: 3738.65, Threshold: 3}, nil
}
