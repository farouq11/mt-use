package daemon

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/mt-use/mtused/internal/broker"
)

type Request struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params map[string]any  `json:"params"`
}

type client struct {
	conn net.Conn
	mu   sync.Mutex
	subs map[string]bool
}

func (c *client) send(value any) error {
	body, err := json.Marshal(value)
	if err != nil {
		return err
	}
	frame := make([]byte, 4+len(body))
	binary.BigEndian.PutUint32(frame, uint32(len(body)))
	copy(frame[4:], body)
	c.mu.Lock()
	defer c.mu.Unlock()
	_, err = c.conn.Write(frame)
	return err
}

type Daemon struct {
	SocketPath string
	Session    broker.Session
	Mock       bool

	listener    net.Listener
	started     time.Time
	seq         uint64
	mu          sync.Mutex
	clients     map[*client]bool
	snapshot    broker.Snapshot
	idempotency map[string]any
	sessionUp   bool
	sessionErr  string
	authMethod  string
}

func (d *Daemon) Start(ctx context.Context) error {
	if d.Session == nil {
		return errors.New("broker session is required")
	}
	d.idempotency = map[string]any{}
	d.Session.SetEventHandler(d.broadcast)
	// The broker session starts in a retry loop, not as a fatal gate:
	// exiting on a transient transport failure made the supervisor
	// restart the whole process, and every restart is a fresh WSS
	// upgrade and login attempt on the broker log. One process now
	// retries the session with backoff while the socket stays up and
	// health reports the session state.
	go d.sessionLoop(ctx)
	if err := os.MkdirAll(filepath.Dir(d.SocketPath), 0o700); err != nil {
		return err
	}
	_ = os.Remove(d.SocketPath)
	listener, err := net.Listen("unix", d.SocketPath)
	if err != nil {
		return err
	}
	d.listener = listener
	d.clients = map[*client]bool{}
	d.started = time.Now()
	if err := os.Chmod(d.SocketPath, 0o600); err != nil {
		return err
	}
	go d.acceptLoop(ctx)
	go d.refreshLoop(ctx)
	return nil
}

func (d *Daemon) sessionLoop(ctx context.Context) {
	delay := 3 * time.Second
	for {
		err := d.Session.Start(ctx)
		if err == nil {
			d.mu.Lock()
			d.sessionUp = true
			d.sessionErr = ""
			d.mu.Unlock()
			if snapshot, serr := d.Session.Snapshot(ctx); serr == nil {
				d.mu.Lock()
				d.snapshot = snapshot
				d.mu.Unlock()
			}
			d.broadcast("session_up", map[string]any{})
			return
		}
		d.mu.Lock()
		d.sessionUp = false
		d.sessionErr = err.Error()
		d.mu.Unlock()
		if errors.Is(err, broker.ErrForcedLogout) {
			// Cmd15 is terminal. Retrying Start here was a fresh login
			// after a forced logout; keep socket/health up for diagnosis
			// but never re-login automatically.
			d.broadcast("session_dead", map[string]any{"error": err.Error(), "retry": false})
			return
		}
		d.broadcast("session_start_failed", map[string]any{"error": err.Error(), "retry_in_seconds": int(delay.Seconds())})
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		if delay < 60*time.Second {
			delay *= 2
		}
	}
}

func (d *Daemon) sessionReady() (bool, string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.sessionUp, d.sessionErr
}

func (d *Daemon) broadcast(eventType string, payload any) {
	// Persist lifecycle events to the daemon log. Previously they only
	// went to subscribed socket clients, so post-mortems saw just
	// daemon_started and the root session/connection error was lost.
	// Tick/state traffic is deliberately excluded.
	switch eventType {
	case "authenticated", "login_status", "session_up", "session_dead", "session_start_failed", "connection_error", "reconnected", "session_persist_failed":
		if body, err := json.Marshal(map[string]any{"event": eventType, "time": time.Now().UnixMilli(), "payload": payload}); err == nil {
			log.Print(string(body))
		}
	}
	d.mu.Lock()
	if eventType == "session_dead" {
		d.sessionUp = false
		d.sessionErr = broker.ErrForcedLogout.Error()
		if payloadMap, ok := payload.(map[string]any); ok {
			if msg, ok := payloadMap["error"].(string); ok && msg != "" {
				d.sessionErr = msg
			}
		}
	}
	if eventType == "authenticated" {
		if payloadMap, ok := payload.(map[string]any); ok {
			if method, ok := payloadMap["method"].(string); ok {
				d.authMethod = method
			}
		}
	}
	d.seq++
	event := map[string]any{"event": eventType, "seq": d.seq, "time": time.Now().UnixMilli(), "payload": payload}
	clients := make([]*client, 0, len(d.clients))
	for c := range d.clients {
		if c.subs[eventType] || c.subs["*"] {
			clients = append(clients, c)
		}
	}
	d.mu.Unlock()
	for _, c := range clients {
		_ = c.send(event)
	}
}
func (d *Daemon) refreshLoop(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if up, _ := d.sessionReady(); !up {
				continue
			}
			snapshot, err := d.Session.Snapshot(ctx)
			if err == nil {
				d.snapshot = snapshot
				d.broadcast("state", map[string]any{"account": snapshot.Account, "positions": snapshot.Positions, "orders": snapshot.Orders, "quotes": snapshot.Quotes})
			}
		}
	}
}
func (d *Daemon) Close() error {
	if d.listener != nil {
		_ = d.listener.Close()
	}
	d.mu.Lock()
	for c := range d.clients {
		_ = c.conn.Close()
	}
	d.mu.Unlock()
	_ = os.Remove(d.SocketPath)
	if d.Session != nil {
		return d.Session.Close()
	}
	return nil
}

func (d *Daemon) acceptLoop(ctx context.Context) {
	for {
		conn, err := d.listener.Accept()
		if err != nil {
			return
		}
		c := &client{conn: conn, subs: map[string]bool{}}
		d.mu.Lock()
		d.clients[c] = true
		d.mu.Unlock()
		go d.serve(ctx, c)
	}
}

func readFrame(reader io.Reader) ([]byte, error) {
	header := make([]byte, 4)
	if _, err := io.ReadFull(reader, header); err != nil {
		return nil, err
	}
	length := binary.BigEndian.Uint32(header)
	if length > 8*1024*1024 {
		return nil, fmt.Errorf("frame too large: %d", length)
	}
	body := make([]byte, length)
	_, err := io.ReadFull(reader, body)
	return body, err
}

func (d *Daemon) health() map[string]any {
	d.mu.Lock()
	clients := len(d.clients)
	sessionUp, sessionErr, authMethod := d.sessionUp, d.sessionErr, d.authMethod
	d.mu.Unlock()
	return map[string]any{
		"ok": true, "daemon": "mt-used", "implementation": "go", "phase": 2,
		"transport": "unix-socket-length-prefixed-json", "mock": d.Mock,
		"socket": d.SocketPath, "started_at": d.started.UnixMilli(),
		"uptime_ms": time.Since(d.started).Milliseconds(), "clients": clients, "seq": d.seq,
		"session_up": sessionUp, "session_error": sessionErr, "auth_method": authMethod,
	}
}

// parseTimeframeParam accepts a timeframe name ("M1") or the numeric MT5
// code (1) that the Node client normalizes to. Anything else is an error:
// silently defaulting to M15 returned wrong-timeframe candles to callers
// that asked for M1/M5 (found 2026-12-17 via the CLI candles path).
func parseTimeframeParam(raw any) (string, error) {
	switch value := raw.(type) {
	case nil:
		return "M15", nil
	case string:
		if value == "" {
			return "M15", nil
		}
		return value, nil
	case float64:
		names := map[float64]string{
			1: "M1", 2: "M2", 3: "M3", 4: "M4", 5: "M5", 6: "M6",
			10: "M10", 12: "M12", 15: "M15", 20: "M20", 30: "M30",
			16385: "H1", 16386: "H2", 16387: "H3", 16388: "H4",
			16390: "H6", 16392: "H8", 16396: "H12",
			16408: "D1", 32769: "W1", 49153: "MN1",
		}
		if name, ok := names[value]; ok {
			return name, nil
		}
		return "", fmt.Errorf("unknown timeframe code: %v", value)
	default:
		return "", fmt.Errorf("unknown timeframe: %v", raw)
	}
}

func (d *Daemon) handle(ctx context.Context, c *client, req Request) (any, error) {
	if req.Method != "health" && req.Method != "subscribe" {
		if up, sessionErr := d.sessionReady(); !up {
			return nil, fmt.Errorf("broker session is not up yet: %s", sessionErr)
		}
	}
	switch req.Method {
	case "health":
		return d.health(), nil
	case "snapshot":
		refresh, _ := req.Params["refresh"].(bool)
		if refresh || d.snapshot.Account == nil {
			snapshot, err := d.Session.Snapshot(ctx)
			if err != nil {
				return nil, err
			}
			d.snapshot = snapshot
		}
		return map[string]any{"health": d.health(), "account": d.snapshot.Account, "positions": d.snapshot.Positions, "orders": d.snapshot.Orders, "quotes": d.snapshot.Quotes, "cached": !refresh}, nil
	case "quote.get":
		symbol, _ := req.Params["symbol"].(string)
		if symbol == "" {
			symbol = "XAUUSD"
		}
		return d.Session.Quote(ctx, symbol)
	case "candles.get":
		symbol, _ := req.Params["symbol"].(string)
		timeframe, err := parseTimeframeParam(req.Params["timeframe"])
		if err != nil {
			return nil, err
		}
		countFloat, _ := req.Params["count"].(float64)
		if symbol == "" {
			symbol = "XAUUSD"
		}
		count := int(countFloat)
		if count <= 0 {
			count = 100
		}
		candles, err := d.Session.Candles(ctx, symbol, timeframe, count)
		return map[string]any{"candles": candles, "received_at": time.Now().UnixMilli(), "age_ms": 0, "cached": false}, err
	case "symbol.info":
		symbol, _ := req.Params["symbol"].(string)
		if symbol == "" {
			symbol = "XAUUSD"
		}
		return d.Session.SymbolInfo(ctx, symbol)
	case "data_quality":
		symbol, _ := req.Params["symbol"].(string)
		if symbol == "" {
			symbol = "XAUUSD"
		}
		return d.Session.DataQuality(ctx, symbol)
	case "subscribe":
		topics, _ := req.Params["topics"].([]any)
		if len(topics) == 0 {
			c.subs["*"] = true
		}
		for _, topic := range topics {
			if name, ok := topic.(string); ok {
				c.subs[name] = true
			}
		}
		subscribed := make([]string, 0, len(c.subs))
		for topic := range c.subs {
			subscribed = append(subscribed, topic)
		}
		return map[string]any{"subscribed": subscribed}, nil
	case "order.place":
		confirm, _ := req.Params["confirm"].(bool)
		allow, _ := req.Params["allow_trading"].(bool)
		key, _ := req.Params["idempotency_key"].(string)
		if !confirm || !allow || key == "" {
			return nil, fmt.Errorf("daemon trading requires confirm, allow_trading and idempotency_key")
		}
		d.mu.Lock()
		if previous, ok := d.idempotency[key]; ok {
			d.mu.Unlock()
			return previous, nil
		}
		d.mu.Unlock()
		order := broker.OrderRequest{
			Type: stringParam(req.Params, "type"), PendingType: stringParam(req.Params, "pending_type"),
			Symbol: stringParam(req.Params, "symbol"), Volume: floatParam(req.Params, "volume"),
			Price: floatParam(req.Params, "price"), SL: floatParam(req.Params, "sl"), TP: floatParam(req.Params, "tp"),
			Deviation: uint32(floatParam(req.Params, "deviation")), Comment: stringParam(req.Params, "comment"),
		}
		if order.Symbol == "" {
			order.Symbol = "XAUUSD"
		}
		result, err := d.Session.PlaceOrder(ctx, order)
		if err == nil {
			d.mu.Lock()
			d.idempotency[key] = result
			d.mu.Unlock()
			_, _ = d.Session.Snapshot(ctx)
		}
		return result, err
	case "position.close":
		confirm, _ := req.Params["confirm"].(bool)
		allow, _ := req.Params["allow_trading"].(bool)
		if !confirm || !allow {
			return nil, fmt.Errorf("daemon trading requires confirm and allow_trading")
		}
		return d.Session.ClosePosition(ctx, int64(floatParam(req.Params, "ticket")), floatParam(req.Params, "volume"))
	case "position.modify":
		confirm, _ := req.Params["confirm"].(bool)
		allow, _ := req.Params["allow_trading"].(bool)
		if !confirm || !allow {
			return nil, fmt.Errorf("daemon trading requires confirm and allow_trading")
		}
		return d.Session.ModifyPosition(ctx, int64(floatParam(req.Params, "ticket")), floatParam(req.Params, "sl"), floatParam(req.Params, "tp"))
	case "order.modify":
		confirm, _ := req.Params["confirm"].(bool)
		allow, _ := req.Params["allow_trading"].(bool)
		if !confirm || !allow {
			return nil, fmt.Errorf("daemon trading requires confirm and allow_trading")
		}
		return d.Session.ModifyOrder(ctx, int64(floatParam(req.Params, "ticket")), floatParam(req.Params, "price"), floatParam(req.Params, "sl"), floatParam(req.Params, "tp"))
	case "order.cancel":
		confirm, _ := req.Params["confirm"].(bool)
		allow, _ := req.Params["allow_trading"].(bool)
		if !confirm || !allow {
			return nil, fmt.Errorf("daemon trading requires confirm and allow_trading")
		}
		return d.Session.CancelOrder(ctx, int64(floatParam(req.Params, "ticket")))
	default:
		return nil, fmt.Errorf("unsupported daemon method: %s", req.Method)
	}
}

func (d *Daemon) serve(ctx context.Context, c *client) {
	defer func() {
		d.mu.Lock()
		delete(d.clients, c)
		d.mu.Unlock()
		_ = c.conn.Close()
	}()
	reader := bufio.NewReader(c.conn)
	for {
		body, err := readFrame(reader)
		if err != nil {
			return
		}
		var req Request
		if err := json.Unmarshal(body, &req); err != nil {
			_ = c.send(map[string]any{"id": nil, "ok": false, "error": map[string]any{"code": "BAD_FRAME", "message": err.Error()}})
			continue
		}
		result, err := d.handle(ctx, c, req)
		if err != nil {
			_ = c.send(map[string]any{"id": req.ID, "ok": false, "error": map[string]any{"code": "ERROR", "message": err.Error()}})
			continue
		}
		_ = c.send(map[string]any{"id": req.ID, "ok": true, "result": result})
	}
}

func stringParam(params map[string]any, name string) string {
	value, _ := params[name].(string)
	return value
}
func floatParam(params map[string]any, name string) float64 {
	value, _ := params[name].(float64)
	return value
}
