package broker

import (
	"context"
	"errors"

	"github.com/mt-use/mtused/internal/protocol"
)

// ErrForcedLogout is terminal: Cmd15 means the server killed this
// session. Callers must preserve it and must not retry/re-login.
var ErrForcedLogout = errors.New("forced logout by server (cmd 15); not re-logging in automatically")

type Snapshot struct {
	Account   *protocol.Account        `json:"account"`
	Positions []any                    `json:"positions"`
	Orders    []any                    `json:"orders"`
	Quotes    map[string]protocol.Tick `json:"quotes"`
}

type OrderRequest struct {
	Type        string  `json:"type"`
	PendingType string  `json:"pending_type"`
	Symbol      string  `json:"symbol"`
	Volume      float64 `json:"volume"`
	Price       float64 `json:"price"`
	SL          float64 `json:"sl"`
	TP          float64 `json:"tp"`
	Deviation   uint32  `json:"deviation"`
	Comment     string  `json:"comment"`
}

type DataQuality struct {
	Symbol       string  `json:"symbol"`
	OK           bool    `json:"ok"`
	QuoteBid     float64 `json:"quote_bid"`
	QuoteAsk     float64 `json:"quote_ask"`
	M1Close      float64 `json:"m1_close"`
	M5Close      float64 `json:"m5_close"`
	M1Diff       float64 `json:"m1_diff"`
	M5Diff       float64 `json:"m5_diff"`
	Threshold    float64 `json:"threshold"`
	Reason       string  `json:"reason,omitempty"`
	ServerOffset int64   `json:"server_offset_seconds"`
}
type EventHandler func(eventType string, payload any)

// Session is owned by the daemon. Implementations must keep one broker
// connection alive and serialize broker requests that cannot be correlated.
type Session interface {
	Start(context.Context) error
	SetEventHandler(EventHandler)
	Snapshot(context.Context) (Snapshot, error)
	Quote(context.Context, string) (protocol.Tick, error)
	Candles(context.Context, string, string, int) ([]protocol.Candle, error)
	DataQuality(context.Context, string) (DataQuality, error)
	SymbolInfo(context.Context, string) (protocol.SymbolInfo, error)
	PlaceOrder(context.Context, OrderRequest) (*protocol.TradeResult, error)
	ClosePosition(context.Context, int64, float64) (*protocol.TradeResult, error)
	ModifyPosition(context.Context, int64, float64, float64) (*protocol.TradeResult, error)
	ModifyOrder(context.Context, int64, float64, float64, float64) (*protocol.TradeResult, error)
	CancelOrder(context.Context, int64) (*protocol.TradeResult, error)
	Close() error
}
