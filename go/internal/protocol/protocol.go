package protocol

import (
	"bytes"
	"compress/zlib"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"time"
	"unicode/utf16"
)

const (
	CmdHello            uint16 = 0
	CmdLogout           uint16 = 2
	CmdAccount          uint16 = 3
	CmdInitTrading      uint16 = 4
	CmdHistory          uint16 = 5
	CmdSubscribe        uint16 = 7
	CmdTick             uint16 = 8
	CmdSymbolTypes      uint16 = 9
	CmdTradeTransaction uint16 = 10
	CmdLoginStatus      uint16 = 15
	CmdCandles          uint16 = 11
	CmdTrade            uint16 = 12
	CmdResolve          uint16 = 18
	CmdTradeResult      uint16 = 19
	CmdLogin            uint16 = 28
	CmdInit             uint16 = 29
	CmdSymbols          uint16 = 34
	CmdPing             uint16 = 51
)

var InitialKey = []byte{
	0x02, 0xde, 0x02, 0xa1, 0xa6, 0x5c, 0xc7, 0x94, 0x68, 0x4f, 0xcb, 0xea, 0x1e, 0xcb, 0x0f, 0xd7,
	0x4a, 0xe6, 0x57, 0xe4, 0x36, 0x62, 0xc1, 0x1e, 0xee, 0x88, 0x5d, 0x2f, 0xd6, 0x4f, 0x49, 0x64,
}

type Cipher struct{ block cipher.Block }

func NewCipher(key []byte) (*Cipher, error) {
	if len(key) != 32 {
		return nil, errors.New("AES-256 key must be 32 bytes")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return &Cipher{block: block}, nil
}

func (c *Cipher) Encrypt(plaintext []byte) []byte {
	pad := aes.BlockSize - len(plaintext)%aes.BlockSize
	padded := make([]byte, len(plaintext)+pad)
	copy(padded, plaintext)
	for i := len(plaintext); i < len(padded); i++ {
		padded[i] = byte(pad)
	}
	out := make([]byte, len(padded))
	cipher.NewCBCEncrypter(c.block, make([]byte, aes.BlockSize)).CryptBlocks(out, padded)
	return out
}

func (c *Cipher) Decrypt(ciphertext []byte) []byte {
	if len(ciphertext) == 0 || len(ciphertext)%aes.BlockSize != 0 {
		return nil
	}
	out := make([]byte, len(ciphertext))
	cipher.NewCBCDecrypter(c.block, make([]byte, aes.BlockSize)).CryptBlocks(out, ciphertext)
	pad := int(out[len(out)-1])
	if pad >= 1 && pad <= aes.BlockSize && pad <= len(out) {
		valid := true
		for _, b := range out[len(out)-pad:] {
			if int(b) != pad {
				valid = false
				break
			}
		}
		if valid {
			out = out[:len(out)-pad]
		}
	}
	return out
}

type Frame struct {
	Cmd     uint16
	Status  byte
	Payload []byte
}

func EncodeFrame(c *Cipher, cmd uint16, payload []byte) ([]byte, error) {
	random := make([]byte, 2)
	if _, err := rand.Read(random); err != nil {
		return nil, err
	}
	return EncodeFrameWithRandom(c, cmd, payload, random), nil
}

func EncodeFrameWithRandom(c *Cipher, cmd uint16, payload, random []byte) []byte {
	inner := make([]byte, 4+len(payload))
	copy(inner, random)
	binary.LittleEndian.PutUint16(inner[2:], cmd)
	copy(inner[4:], payload)
	encrypted := c.Encrypt(inner)
	out := make([]byte, 8+len(encrypted))
	binary.LittleEndian.PutUint32(out, uint32(len(encrypted)))
	binary.LittleEndian.PutUint32(out[4:], 1)
	copy(out[8:], encrypted)
	return out
}

func DecodeFrame(c *Cipher, data []byte) *Frame {
	if len(data) <= 8 {
		return nil
	}
	plain := c.Decrypt(data[8:])
	if len(plain) < 5 {
		return nil
	}
	return &Frame{Cmd: binary.LittleEndian.Uint16(plain[2:]), Status: plain[4], Payload: plain[5:]}
}

func fixedBytes(value []byte, size int) []byte {
	out := make([]byte, size)
	copy(out, value)
	return out
}

func wchar(value string, size int) []byte {
	units := utf16.Encode([]rune(value))
	raw := make([]byte, len(units)*2)
	for i, unit := range units {
		binary.LittleEndian.PutUint16(raw[i*2:], unit)
	}
	return fixedBytes(raw, size)
}

func readWchar(data []byte, offset, size int) string {
	if offset < 0 || offset+size > len(data) {
		return ""
	}
	units := make([]uint16, 0, size/2)
	for i := offset; i+1 < offset+size; i += 2 {
		unit := binary.LittleEndian.Uint16(data[i:])
		if unit == 0 {
			break
		}
		units = append(units, unit)
	}
	return string(utf16.Decode(units))
}

func appendU32(dst []byte, value uint32) []byte {
	var b [4]byte
	binary.LittleEndian.PutUint32(b[:], value)
	return append(dst, b[:]...)
}
func appendU64(dst []byte, value uint64) []byte {
	var b [8]byte
	binary.LittleEndian.PutUint64(b[:], value)
	return append(dst, b[:]...)
}
func appendI64(dst []byte, value int64) []byte { return appendU64(dst, uint64(value)) }
func appendF64(dst []byte, value float64) []byte {
	return appendU64(dst, math.Float64bits(value))
}

func LoginPayload(login uint64, password, host string, deviceID, token []byte, um uint64) []byte {
	var out []byte
	out = appendU32(out, 0)
	out = append(out, wchar(password, 64)...)
	out = append(out, wchar("", 128)...)
	out = append(out, fixedBytes(deviceID, 16)...)
	out = append(out, wchar("", 64)...)
	out = append(out, wchar("", 64)...)
	out = appendU64(out, 0)
	out = append(out, wchar("", 128)...)
	hostLen := len(host)
	if hostLen > 128 {
		hostLen = 128
	}
	out = appendU32(out, uint32(hostLen))
	out = append(out, wchar(host, 256)...)
	out = appendU64(out, login)
	out = append(out, fixedBytes(token, 160)...)
	out = appendU64(out, um)
	out = appendU64(out, 0)
	return out
}

// InitPayload builds the cmd 29 pre-login session init: the login
// payload layout up to the URL field, then a zero u64 where the login
// number would sit. The web terminal sends it after bootstrap and
// before cmd 28.
func InitPayload(password string, deviceID []byte) []byte {
	var out []byte
	out = appendU32(out, 0)
	out = append(out, wchar(password, 64)...)
	out = append(out, wchar("", 128)...)
	out = append(out, fixedBytes(deviceID, 16)...)
	out = append(out, wchar("", 64)...)
	out = append(out, wchar("", 64)...)
	out = appendU64(out, 0)
	out = append(out, wchar("", 128)...)
	out = appendU32(out, 0)
	out = append(out, wchar("", 256)...)
	out = appendU64(out, 0)
	return out
}

func CandlePayload(symbol string, timeframe uint16, from, to uint32) []byte {
	out := wchar(symbol, 64)
	var tail [10]byte
	binary.LittleEndian.PutUint16(tail[0:], timeframe)
	binary.LittleEndian.PutUint32(tail[2:], from)
	binary.LittleEndian.PutUint32(tail[6:], to)
	return append(out, tail[:]...)
}

func TAPayload(values []uint32) []byte {
	out := appendU32(nil, uint32(len(values)))
	for _, value := range values {
		out = appendU32(out, value)
	}
	return out
}

type Account struct {
	Login        uint64  `json:"login"`
	Balance      float64 `json:"balance"`
	Credit       float64 `json:"credit"`
	Currency     string  `json:"currency"`
	AccountType  uint32  `json:"account_type"`
	TradeMode    int     `json:"trade_mode"`
	Leverage     uint32  `json:"leverage"`
	Group        string  `json:"group"`
	ServerID     uint16  `json:"server_id"`
	Server       string  `json:"server"`
	Company      string  `json:"company"`
	StopoutLevel float64 `json:"stopout_level"`
}

func f64(data []byte, offset int) float64 {
	if offset+8 > len(data) {
		return 0
	}
	return math.Float64frombits(binary.LittleEndian.Uint64(data[offset:]))
}
func u32(data []byte, offset int) uint32 {
	if offset+4 > len(data) {
		return 0
	}
	return binary.LittleEndian.Uint32(data[offset:])
}
func i64(data []byte, offset int) int64 {
	if offset+8 > len(data) {
		return 0
	}
	return int64(binary.LittleEndian.Uint64(data[offset:]))
}

func ParseAccount(frame *Frame, login uint64) *Account {
	if frame == nil || frame.Status != 0 || len(frame.Payload) < 89 {
		return nil
	}
	p := frame.Payload
	accountType := uint32(0)
	leverage := uint32(0)
	if len(p) >= 97 {
		accountType = u32(p, 89)
		leverage = u32(p, 93)
	}
	tradeMode := 2
	if accountType == 2 {
		tradeMode = 0
	}
	account := &Account{
		Login: login, Balance: f64(p, 9), Credit: f64(p, 17), Currency: readWchar(p, 25, 64),
		AccountType: accountType, TradeMode: tradeMode, Leverage: leverage,
	}
	if len(p) >= 353 {
		account.Group = readWchar(p, 97, 256)
	}
	if len(p) >= 355 {
		account.ServerID = binary.LittleEndian.Uint16(p[353:])
	}
	if len(p) >= 483 {
		account.Server = readWchar(p, 355, 128)
	}
	if len(p) >= 611 {
		account.Company = readWchar(p, 483, 128)
	}
	if len(p) >= 760 {
		account.StopoutLevel = f64(p, 752)
	}
	return account
}

type Symbol struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Digits      uint32 `json:"digits"`
	TA          uint32 `json:"ta"`
	Path        string `json:"path"`
	Index       int    `json:"index"`
}

func ParseSymbols(payload []byte) ([]Symbol, error) {
	if len(payload) < 8 {
		return nil, nil
	}
	reader, err := zlib.NewReader(bytes.NewReader(payload[4:]))
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	data, err := io.ReadAll(reader)
	if err != nil || len(data) < 4 {
		return nil, err
	}
	count := int(binary.LittleEndian.Uint32(data))
	records := data[4:]
	if count == 0 {
		return nil, nil
	}
	recordSize := len(records) / count
	var symbols []Symbol
	for i := 0; i < count; i++ {
		offset := i * recordSize
		if recordSize < 460 || offset+460 > len(records) {
			break
		}
		name := readWchar(records, offset, 64)
		if name == "" {
			continue
		}
		symbols = append(symbols, Symbol{
			Name: name, Description: readWchar(records, offset+64, 128),
			Digits: u32(records, offset+192), TA: u32(records, offset+196),
			Path: readWchar(records, offset+200, 256), Index: i,
		})
	}
	return symbols, nil
}

type Tick struct {
	Symbol      string  `json:"symbol"`
	TA          uint32  `json:"ta"`
	Digits      uint32  `json:"digits"`
	Bid         float64 `json:"bid"`
	Ask         float64 `json:"ask"`
	Last        float64 `json:"last"`
	Time        int64   `json:"time"`
	TimeSource  string  `json:"time_source"`
	Flags       uint32  `json:"flags"`
	Spread      int     `json:"spread"`
	SpreadPrice float64 `json:"spread_price"`
	ReceivedAt  int64   `json:"received_at"`
}

func ParseTicks(payload []byte, lookup map[uint32]Symbol) []Tick {
	var ticks []Tick
	for offset := 0; offset+50 <= len(payload); offset += 50 {
		ta := u32(payload, offset)
		symbol, ok := lookup[ta]
		digits := uint32(5)
		name := ""
		if ok {
			digits = symbol.Digits
			name = symbol.Name
		}
		scale := math.Pow10(int(digits))
		bid := f64(payload, offset+12) / scale
		ask := f64(payload, offset+20) / scale
		received := time.Now().UnixMilli()
		rawTime := i64(payload, offset+36)
		tickTime := rawTime
		source := "broker"
		if rawTime <= 0 {
			tickTime = received / 1000
			source = "received_at"
		}
		spreadPrice := math.Max(0, ask-bid)
		spread := int(binary.LittleEndian.Uint16(payload[offset+48:]))
		if spread == 0 {
			spread = int(math.Round(spreadPrice * scale))
		}
		ticks = append(ticks, Tick{
			Symbol: name, TA: ta, Digits: digits, Bid: bid, Ask: ask,
			Last: f64(payload, offset+28), Time: tickTime, TimeSource: source,
			Flags: u32(payload, offset+44), Spread: spread,
			SpreadPrice: math.Round(spreadPrice*scale) / scale, ReceivedAt: received,
		})
	}
	return ticks
}

type Candle struct {
	Time       int32   `json:"time"`
	Open       float64 `json:"open"`
	High       float64 `json:"high"`
	Low        float64 `json:"low"`
	Close      float64 `json:"close"`
	TickVolume int64   `json:"tick_volume"`
	Spread     int32   `json:"spread"`
	RealVolume int64   `json:"real_volume"`
}

func ParseCandles(payload []byte) []Candle {
	var candles []Candle
	for offset := 0; offset+48 <= len(payload); offset += 48 {
		candles = append(candles, Candle{
			Time: int32(u32(payload, offset)), Open: f64(payload, offset+4),
			High: f64(payload, offset+12), Low: f64(payload, offset+20),
			Close: f64(payload, offset+28), TickVolume: i64(payload, offset+36),
			Spread: int32(u32(payload, offset+44)),
		})
	}
	return candles
}

type Position struct {
	Ticket       int64   `json:"ticket"`
	Time         uint32  `json:"time"`
	Symbol       string  `json:"symbol"`
	Type         uint32  `json:"type"`
	TypeName     string  `json:"type_name"`
	Volume       float64 `json:"volume"`
	PriceOpen    float64 `json:"price_open"`
	PriceCurrent float64 `json:"price_current"`
	SL           float64 `json:"sl"`
	TP           float64 `json:"tp"`
	Profit       float64 `json:"profit"`
	Comment      string  `json:"comment"`
	ContractSize float64 `json:"contract_size"`
	Digits       uint32  `json:"digits"`
	Margin       float64 `json:"margin"`
}

func cleanLevel(v float64) float64 {
	if v > 0 && v < 1e10 {
		return v
	}
	return 0
}
func rawVolume(raw uint64) float64 { return float64(raw) / 1e8 }

func ParsePositionRecord(record []byte, leverage uint32) *Position {
	if len(record) < 344 {
		return nil
	}
	ticket := i64(record, 0)
	if ticket <= 0 {
		return nil
	}
	volume := rawVolume(binary.LittleEndian.Uint64(record[124:]))
	priceCurrent := f64(record, 100)
	contractSize := f64(record, 252)
	margin := 0.0
	if contractSize > 0 && leverage > 0 {
		margin = volume * contractSize * priceCurrent / float64(leverage)
	}
	typeName := "SELL"
	if u32(record, 88) == 0 {
		typeName = "BUY"
	}
	return &Position{
		Ticket: ticket, Time: u32(record, 16), Symbol: readWchar(record, 24, 64),
		Type: u32(record, 88), TypeName: typeName, Volume: volume,
		PriceOpen: f64(record, 92), PriceCurrent: priceCurrent,
		SL: cleanLevel(f64(record, 108)), TP: cleanLevel(f64(record, 116)),
		Profit: f64(record, 132), Comment: readWchar(record, 188, 64),
		ContractSize: contractSize, Digits: u32(record, 260), Margin: margin,
	}
}

func ParsePositions(payload []byte, leverage uint32) []Position {
	if len(payload) < 4 {
		return nil
	}
	count := int(binary.LittleEndian.Uint32(payload))
	var positions []Position
	for i := 0; i < count; i++ {
		base := 4 + i*344
		if base+344 > len(payload) {
			break
		}
		if position := ParsePositionRecord(payload[base:base+344], leverage); position != nil {
			positions = append(positions, *position)
		}
	}
	return positions
}

type Order struct {
	Ticket        int64   `json:"ticket"`
	Symbol        string  `json:"symbol"`
	Type          uint32  `json:"type"`
	PriceOpen     float64 `json:"price_open"`
	PriceCurrent  float64 `json:"price_current"`
	SL            float64 `json:"sl"`
	TP            float64 `json:"tp"`
	VolumeInitial float64 `json:"volume_initial"`
	VolumeCurrent float64 `json:"volume_current"`
	State         uint32  `json:"state"`
	Comment       string  `json:"comment"`
	ContractSize  float64 `json:"contract_size"`
	Digits        uint32  `json:"digits"`
}

func parseOrderRecord(record []byte) *Order {
	if len(record) < 356 {
		return nil
	}
	ticket := i64(record, 0)
	if ticket <= 0 {
		return nil
	}
	return &Order{
		Ticket: ticket, Symbol: readWchar(record, 72, 64), Type: u32(record, 148),
		PriceOpen: f64(record, 164), PriceCurrent: f64(record, 180),
		SL: cleanLevel(f64(record, 188)), TP: cleanLevel(f64(record, 196)),
		VolumeInitial: rawVolume(binary.LittleEndian.Uint64(record[204:])),
		VolumeCurrent: rawVolume(binary.LittleEndian.Uint64(record[212:])),
		State:         u32(record, 220), Comment: readWchar(record, 240, 64),
		ContractSize: f64(record, 304), Digits: u32(record, 312),
	}
}

func ParsePendingOrders(payload []byte) []Order {
	if len(payload) < 8 {
		return nil
	}
	after := 4 + int(binary.LittleEndian.Uint32(payload))*344
	if after+4 > len(payload) {
		return nil
	}
	count := int(binary.LittleEndian.Uint32(payload[after:]))
	data := payload[after+4:]
	var orders []Order
	for i := 0; i < count; i++ {
		offset := i * 356
		if offset+356 > len(data) {
			break
		}
		if order := parseOrderRecord(data[offset : offset+356]); order != nil {
			orders = append(orders, *order)
		}
	}
	return orders
}

type TradeTransaction struct {
	Kind            uint32
	Position        *Position
	PositionRemoved bool
	Order           *Order
}

func ParseTradeTransactions(payload []byte, leverage uint32) []TradeTransaction {
	var events []TradeTransaction
	off := 0
	for off+12 <= len(payload) {
		kind := u32(payload, off)
		off += 12
		switch kind {
		case 0, 1:
			if off+356 > len(payload) {
				return events
			}
			events = append(events, TradeTransaction{Kind: kind, Order: parseOrderRecord(payload[off : off+356])})
			off += 356
		case 2:
			if off+356+344+48 > len(payload) {
				return events
			}
			off += 356
			position := ParsePositionRecord(payload[off:off+344], leverage)
			off += 344 + 48
			events = append(events, TradeTransaction{Kind: kind, Position: position, PositionRemoved: position != nil && position.Volume == 0})
		default:
			return events
		}
	}
	return events
}

type SymbolInfo struct {
	Name         string  `json:"name"`
	Description  string  `json:"description"`
	Path         string  `json:"path"`
	Digits       uint32  `json:"digits"`
	Point        float64 `json:"point"`
	ContractSize float64 `json:"contract_size"`
	TickSize     float64 `json:"tick_size"`
	TickValue    float64 `json:"tick_value"`
	TradeMode    uint32  `json:"trade_mode"`
	VolumeMin    float64 `json:"volume_min"`
	VolumeMax    float64 `json:"volume_max"`
	VolumeStep   float64 `json:"volume_step"`
	FillingMode  uint32  `json:"filling_mode"`
}

func ParseSymbolInfos(payload []byte, symbols []Symbol) map[string]SymbolInfo {
	out := map[string]SymbolInfo{}
	if len(payload) < 4 {
		return out
	}
	data := payload[4:]
	for index, symbol := range symbols {
		start := index * 3068
		if start+3068 > len(data) {
			continue
		}
		record := data[start : start+3068]
		contractSize := f64(record, 1456)
		tickSize := math.Pow10(-int(symbol.Digits))
		out[symbol.Name] = SymbolInfo{
			Name: symbol.Name, Description: symbol.Description, Path: symbol.Path,
			Digits: symbol.Digits, Point: tickSize, ContractSize: contractSize,
			TickSize: tickSize, TickValue: contractSize * tickSize,
			TradeMode:  u32(record, 1800),
			VolumeMin:  rawVolume(binary.LittleEndian.Uint64(record[1872:])),
			VolumeMax:  rawVolume(binary.LittleEndian.Uint64(record[1880:])),
			VolumeStep: rawVolume(binary.LittleEndian.Uint64(record[1888:])),
		}
	}
	return out
}

type TradeRequest struct {
	Action     uint32
	Symbol     string
	Volume     float64
	Order      int64
	Type       uint32
	Filling    uint32
	TimeType   uint32
	Flags      uint32
	Price      float64
	StopLimit  float64
	SL         float64
	TP         float64
	Deviation  uint32
	Comment    string
	Position   int64
	PositionBy int64
	Expiration uint32
}

func TradePayload(request TradeRequest, digits uint32) []byte {
	var out []byte
	out = appendU32(out, 0)
	out = appendU32(out, request.Action)
	out = append(out, wchar(request.Symbol, 64)...)
	out = appendU64(out, uint64(math.Round(request.Volume*1e8)))
	out = appendU32(out, digits)
	out = appendI64(out, request.Order)
	out = appendU32(out, request.Type)
	out = appendU32(out, request.Filling)
	out = appendU32(out, request.TimeType)
	flags := request.Flags
	if flags == 0 {
		flags = 2
	}
	out = appendU32(out, flags)
	out = appendU32(out, 0)
	out = appendF64(out, request.Price)
	out = appendF64(out, request.StopLimit)
	out = appendF64(out, request.SL)
	out = appendF64(out, request.TP)
	out = appendU32(out, request.Deviation)
	out = appendF64(out, 0)
	out = appendF64(out, 0)
	out = append(out, wchar(request.Comment, 64)...)
	out = appendU64(out, uint64(request.Position))
	out = appendU64(out, uint64(request.PositionBy))
	out = appendU32(out, request.Expiration)
	return out
}

// RetcodeName maps MT5 trade-server retcodes. Note 10023 is ORDER_CHANGED
// (request fields do not match the live order), not ORDER_LOCKED (10028).
func RetcodeName(code uint32) string {
	switch code {
	case 0:
		return "PENDING"
	case 10001:
		return "ON_THE_WAY"
	case 10002:
		return "ACCEPTED"
	case 10003:
		return "PROCESSED"
	case 10004:
		return "REQUOTE"
	case 10006:
		return "REJECTED"
	case 10007:
		return "CANCELED"
	case 10008:
		return "PLACED"
	case 10009:
		return "DONE"
	case 10011:
		return "DONE_PARTIAL"
	case 10012:
		return "TIMEOUT"
	case 10013:
		return "INVALID"
	case 10014:
		return "INVALID_VOLUME"
	case 10015:
		return "INVALID_PRICE"
	case 10016:
		return "INVALID_SLTP"
	case 10017:
		return "TRADE_DISABLED"
	case 10018:
		return "MARKET_CLOSED"
	case 10019:
		return "NO_MONEY"
	case 10020:
		return "PRICE_CHANGED"
	case 10021:
		return "OFF_QUOTES"
	case 10022:
		return "INVALID_EXPIRATION"
	case 10023:
		return "ORDER_CHANGED"
	case 10024:
		return "TOO_FREQUENT_REQUESTS"
	case 10025:
		return "NO_CHANGES"
	case 10026:
		return "ALGO_DISABLED_SERVER"
	case 10027:
		return "ALGO_DISABLED_CLIENT"
	case 10028:
		return "ORDER_LOCKED"
	case 10029:
		return "ORDER_FROZEN"
	case 10030:
		return "UNSUPPORTED_FILLING"
	case 10031:
		return "CONNECTION_LOST"
	case 10033:
		return "ORDERS_LIMIT"
	case 10034:
		return "VOLUME_LIMIT"
	case 10035:
		return "INVALID_ORDER_TYPE"
	case 10036:
		return "POSITION_CLOSED"
	case 10038:
		return "INVALID_CLOSE_VOLUME"
	case 10040:
		return "LIMIT_POSITIONS"
	case 10041:
		return "CANCEL_REJECTED"
	case 10042:
		return "LONG_ONLY"
	case 10043:
		return "SHORT_ONLY"
	case 10044:
		return "CLOSE_ONLY"
	default:
		return "UNKNOWN"
	}
}

type TradeResult struct {
	Retcode    uint32  `json:"retcode"`
	RetcodeStr string  `json:"retcode_str,omitempty"`
	Deal       int64   `json:"deal,omitempty"`
	Order      int64   `json:"order,omitempty"`
	Volume     float64 `json:"volume,omitempty"`
	Price      float64 `json:"price,omitempty"`
	Bid        float64 `json:"bid,omitempty"`
	Ask        float64 `json:"ask,omitempty"`
	Comment    string  `json:"comment,omitempty"`
}

func ParseTradeAck(frame *Frame) *TradeResult {
	if frame == nil || len(frame.Payload) < 4 {
		return nil
	}
	code := binary.LittleEndian.Uint32(frame.Payload)
	return &TradeResult{Retcode: code, RetcodeStr: RetcodeName(code)}
}

func ParseTradeResult(payload []byte) *TradeResult {
	if len(payload) < 380 {
		return nil
	}
	offset := 252
	retcode := u32(payload, offset)
	if retcode == 10001 || retcode == 10002 || retcode == 10003 {
		return nil
	}
	result := &TradeResult{Retcode: retcode, RetcodeStr: RetcodeName(retcode)}
	if retcode == 10009 || retcode == 10011 {
		result.Deal = i64(payload, offset+4)
		result.Order = i64(payload, offset+12)
		result.Volume = rawVolume(uint64(i64(payload, offset+20)))
		result.Price = f64(payload, offset+28)
		result.Bid = f64(payload, offset+40)
		result.Ask = f64(payload, offset+48)
		result.Comment = readWchar(payload, offset+64, 64)
	}
	return result
}
