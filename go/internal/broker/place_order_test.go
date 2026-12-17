package broker

import "testing"

// Regression for 2026-12-17: a sell-limit retarget sent as
// type="sell" + pending_type="sell-limit" (price 3683.4, SL 3687.4,
// TP 3670.045) silently became a market sell at 3672.851. Ambiguous
// requests must be rejected before any trade is sent.
func TestValidatePlaceOrderTypeRejectsMarketTypeWithPendingType(t *testing.T) {
	err := validatePlaceOrderType(OrderRequest{
		Type: "sell", PendingType: "sell-limit", Symbol: "XAUUSDm",
		Volume: 0.01, Price: 3683.4, SL: 3687.4, TP: 3670.045,
	})
	if err == nil {
		t.Fatal("type=sell with pending_type=sell-limit must be rejected, not market-sold")
	}
	err = validatePlaceOrderType(OrderRequest{
		Type: "buy", PendingType: "buy-limit", Symbol: "XAUUSDm",
		Volume: 0.01, Price: 3670.0, SL: 3666.0, TP: 3680.0,
	})
	if err == nil {
		t.Fatal("type=buy with pending_type=buy-limit must be rejected, not market-bought")
	}
}

func TestValidatePlaceOrderTypeAcceptsUnambiguousRequests(t *testing.T) {
	valid := []OrderRequest{
		{Type: "sell", Symbol: "XAUUSDm", Volume: 0.01, SL: 3687.4, TP: 3670.045},
		{Type: "buy", Symbol: "XAUUSDm", Volume: 0.01, SL: 3666.0, TP: 3680.0},
		{Type: "pending", PendingType: "sell-limit", Symbol: "XAUUSDm", Volume: 0.01, Price: 3683.4, SL: 3687.4, TP: 3670.045},
		{Type: "pending", PendingType: "buy-limit", Symbol: "XAUUSDm", Volume: 0.01, Price: 3670.0, SL: 3666.0, TP: 3680.0},
	}
	for _, order := range valid {
		if err := validatePlaceOrderType(order); err != nil {
			t.Fatalf("valid request %+v rejected: %v", order, err)
		}
	}
	invalid := []OrderRequest{
		{Type: "pending", Symbol: "XAUUSDm", Volume: 0.01, Price: 3683.4, SL: 3687.4},
		{Type: "pending", PendingType: "sell-limit", Symbol: "XAUUSDm", Volume: 0.01, Price: 3683.4, SL: 3680.0, TP: 3670.045},
		{Type: "pending", PendingType: "sell-limit", Symbol: "XAUUSDm", Volume: 0.01, Price: 0, SL: 3687.4},
		{Type: "limit", Symbol: "XAUUSDm", Volume: 0.01, SL: 3687.4},
	}
	for _, order := range invalid {
		if err := validatePlaceOrderType(order); err == nil {
			t.Fatalf("invalid request %+v accepted", order)
		}
	}
}
