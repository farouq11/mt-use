package broker

import (
	"testing"

	"github.com/mt-use/mtused/internal/protocol"
)

func TestModifyOrderTradeRequestRetargetsSellLimit(t *testing.T) {
	order := protocol.Order{Ticket: 2455736647, Symbol: "XAUUSDm", Type: 3, VolumeCurrent: 0.01, PriceOpen: 3677.2, SL: 3679.2, TP: 3670.2, Comment: ""}
	req := modifyOrderTradeRequest(order, 0, 0, 3667.706)
	if req.Action != 7 || req.Order != order.Ticket || req.Type != 3 || req.Volume != 0.01 || req.Price != 3677.2 || req.SL != 3679.2 || req.TP != 3667.706 || req.Filling != 2 || req.Comment != "" {
		t.Fatalf("unexpected modify request: %+v", req)
	}
	if err := validatePendingModify(order.Type, req.Price, req.SL, req.TP); err != nil {
		t.Fatalf("valid sell-limit retarget rejected: %v", err)
	}
	if err := validatePendingModify(order.Type, req.Price, 3676.0, req.TP); err == nil {
		t.Fatal("sell-limit SL below entry must be rejected")
	}
}
