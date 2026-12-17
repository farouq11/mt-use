package broker

import (
	"context"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/mt-use/mtused/internal/protocol"
)

type DirectSession struct {
	mu            sync.Mutex
	endpoint      Endpoint
	session       *mt5Session
	login         uint64
	account       *protocol.Account
	symbols       []protocol.Symbol
	symbolMap     map[string]protocol.Symbol
	taMap         map[uint32]protocol.Symbol
	quotes        map[string]protocol.Tick
	positions     []protocol.Position
	orders        []protocol.Order
	symbolInfos   map[string]protocol.SymbolInfo
	token         []byte
	um            uint64
	deviceID      []byte
	cookie        string
	handler       EventHandler
	initSent      bool
	stopHeartbeat chan struct{}
	serverOffset  int64
	reconnectMu   sync.Mutex
	reconnecting  bool
	starting      bool
	deadErr       error
	bookSeeded    bool
	closing       bool
}

func timeframeValue(name string) (uint16, int, error) {
	values := map[string]struct {
		value   uint16
		seconds int
	}{
		"M1": {1, 60}, "M2": {2, 120}, "M3": {3, 180}, "M4": {4, 240},
		"M5": {5, 300}, "M6": {6, 360}, "M10": {10, 600}, "M12": {12, 720},
		"M15": {15, 900}, "M20": {20, 1200}, "M30": {30, 1800},
		"H1": {16385, 3600}, "H2": {16386, 7200}, "H3": {16387, 10800},
		"H4": {16388, 14400}, "H6": {16390, 21600}, "H8": {16392, 28800},
		"H12": {16396, 43200}, "D1": {16408, 86400}, "W1": {32769, 604800},
		"MN1": {49153, 2592000},
	}
	item, ok := values[name]
	if !ok {
		return 0, 0, fmt.Errorf("unknown timeframe: %s", name)
	}
	return item.value, item.seconds, nil
}

func (d *DirectSession) Start(ctx context.Context) error {
	d.reconnectMu.Lock()
	if d.deadErr != nil {
		err := d.deadErr
		d.reconnectMu.Unlock()
		return err
	}
	if d.starting || d.reconnecting {
		d.reconnectMu.Unlock()
		return errors.New("MT5 session start already in progress")
	}
	d.starting = true
	d.closing = false
	d.reconnectMu.Unlock()
	defer func() {
		d.reconnectMu.Lock()
		d.starting = false
		d.reconnectMu.Unlock()
	}()
	login, err := strconv.ParseUint(os.Getenv("MT5_LOGIN"), 10, 64)
	if err != nil || login == 0 {
		return errors.New("MT5_LOGIN is required")
	}
	d.login = login
	// Pin the broker host from the persisted session when one exists: a
	// token minted on one announced host may be rejected on another, and
	// a rejection forces the one password login we exist to avoid. The
	// supervisors also pin MT5_HOST; this covers runs without it.
	preferredHost := ""
	if server := os.Getenv("MT5_SERVER"); server != "" {
		if state, serr := loadPersistedSession(login, server); serr == nil && state != nil {
			preferredHost = state.Host
		}
	}
	endpoint, err := resolveEndpoint(ctx, preferredHost)
	if err != nil {
		return err
	}
	d.endpoint = endpoint
	d.quotes = map[string]protocol.Tick{}
	// Resume identity first, like a human terminal: persisted session
	// (token + cookie + device) wins, then the standalone device-ID file,
	// and a new device identity is created only when neither exists.
	state, err := loadPersistedSession(login, endpoint.Server)
	if err != nil {
		return err
	}
	if state != nil {
		if id, ok := state.deviceIDBytes(); ok {
			d.deviceID = id
			_ = ensureDeviceIDFile(login, endpoint.Server, id)
		}
		if token, ok := state.tokenBytes(); ok {
			d.token = token
			d.um = state.UM
		}
		d.cookie = state.Cookie
	}
	if len(d.deviceID) != 16 {
		deviceID, err := loadOrCreateDeviceID(login, endpoint.Server)
		if err != nil {
			return err
		}
		d.deviceID = deviceID
	}
	d.session = newMT5Session(endpoint, d.dispatch)
	d.initSent = false
	d.wireOnClose(d.session)
	d.session.cookie = d.cookie
	// A failed Start must not leak a half-open session: the daemon
	// retries Start in-process, and a leaked connected session would
	// mean a second broker connection (and login) beside the retry.
	fail := func(err error) error {
		d.reconnectMu.Lock()
		deadErr := d.deadErr
		d.reconnectMu.Unlock()
		if deadErr != nil {
			err = deadErr
		}
		if d.session != nil {
			d.session.closeWithError(err)
			d.session = nil
		}
		return err
	}
	if err := d.session.connect(ctx); err != nil {
		return fail(err)
	}
	d.cookie = d.session.cookie
	if usableToken(d.token) {
		// Keep the possibly-rotated wt_dtoken paired with the stored
		// token even if authentication then fails on transport.
		d.persistSession()
	}
	if err := d.authenticate(ctx); err != nil {
		return fail(err)
	}
	d.symbolInfos = map[string]protocol.SymbolInfo{}
	if err := d.refreshSymbols(ctx); err != nil {
		return fail(err)
	}
	if err := d.detectServerOffset(ctx); err != nil {
		return fail(err)
	}
	if _, err := d.Snapshot(ctx); err != nil {
		return fail(err)
	}
	d.startHeartbeat()
	return nil
}

// wireOnClose reconnects only for the live session and never after an
// intentional Close: closing the old socket during reconnect/shutdown
// must not spawn another login.
func (d *DirectSession) wireOnClose(session *mt5Session) {
	session.onClose = func(err error) {
		d.reconnectMu.Lock()
		blocked := d.closing || d.starting || d.deadErr != nil
		d.reconnectMu.Unlock()
		if blocked || d.session != session {
			// During initial Start, bootstrap owns recovery: spawning
			// reconnect here raced Start, created a second connection/
			// login, and could trigger Cmd15. Start returns the root
			// error and the daemon decides whether a retry is allowed.
			if !d.closing && d.session == session {
				d.emit("connection_error", map[string]any{"error": err.Error(), "phase": "start"})
			}
			return
		}
		d.emit("connection_error", map[string]any{"error": err.Error()})
		go func() { _ = d.reconnect(context.Background()) }()
	}
}

func (d *DirectSession) persistSession() {
	if d.login == 0 || len(d.deviceID) != 16 {
		return
	}
	state := &persistedSession{
		Server:   d.endpoint.Server,
		Login:    d.login,
		Host:     d.endpoint.Host,
		DeviceID: hex.EncodeToString(d.deviceID),
		UM:       d.um,
		Cookie:   d.cookie,
	}
	if usableToken(d.token) {
		state.Token = hex.EncodeToString(d.token)
	}
	if err := savePersistedSession(state); err != nil {
		d.emit("session_persist_failed", map[string]any{"error": err.Error()})
		return
	}
	_ = ensureDeviceIDFile(d.login, d.endpoint.Server, d.deviceID)
}

// acceptLoginFrame stores the rotated token/um/cookie the server returns
// and persists them immediately, so the next process start resumes this
// session instead of logging in with the password again.
func (d *DirectSession) acceptLoginFrame(frame *protocol.Frame) {
	if frame != nil && len(frame.Payload) >= 160 && usableToken(frame.Payload[:160]) {
		d.token = append([]byte(nil), frame.Payload[:160]...)
	}
	if frame != nil && len(frame.Payload) >= 168 {
		d.um = binary.LittleEndian.Uint64(frame.Payload[160:])
	}
	if d.session != nil {
		d.cookie = d.session.cookie
	}
	d.persistSession()
}

// authenticate resumes with the stored token first. The password is used
// exactly once when there is no token, or when the server explicitly
// rejects the token (expired/revoked). A transport error or timeout is
// NOT a rejection: it must not turn into a fresh password login, because
// the supervisor retry can still resume the same session.
// sendInit mirrors the web terminal's cmd 29 pre-login init, once per
// connection: with the password on a password login, empty on a token
// resume. Best-effort — the server accepts cmd 28 without it, so an
// INIT failure never blocks or reroutes authentication.
func (d *DirectSession) sendInit(ctx context.Context, withPassword bool) {
	if d.initSent {
		return
	}
	d.initSent = true
	password := ""
	if withPassword {
		if loaded, err := loadMT5Password(); err == nil {
			password = loaded
		}
	}
	_, _ = d.session.request(ctx, protocol.CmdInit, protocol.InitPayload(password, d.deviceID), 5*time.Second)
}

func (d *DirectSession) authenticate(ctx context.Context) error {
	d.sendInit(ctx, !usableToken(d.token))
	if usableToken(d.token) {
		payload := protocol.LoginPayload(d.login, "", d.endpoint.Host, d.deviceID, d.token, d.um)
		frame, err := d.session.request(ctx, protocol.CmdLogin, payload, 15*time.Second)
		if err != nil {
			return fmt.Errorf("MT5 session resume failed on transport; password login not attempted: %w", err)
		}
		if frame != nil && frame.Status == 0 {
			d.acceptLoginFrame(frame)
			// Surface how the session authenticated so login churn is
			// provable: "token" = resumed, no new password login on
			// the broker log; "password" = a fresh login happened.
			d.emit("authenticated", map[string]any{"method": "token", "server": d.endpoint.Server})
			return nil
		}
		// Explicit rejection: token is dead. Drop it and fall through to
		// the single password login that mints a new one.
		d.token = nil
		d.um = 0
	}
	password, err := loadMT5Password()
	if err != nil {
		return err
	}
	frame, err := d.session.request(ctx, protocol.CmdLogin, protocol.LoginPayload(d.login, password, d.endpoint.Host, d.deviceID, nil, 0), 15*time.Second)
	if err != nil {
		return err
	}
	if frame == nil || frame.Status != 0 {
		status := -1
		if frame != nil {
			status = int(frame.Status)
		}
		return fmt.Errorf("MT5 direct login failed status=%d", status)
	}
	d.acceptLoginFrame(frame)
	d.emit("authenticated", map[string]any{"method": "password", "server": d.endpoint.Server})
	return nil
}

func (d *DirectSession) SetEventHandler(handler EventHandler) { d.handler = handler }
func (d *DirectSession) emit(eventType string, payload any) {
	if d.handler != nil {
		d.handler(eventType, payload)
	}
}
func (d *DirectSession) startHeartbeat() {
	d.stopHeartbeat = make(chan struct{})
	// 30s is the convergent heartbeat of the reference clients
	// (mt5direct, pymt5) and the Node client; a faster cadence is
	// itself a behavioral fingerprint.
	interval := 30 * time.Second
	if raw := os.Getenv("MT_USE_HEARTBEAT_MS"); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed >= 1000 {
			interval = time.Duration(parsed) * time.Millisecond
		}
	}
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		failures := 0
		for {
			select {
			case <-d.stopHeartbeat:
				return
			case <-ticker.C:
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				_, err := d.session.request(ctx, protocol.CmdPing, nil, 5*time.Second)
				cancel()
				if err == nil {
					failures = 0
					continue
				}
				failures++
				// One missed ping is network weather, not a dead
				// session: reconnecting on the first failure turns
				// every blip into a fresh WSS upgrade and login
				// frame on the broker log. Require two consecutive
				// failures (the mt5direct rule) first.
				if failures >= 2 {
					failures = 0
					if err := d.reconnect(context.Background()); err != nil {
						d.emit("connection_error", map[string]any{"error": err.Error()})
					}
				}
			}
		}
	}()
}
func (d *DirectSession) terminalOr(err error) error {
	d.reconnectMu.Lock()
	defer d.reconnectMu.Unlock()
	if d.deadErr != nil {
		return d.deadErr
	}
	return err
}

func (d *DirectSession) reconnect(ctx context.Context) error {
	d.reconnectMu.Lock()
	if d.deadErr != nil {
		err := d.deadErr
		d.reconnectMu.Unlock()
		return err
	}
	if d.reconnecting || d.starting || d.closing {
		d.reconnectMu.Unlock()
		return nil
	}
	d.reconnecting = true
	d.reconnectMu.Unlock()
	defer func() {
		d.reconnectMu.Lock()
		d.reconnecting = false
		d.reconnectMu.Unlock()
	}()
	if d.session != nil {
		d.session.close()
	}
	d.bookSeeded = false
	d.session = newMT5Session(d.endpoint, d.dispatch)
	d.initSent = false
	d.wireOnClose(d.session)
	d.session.cookie = d.cookie
	if err := d.session.connect(ctx); err != nil {
		return d.terminalOr(err)
	}
	d.cookie = d.session.cookie
	if usableToken(d.token) {
		d.persistSession()
	}
	if err := d.authenticate(ctx); err != nil {
		return d.terminalOr(err)
	}
	if err := d.refreshSymbols(ctx); err != nil {
		return d.terminalOr(err)
	}
	_, err := d.Snapshot(ctx)
	err = d.terminalOr(err)
	if err == nil {
		d.emit("reconnected", map[string]any{"server": d.endpoint.Server})
	}
	return err
}

func (d *DirectSession) dispatch(frame *protocol.Frame) {
	if frame.Cmd == protocol.CmdLoginStatus {
		// Cmd 15 is a login-status push, not automatically a forced
		// logout: Exness sends it during every successful token resume
		// with status=0 and a u32 payload of 0, immediately before the
		// Cmd28 login reply. Treating that as session death (PR #1)
		// closed the socket locally during bootstrap and surfaced only
		// "WSS connection is closed". A zero login state is the healthy
		// notification; a nonzero state is terminal forced logout /
		// session expiry: stop heartbeat and never auto-re-login.
		if len(frame.Payload) >= 4 && binary.LittleEndian.Uint32(frame.Payload[:4]) == 0 {
			d.emit("login_status", map[string]any{"status": frame.Status, "state": 0, "payload_len": len(frame.Payload)})
			return
		}
		deadErr := fmt.Errorf("%w (status=%d)", ErrForcedLogout, frame.Status)
		d.reconnectMu.Lock()
		d.closing = true
		if d.deadErr == nil {
			d.deadErr = deadErr
		} else {
			deadErr = d.deadErr
		}
		d.reconnectMu.Unlock()
		if d.stopHeartbeat != nil {
			close(d.stopHeartbeat)
			d.stopHeartbeat = nil
		}
		payload := map[string]any{"reason": "login_status_push", "status": frame.Status, "error": deadErr.Error(), "payload_len": len(frame.Payload)}
		if len(frame.Payload) >= 4 {
			payload["payload_u32_0"] = binary.LittleEndian.Uint32(frame.Payload[:4])
		}
		if len(frame.Payload) >= 8 {
			payload["payload_u32_1"] = binary.LittleEndian.Uint32(frame.Payload[4:8])
		}
		d.emit("session_dead", payload)
		if d.session != nil {
			d.session.closeWithError(deadErr)
		}
		return
	}
	if frame.Cmd == protocol.CmdTradeTransaction {
		leverage := uint32(0)
		if d.account != nil {
			leverage = d.account.Leverage
		}
		for _, event := range protocol.ParseTradeTransactions(frame.Payload, leverage) {
			if event.Position != nil {
				found := false
				for i := range d.positions {
					if d.positions[i].Ticket == event.Position.Ticket {
						found = true
						if event.PositionRemoved {
							d.positions = append(d.positions[:i], d.positions[i+1:]...)
						} else {
							d.positions[i] = *event.Position
						}
						break
					}
				}
				if !found && !event.PositionRemoved {
					d.positions = append(d.positions, *event.Position)
				}
			}
			if event.Order != nil {
				found := false
				keep := (event.Order.State == 0 || event.Order.State == 1 || event.Order.State == 3) && event.Order.Type >= 2
				for i := range d.orders {
					if d.orders[i].Ticket == event.Order.Ticket {
						found = true
						if keep {
							d.orders[i] = *event.Order
						} else {
							d.orders = append(d.orders[:i], d.orders[i+1:]...)
						}
						break
					}
				}
				if !found && keep {
					d.orders = append(d.orders, *event.Order)
				}
			}
		}
		d.emit("state", map[string]any{"positions": len(d.positions), "orders": len(d.orders)})
		return
	}
	if frame.Cmd != protocol.CmdTick {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	ticks := protocol.ParseTicks(frame.Payload, d.taMap)
	for i, tick := range ticks {
		if previous, ok := d.quotes[tick.Symbol]; ok {
			tick = mergeTick(previous, tick)
			ticks[i] = tick
		}
		d.quotes[tick.Symbol] = tick
		for i := range d.positions {
			if d.positions[i].Symbol != tick.Symbol {
				continue
			}
			if d.positions[i].Type == 0 {
				d.positions[i].PriceCurrent = tick.Bid
				d.positions[i].Profit = (tick.Bid - d.positions[i].PriceOpen) * d.positions[i].Volume * d.positions[i].ContractSize
			} else {
				d.positions[i].PriceCurrent = tick.Ask
				d.positions[i].Profit = (d.positions[i].PriceOpen - tick.Ask) * d.positions[i].Volume * d.positions[i].ContractSize
			}
		}
	}
	d.mu.Unlock()
	for _, tick := range ticks {
		d.emit("tick", map[string]any{"symbol": tick.Symbol, "quote": tick})
	}
	d.mu.Lock()
}

func (d *DirectSession) refreshSymbols(ctx context.Context) error {
	frame, err := d.session.request(ctx, protocol.CmdSymbols, nil, 30*time.Second)
	if err != nil {
		return err
	}
	if frame.Status != 0 {
		return fmt.Errorf("MT5 symbols failed status=%d", frame.Status)
	}
	symbols, err := protocol.ParseSymbols(frame.Payload)
	if err != nil {
		return err
	}
	d.symbols = symbols
	d.symbolMap = map[string]protocol.Symbol{}
	d.taMap = map[uint32]protocol.Symbol{}
	for _, symbol := range symbols {
		d.symbolMap[symbol.Name] = symbol
		d.taMap[symbol.TA] = symbol
	}
	return nil
}

func calcServerOffset(now int64, latestCandleTime int64) int64 {
	currentMinute := now - now%60
	return int64(math.Round(float64(latestCandleTime-currentMinute)/3600.0)) * 3600
}
func (d *DirectSession) detectServerOffset(ctx context.Context) error {
	symbol := "XAUUSD"
	if _, ok := d.symbolMap[symbol]; !ok {
		if len(d.symbols) == 0 {
			return nil
		}
		symbol = d.symbols[0].Name
	}
	now := time.Now().Unix()
	frame, err := d.session.request(ctx, protocol.CmdCandles, protocol.CandlePayload(symbol, 1, uint32(now+1800), uint32(now+14400)), 30*time.Second)
	if err != nil {
		return err
	}
	if frame.Status != 0 {
		return fmt.Errorf("MT5 server-time probe failed status=%d", frame.Status)
	}
	candles := protocol.ParseCandles(frame.Payload)
	if len(candles) == 0 {
		d.serverOffset = 0
		return nil
	}
	d.serverOffset = calcServerOffset(now, int64(candles[len(candles)-1].Time))
	return nil
}
func (d *DirectSession) Snapshot(ctx context.Context) (Snapshot, error) {
	accountFrame, err := d.session.request(ctx, protocol.CmdAccount, nil, 10*time.Second)
	if err != nil {
		return Snapshot{}, err
	}
	if accountFrame.Status != 0 {
		return Snapshot{}, fmt.Errorf("MT5 account failed status=%d", accountFrame.Status)
	}
	account := protocol.ParseAccount(accountFrame, d.login)
	if account == nil {
		return Snapshot{}, errors.New("MT5 account record was not returned")
	}
	if account.Server == "" {
		account.Server = d.endpoint.Server
	}
	d.account = account
	if !d.bookSeeded {
		bookFrame, err := d.session.request(ctx, protocol.CmdInitTrading, nil, 10*time.Second)
		if err != nil {
			return Snapshot{}, err
		}
		if bookFrame.Status != 0 {
			return Snapshot{}, fmt.Errorf("MT5 trading snapshot failed status=%d", bookFrame.Status)
		}
		d.positions = protocol.ParsePositions(bookFrame.Payload, account.Leverage)
		d.orders = protocol.ParsePendingOrders(bookFrame.Payload)
		d.bookSeeded = true
	}
	positions := make([]any, len(d.positions))
	for i := range d.positions {
		positions[i] = d.positions[i]
	}
	orders := make([]any, len(d.orders))
	for i := range d.orders {
		orders[i] = d.orders[i]
	}
	d.mu.Lock()
	quotes := make(map[string]protocol.Tick, len(d.quotes))
	for symbol, quote := range d.quotes {
		quotes[symbol] = quote
	}
	d.mu.Unlock()
	return Snapshot{Account: account, Positions: positions, Orders: orders, Quotes: quotes}, nil
}

func (d *DirectSession) Quote(ctx context.Context, symbolName string) (protocol.Tick, error) {
	symbol, ok := d.symbolMap[symbolName]
	if !ok {
		return protocol.Tick{}, fmt.Errorf("unknown symbol: %s", symbolName)
	}
	d.mu.Lock()
	cached, hasCached := d.quotes[symbolName]
	d.mu.Unlock()
	if hasCached && cached.Bid > 0 && cached.Ask > cached.Bid && time.Now().UnixMilli()-cached.ReceivedAt < 2000 {
		return cached, nil
	}
	if err := d.session.send(protocol.CmdSubscribe, protocol.TAPayload([]uint32{symbol.TA})); err != nil {
		return protocol.Tick{}, err
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		d.mu.Lock()
		quote, ok := d.quotes[symbolName]
		d.mu.Unlock()
		if ok && quote.Bid > 0 && quote.Ask > quote.Bid && time.Now().UnixMilli()-quote.ReceivedAt < 1000 {
			return quote, nil
		}
		select {
		case <-ctx.Done():
			return protocol.Tick{}, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
	return protocol.Tick{}, fmt.Errorf("no tick received for %s", symbolName)
}

func (d *DirectSession) Candles(ctx context.Context, symbolName, timeframe string, count int) ([]protocol.Candle, error) {
	if _, ok := d.symbolMap[symbolName]; !ok {
		return nil, fmt.Errorf("unknown symbol: %s", symbolName)
	}
	value, seconds, err := timeframeValue(timeframe)
	if err != nil {
		return nil, err
	}
	to := uint32(time.Now().Unix() + d.serverOffset)
	window := uint32(seconds * count * 3)
	if window < uint32(seconds*10) {
		window = uint32(seconds * 10)
	}
	for attempt := 0; attempt < 5; attempt++ {
		frame, err := d.session.request(ctx, protocol.CmdCandles, protocol.CandlePayload(symbolName, value, to-window, to), 30*time.Second)
		if err != nil {
			return nil, err
		}
		if frame.Status != 0 {
			return nil, fmt.Errorf("MT5 candles failed status=%d", frame.Status)
		}
		candles := protocol.ParseCandles(frame.Payload)
		if len(candles) >= count {
			return candles[len(candles)-count:], nil
		}
		if attempt == 4 {
			return candles, nil
		}
		window *= 4
	}
	return nil, nil
}

func (d *DirectSession) SymbolInfo(ctx context.Context, symbolName string) (protocol.SymbolInfo, error) {
	return d.symbolInfo(ctx, symbolName)
}

func (d *DirectSession) symbolInfo(ctx context.Context, symbolName string) (protocol.SymbolInfo, error) {
	if info, ok := d.symbolInfos[symbolName]; ok {
		return info, nil
	}
	symbol, ok := d.symbolMap[symbolName]
	if !ok {
		return protocol.SymbolInfo{}, fmt.Errorf("unknown symbol: %s", symbolName)
	}
	frame, err := d.session.request(ctx, protocol.CmdResolve, protocol.TAPayload([]uint32{symbol.TA}), 15*time.Second)
	if err != nil {
		return protocol.SymbolInfo{}, err
	}
	if frame.Status != 0 {
		return protocol.SymbolInfo{}, fmt.Errorf("MT5 symbol specifications failed status=%d", frame.Status)
	}
	infos := protocol.ParseSymbolInfos(frame.Payload, []protocol.Symbol{symbol})
	info, ok := infos[symbolName]
	if !ok {
		return protocol.SymbolInfo{}, fmt.Errorf("symbol specification unavailable: %s", symbolName)
	}
	d.symbolInfos[symbolName] = info
	return info, nil
}
func (d *DirectSession) sendTrade(ctx context.Context, request protocol.TradeRequest, digits uint32) (*protocol.TradeResult, error) {
	frame, err := d.session.request(ctx, protocol.CmdTrade, protocol.TradePayload(request, digits), 15*time.Second)
	if err != nil {
		return nil, fmt.Errorf("trade outcome unknown; inspect positions/orders/history before retry: %w", err)
	}
	ack := protocol.ParseTradeAck(frame)
	if ack == nil {
		return nil, fmt.Errorf("trade outcome unknown; empty acknowledgement")
	}
	if ack.Retcode != 0 {
		return ack, nil
	}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		resultFrame, err := d.session.waitFor(ctx, protocol.CmdTradeResult, time.Until(deadline))
		if err != nil {
			break
		}
		if result := protocol.ParseTradeResult(resultFrame.Payload); result != nil {
			return result, nil
		}
	}
	return nil, fmt.Errorf("trade outcome unknown; no final result arrived")
}
func (d *DirectSession) validateTrade(ctx context.Context, symbolName string, volume, sl float64) (protocol.SymbolInfo, error) {
	if d.account == nil {
		if _, err := d.Snapshot(ctx); err != nil {
			return protocol.SymbolInfo{}, err
		}
	}
	if d.account.TradeMode != 0 && os.Getenv("MT_USE_ALLOW_LIVE") != "1" {
		return protocol.SymbolInfo{}, fmt.Errorf("live/non-demo trading is blocked")
	}
	if sl <= 0 {
		return protocol.SymbolInfo{}, fmt.Errorf("stop loss is required")
	}
	info, err := d.symbolInfo(ctx, symbolName)
	if err != nil {
		return info, err
	}
	maxVolume := 1.0
	if raw := os.Getenv("MT_USE_MAX_VOLUME"); raw != "" {
		if parsed, err := strconv.ParseFloat(raw, 64); err == nil {
			maxVolume = parsed
		}
	}
	if volume <= 0 || volume > maxVolume {
		return info, fmt.Errorf("volume outside allowed range")
	}
	if info.VolumeMin > 0 && volume < info.VolumeMin {
		return info, fmt.Errorf("volume below minimum")
	}
	if info.VolumeMax > 0 && volume > info.VolumeMax {
		return info, fmt.Errorf("volume above maximum")
	}
	if info.VolumeStep > 0 {
		steps := volume / info.VolumeStep
		if math.Abs(steps-math.Round(steps)) > 1e-8 {
			return info, fmt.Errorf("volume does not match step")
		}
	}
	return info, nil
}
func fillingForAction(action uint32) uint32 {
	if action == 5 || action == 7 || action == 8 {
		return 2 // ORDER_FILLING_RETURN, required for pending-order actions
	}
	return 0 // ORDER_FILLING_FOK for market deals
}

// cancelTradeRequest echoes the live pending order's identifying fields.
// Sending only action+ticket (type/volume/price zero) makes the trade server
// reject REMOVE with retcode 10023 (ORDER_CHANGED); the Node client already
// backfilled type/volume/price from the existing order, Go did not.
func cancelTradeRequest(order protocol.Order) protocol.TradeRequest {
	return protocol.TradeRequest{
		Action: 8, Symbol: order.Symbol, Volume: order.VolumeCurrent,
		Order: order.Ticket, Type: order.Type, Filling: fillingForAction(8),
		Price: order.PriceOpen, SL: order.SL, TP: order.TP, Comment: order.Comment,
	}
}

// validatePlaceOrderType rejects ambiguous order requests before any
// network call. In particular, a market type ("buy"/"sell") combined with a
// pending_type must never silently degrade into a market deal at the live
// quote: on 2026-12-17 a sell-limit retarget sent as type="sell" +
// pending_type="sell-limit" market-sold at 3672.851 instead of resting at
// 3683.4 and had to be closed immediately at a loss.
func validatePlaceOrderType(order OrderRequest) error {
	if order.PendingType != "" && order.Type != "pending" {
		return fmt.Errorf("pending_type %q requires type \"pending\", got %q: refusing to place a market order", order.PendingType, order.Type)
	}
	if order.Type == "pending" {
		types := map[string]uint32{"buy-limit": 2, "sell-limit": 3, "buy-stop": 4, "sell-stop": 5, "buy-stop-limit": 6, "sell-stop-limit": 7}
		orderType, ok := types[order.PendingType]
		if !ok || order.Price <= 0 {
			return fmt.Errorf("invalid pending order")
		}
		return validatePendingModify(orderType, order.Price, order.SL, order.TP)
	}
	if order.Type != "buy" && order.Type != "sell" {
		return fmt.Errorf("unsupported order type: %s", order.Type)
	}
	return nil
}

func (d *DirectSession) PlaceOrder(ctx context.Context, order OrderRequest) (*protocol.TradeResult, error) {
	if err := validatePlaceOrderType(order); err != nil {
		return nil, err
	}
	info, err := d.validateTrade(ctx, order.Symbol, order.Volume, order.SL)
	if err != nil {
		return nil, err
	}
	quality, err := d.DataQuality(ctx, order.Symbol)
	if err != nil {
		return nil, err
	}
	if !quality.OK {
		return nil, fmt.Errorf("data quality guard blocked order: %s (quote %.2f, M1 %.2f, M5 %.2f)", quality.Reason, quality.QuoteBid, quality.M1Close, quality.M5Close)
	}
	quote, err := d.Quote(ctx, order.Symbol)
	if err != nil {
		return nil, err
	}
	var action, orderType uint32
	price := order.Price
	switch order.Type {
	case "buy":
		action, orderType, price = 3, 0, quote.Ask
		if order.SL >= price || (order.TP > 0 && order.TP <= price) {
			return nil, fmt.Errorf("invalid buy SL/TP")
		}
	case "sell":
		action, orderType, price = 3, 1, quote.Bid
		if order.SL <= price || (order.TP > 0 && order.TP >= price) {
			return nil, fmt.Errorf("invalid sell SL/TP")
		}
	case "pending":
		action = 5
		types := map[string]uint32{"buy-limit": 2, "sell-limit": 3, "buy-stop": 4, "sell-stop": 5, "buy-stop-limit": 6, "sell-stop-limit": 7}
		var ok bool
		orderType, ok = types[order.PendingType]
		if !ok || price <= 0 {
			return nil, fmt.Errorf("invalid pending order")
		}
	default:
		return nil, fmt.Errorf("unsupported order type: %s", order.Type)
	}
	deviation := order.Deviation
	if deviation == 0 {
		deviation = 20
	}
	req := protocol.TradeRequest{Action: action, Symbol: order.Symbol, Volume: order.Volume, Type: orderType, Filling: fillingForAction(action), Price: price, SL: order.SL, TP: order.TP, Deviation: deviation, Comment: order.Comment}
	result, err := d.sendTrade(ctx, req, info.Digits)
	// Some brokers (e.g. FeneFX) reject FOK market deals with
	// UNSUPPORTED_FILLING (10030) and require IOC. The order was not
	// placed, so retrying with IOC is safe.
	if err == nil && result != nil && result.Retcode == 10030 && action == 3 {
		req.Filling = 1 // ORDER_FILLING_IOC
		return d.sendTrade(ctx, req, info.Digits)
	}
	return result, err
}
func quoteCandleQuality(symbol string, quote protocol.Tick, m1, m5 []protocol.Candle) DataQuality {
	threshold := 3.0
	if quote.SpreadPrice*5 > threshold {
		threshold = quote.SpreadPrice * 5
	}
	quality := DataQuality{Symbol: symbol, QuoteBid: quote.Bid, QuoteAsk: quote.Ask, Threshold: threshold, OK: true}
	if len(m1) == 0 || len(m5) == 0 {
		quality.OK = false
		quality.Reason = "missing M1/M5 candles"
		return quality
	}
	quality.M1Close = m1[len(m1)-1].Close
	quality.M5Close = m5[len(m5)-1].Close
	quality.M1Diff = math.Abs(quote.Bid - quality.M1Close)
	quality.M5Diff = math.Abs(quote.Bid - quality.M5Close)
	if quality.M1Diff > threshold || quality.M5Diff > threshold {
		quality.OK = false
		quality.Reason = "quote_candle_inconsistent"
	}
	return quality
}
func (d *DirectSession) DataQuality(ctx context.Context, symbol string) (DataQuality, error) {
	quote, err := d.Quote(ctx, symbol)
	if err != nil {
		return DataQuality{}, err
	}
	m1, err := d.Candles(ctx, symbol, "M1", 3)
	if err != nil {
		return DataQuality{}, err
	}
	m5, err := d.Candles(ctx, symbol, "M5", 3)
	if err != nil {
		return DataQuality{}, err
	}
	quality := quoteCandleQuality(symbol, quote, m1, m5)
	quality.ServerOffset = d.serverOffset
	if !quality.OK {
		d.emit("data_quality", quality)
	}
	return quality, nil
}
func (d *DirectSession) ClosePosition(ctx context.Context, ticket int64, volume float64) (*protocol.TradeResult, error) {
	if _, err := d.Snapshot(ctx); err != nil {
		return nil, err
	}
	for _, position := range d.positions {
		if position.Ticket != ticket {
			continue
		}
		if volume <= 0 || volume > position.Volume {
			volume = position.Volume
		}
		quote, err := d.Quote(ctx, position.Symbol)
		if err != nil {
			return nil, err
		}
		orderType, price := uint32(1), quote.Bid
		if position.Type == 1 {
			orderType, price = 0, quote.Ask
		}
		info, err := d.symbolInfo(ctx, position.Symbol)
		if err != nil {
			return nil, err
		}
		req := protocol.TradeRequest{Action: 3, Symbol: position.Symbol, Volume: volume, Type: orderType, Price: price, Deviation: 20, Position: ticket}
		result, err := d.sendTrade(ctx, req, info.Digits)
		if err == nil && result != nil && result.Retcode == 10030 {
			req.Filling = 1 // ORDER_FILLING_IOC fallback (e.g. FeneFX)
			return d.sendTrade(ctx, req, info.Digits)
		}
		return result, err
	}
	return nil, fmt.Errorf("position not found: %d", ticket)
}
func validateModifySLTP(positionType uint32, sl float64, tp float64, bid float64, ask float64) error {
	if positionType == 0 && ((sl > 0 && sl >= bid) || (tp > 0 && tp <= bid)) {
		return fmt.Errorf("invalid buy SL/TP")
	}
	if positionType == 1 && ((sl > 0 && sl <= ask) || (tp > 0 && tp >= ask)) {
		return fmt.Errorf("invalid sell SL/TP")
	}
	return nil
}
func (d *DirectSession) ModifyPosition(ctx context.Context, ticket int64, sl float64, tp float64) (*protocol.TradeResult, error) {
	if _, err := d.Snapshot(ctx); err != nil {
		return nil, err
	}
	for _, position := range d.positions {
		if position.Ticket != ticket {
			continue
		}
		if sl == 0 {
			sl = position.SL
		}
		if tp == 0 {
			tp = position.TP
		}
		quote, err := d.Quote(ctx, position.Symbol)
		if err != nil {
			return nil, err
		}
		if err := validateModifySLTP(position.Type, sl, tp, quote.Bid, quote.Ask); err != nil {
			return nil, err
		}
		info, err := d.symbolInfo(ctx, position.Symbol)
		if err != nil {
			return nil, err
		}
		return d.sendTrade(ctx, protocol.TradeRequest{Action: 6, Symbol: position.Symbol, SL: sl, TP: tp, Position: ticket, Comment: "mt-use modify-sltp"}, info.Digits)
	}
	return nil, fmt.Errorf("position not found: %d", ticket)
}

// modifyOrderTradeRequest echoes the live pending order and applies only
// the requested price/SL/TP changes. The daemon previously had no pending
// modify method, so retargeting an armed limit after its first TP traded
// (2026-12-17 London Sell Limit 3677.2, TP 3670.2 traded before fill)
// would have required a risky cancel/replace near entry.
func modifyOrderTradeRequest(order protocol.Order, price float64, sl float64, tp float64) protocol.TradeRequest {
	if price == 0 {
		price = order.PriceOpen
	}
	if sl == 0 {
		sl = order.SL
	}
	if tp == 0 {
		tp = order.TP
	}
	return protocol.TradeRequest{
		Action: 7, Symbol: order.Symbol, Volume: order.VolumeCurrent,
		Order: order.Ticket, Type: order.Type, Filling: fillingForAction(7),
		Price: price, SL: sl, TP: tp, Comment: order.Comment,
	}
}

func validatePendingModify(orderType uint32, price float64, sl float64, tp float64) error {
	// MT5 pending types: 2 buy-limit, 3 sell-limit, 4 buy-stop, 5 sell-stop,
	// 6 buy-stop-limit, 7 sell-stop-limit.
	buy := orderType == 2 || orderType == 4 || orderType == 6
	sell := orderType == 3 || orderType == 5 || orderType == 7
	if !buy && !sell {
		return fmt.Errorf("unsupported pending order type: %d", orderType)
	}
	if sl <= 0 {
		return fmt.Errorf("pending modify requires a stop loss")
	}
	if buy && (sl >= price || (tp > 0 && tp <= price)) {
		return fmt.Errorf("invalid buy pending SL/TP")
	}
	if sell && (sl <= price || (tp > 0 && tp >= price)) {
		return fmt.Errorf("invalid sell pending SL/TP")
	}
	return nil
}

func (d *DirectSession) ModifyOrder(ctx context.Context, ticket int64, price float64, sl float64, tp float64) (*protocol.TradeResult, error) {
	if _, err := d.Snapshot(ctx); err != nil {
		return nil, err
	}
	for _, order := range d.orders {
		if order.Ticket != ticket {
			continue
		}
		req := modifyOrderTradeRequest(order, price, sl, tp)
		if err := validatePendingModify(order.Type, req.Price, req.SL, req.TP); err != nil {
			return nil, err
		}
		return d.sendTrade(ctx, req, order.Digits)
	}
	return nil, fmt.Errorf("order not found: %d", ticket)
}

func (d *DirectSession) CancelOrder(ctx context.Context, ticket int64) (*protocol.TradeResult, error) {
	if _, err := d.Snapshot(ctx); err != nil {
		return nil, err
	}
	for _, order := range d.orders {
		if order.Ticket == ticket {
			return d.sendTrade(ctx, cancelTradeRequest(order), order.Digits)
		}
	}
	return nil, fmt.Errorf("order not found: %d", ticket)
}

// Close shuts the daemon down WITHOUT a broker logout: the persisted
// token/cookie/device stay valid so the next start resumes the same
// session, exactly like closing a human terminal. Only an explicit
// logout (Node client) deletes the persisted session.
func (d *DirectSession) Close() error {
	d.reconnectMu.Lock()
	d.closing = true
	d.reconnectMu.Unlock()
	d.persistSession()
	if d.stopHeartbeat != nil {
		close(d.stopHeartbeat)
		d.stopHeartbeat = nil
	}
	if d.session != nil {
		d.session.close()
	}
	return nil
}

func mergeTick(previous, next protocol.Tick) protocol.Tick {
	if next.Bid <= 0 {
		next.Bid = previous.Bid
	}
	if next.Ask <= 0 {
		next.Ask = previous.Ask
	}
	if next.Ask >= next.Bid && next.Bid > 0 {
		next.SpreadPrice = math.Round((next.Ask-next.Bid)*math.Pow10(int(next.Digits))) / math.Pow10(int(next.Digits))
		next.Spread = int(math.Round(next.SpreadPrice * math.Pow10(int(next.Digits))))
	}
	return next
}
