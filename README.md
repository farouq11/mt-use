# mt-use

**CLI و SDK نودجی‌اس برای MetaTrader 5، ساخته‌شده برای ایجنت‌های هوش مصنوعی.**

`mt-use` همان روش `x-use` را برای MT5 پیاده می‌کند: پروتکل شبکه داخلی وب‌اپ مستقیم در Node.js بازسازی شده است. هیچ Windows، Wine، مرورگر، Chromium، Puppeteer، Playwright، سرور ویندوزی، پل Python یا پکیج رسمی MetaTrader5 در مسیر اجرا وجود ندارد.

```text
AI Agent / CLI / Node SDK
          │ JSON
          ▼
   mt-use safety layer
          │
          ▼
Direct Node.js WSS protocol client
          │ TLS + AES-256-CBC framing
          ▼
Verified broker MT5 endpoint
```

> هشدار: این پروژه رسمی MetaQuotes یا بروکر نیست و پروتکل آن reverse-engineered و غیررسمی است. بروکر باید endpoint سازگار WSS ارائه کند و تغییر پروتکل می‌تواند اتصال را بشکند. اول فقط با حساب دمو و حالت خواندنی تست کنید. معامله خودکار ریسک مالی دارد.

## قابلیت‌های مستقیم

- Discovery و بررسی host از روی اعلام HTTPS سرور، بدون اجرای مرورگر یا JavaScript راه دور
- Handshake، Login/Logout، Ping، Heartbeat و Reconnect با توکن نشست در حافظه
- اطلاعات حساب و خلاصه Equity/Margin/Profit
- جدول نمادها و مشخصات معاملاتی قابل رمزگشایی از پروتکل
- Subscribe تیک زنده و Quote
- کندل در تایم‌فریم‌های MT5
- پوزیشن‌ها، سفارش‌های Pending و به‌روزرسانی رویدادهای معاملاتی
- تاریخچه سفارش‌ها و Dealها
- Buy/Sell بازار
- Pending Limit/Stop/Stop-Limit
- تغییر SL/TP پوزیشن
- اصلاح و لغو Pending
- بستن کامل یا جزئی پوزیشن
- CLI و SDK با خروجی JSON، Rate Limit، Circuit Breaker و Idempotency

جزئیات و موارد پشتیبانی‌نشده در [docs/CAPABILITIES.md](docs/CAPABILITIES.md) آمده است. Market Book، محاسبه Margin/Profit، `order_check` سمت سرور، تیک تاریخی و Close-By واقعی در پروتکل مستقیم فعلی جعل نمی‌شوند و خطای ساخت‌یافته `UNSUPPORTED` می‌دهند؛ Mock برای تست آفلاین آن‌ها را شبیه‌سازی می‌کند.

برای رابط گرافیکی رسمی، ماژول اختیاری و جدا [mt5-wine-terminal](mt5-wine-terminal/README.md) ترمینال Windows MT5 را با Wine، Xvfb دائمی، Openbox و VNC/noVNC فقط روی localhost اجرا می‌کند. این ماژول بخشی از مسیر پروتکل مستقیم نیست و هیچ credential یا داده حسابی در repo نگه نمی‌دارد.

## شروع سریع با Mock

نیازمندی: Node.js 20+

```bash
cd mt-use
node bin/mtuse.js --mock --json check
node bin/mtuse.js --mock --json quote XAUUSD
node bin/mtuse.js --mock --json candles XAUUSD M15 5
npm test
```

## اتصال مستقیم دمو

اطلاعات غیرمحرمانه لازم: نام دقیق سرور MT5 و در صورت نیاز host یا endpoint بروکر. رمز فقط از Environment خوانده می‌شود و هرگز نباید در چت، آرگومان CLI یا فایل پروژه قرار گیرد.

```bash
export MT5_LOGIN='12345678'
export MT5_SERVER='Broker-Demo'
export MT5_HOST='terminal.example.com'
# رمز را در shell امن خودتان تنظیم کنید؛ اینجا مقدار واقعی ننویسید:
# export MT5_PASSWORD='...'

node bin/mtuse.js --json discover
node bin/mtuse.js login --yes --json
node bin/mtuse.js --json account
node bin/mtuse.js --json quote XAUUSD
node bin/mtuse.js --json positions
```

اگر `MT5_HOST` داده نشود، mt-use از registry محلی/کش و الگوهای host شناخته‌شده استفاده می‌کند و هر candidate را با اعلام HTTPS همان host بررسی می‌کند. اگر سرور اعلام‌شده با `MT5_SERVER` یکی نباشد، اتصال قبل از ارسال رمز متوقف می‌شود. TLS همیشه بررسی می‌شود و حالت ناامن وجود ندارد.

به‌جای host می‌توان endpoint داد:

```bash
export MT5_ENDPOINT='wss://terminal.example.com/terminal'
```

## مدیریت حساب (Add Account)

پروفایل حساب فقط routing و ارجاع credential نگه می‌دارد؛ رمز خام هرگز در registry، آرگومان CLI، لاگ یا خروجی JSON ذخیره/نمایش نمی‌شود. registry خصوصی `0600` و atomic است (`MT_USE_ACCOUNTS_FILE` یا `run/accounts.json`).

```bash
mtuse account add --name exness-demo --broker Exness --server Exness-MT5Trial16 \
  --login 12345678 --transport web-terminal --host mt5trial16.exwebterm.com \
  --credential-file ~/.mt-use/.exness-demo-cred --select
mtuse account add --name litefinance-cent --broker LiteFinance \
  --server LiteFinance-MT5-Live --login 12345678 --transport native \
  --endpoint tcp://18.198.252.47:1965 --native-login-protocol fb80 \
  --credential-vault-ref <vault-item-id>
mtuse account list
mtuse account show litefinance-cent
mtuse account select exness-demo
mtuse account remove litefinance-cent --yes
# حذف credential/session فقط با گزینه جدا و صریح:
mtuse account remove litefinance-cent --yes --delete-credential --delete-session
```

credential reference می‌تواند فایل خصوصی `0600`، ارجاع opaque به Secure Vault، یا نام متغیر محیطی runtime باشد. فرمان‌های دیگر از پروفایل انتخاب‌شده یا `--account NAME` استفاده می‌کنند؛ متغیرهای موجود `MT5_LOGIN/MT5_SERVER/MT5_HOST/MT5_ENDPOINT` همچنان اولویت دارند و رفتار پیش‌فرض بدون پروفایل عوض نشده است. پروفایل Native می‌تواند `nativeLoginProtocol=auto|legacy|fb80` داشته باشد (CLI: `--native-login-protocol`) و به‌صورت خودکار وارد مسیر WebTerminal نمی‌شود و استفاده از credential آن همچنان پشت `endpointVerified` و مجوز صریح هر لاگین (`allowCredentialUse`) می‌ماند.

SDK:

```js
client.accountAdd({ name, broker, server, login, transport, host, credentialRef }, { select: true });
client.accountList(); client.accountShow(name); client.accountSelect(name);
client.accountRemove(name, { confirm: true });
```

## فرمان‌های اصلی

```bash
mtuse check
mtuse discover
mtuse account
mtuse symbols --group "*USD*"
mtuse symbol XAUUSD
mtuse quote XAUUSD
mtuse candles XAUUSD M15 100
mtuse positions
mtuse orders
mtuse history-deals --from 2026-12-01T00:00:00Z --to 2026-12-10T00:00:00Z

mtuse buy XAUUSD 0.01 --sl 4250 --tp 4350 --yes --allow-trading
mtuse sell XAUUSD 0.01 --sl 4350 --tp 4250 --yes --allow-trading
mtuse pending buy-limit XAUUSD 0.01 4280 --sl 4250 --tp 4350 --yes --allow-trading
mtuse modify-position 123456 --sl 4280 --tp 4360 --yes --allow-trading
mtuse modify-order 123457 --price 4275 --sl 4245 --tp 4350 --yes --allow-trading
mtuse cancel 123457 --yes --allow-trading
mtuse close 123456 --yes --allow-trading
```

## SDK

```js
import { createClient } from './src/index.js';

const mt = createClient({ mock: true });
try {
  console.log(await mt.accountInfo());
  console.log(await mt.quote('XAUUSD'));
} finally {
  await mt.close();
}
```

برای اتصال مستقیم، `mock` را حذف کنید و متغیرهای محیطی بالا را تنظیم کنید. هر فرایند CLI نشست ذخیره‌شده همان حساب را با توکن Resume می‌کند (نه لاگین تازه با رمز و دستگاه تازه)؛ SDK در یک فرایند session را نگه می‌دارد.

## مدل ایمنی

- معامله پیش‌فرض غیرفعال است؛ `--allow-trading` یا `MT_USE_ALLOW_TRADING=1` لازم است.
- هر معامله تأیید صریح `--yes` یا `confirm: true` می‌خواهد.
- حساب غیر دمو پیش‌فرض مسدود است؛ فعال‌سازی واقعی فقط با `MT_USE_ALLOW_LIVE=1` یا `--allow-live`.
- حد ضرر برای ورود اجباری است، مگر استثنای صریح `--no-sl`.
- سقف حجم پیش‌فرض `1.0` لات است.
- Idempotency Key، Rate Limit و Circuit Breaker در `~/.mt-use` نگهداری می‌شوند.
- سفارش هرگز خودکار Retry نمی‌شود. نتیجه نامشخص یعنی اول پوزیشن، سفارش و تاریخچه بررسی شود.
- رمز فقط از `MT5_PASSWORD` خوانده می‌شود؛ در CLI، SDK params، لاگ، state یا خروجی نمی‌آید.
- مثل ترمینال انسانی، لاگین با رمز فقط یک‌بار است: توکن چرخشی نشست، کوکی `wt_dtoken` و Device ID ثابت برای هر سرور+لاگین در فایل خصوصی 0600 (`run/.session-<server>-<login>.json`) ذخیره و در هر ری‌استارت همان نشست Resume می‌شود؛ رمز فقط وقتی توکن نیست یا سرور صریحاً ردش کند دوباره استفاده می‌شود و خطای شبکه/Timeout هرگز به لاگین با رمز تبدیل نمی‌شود. بستن کلاینت نشست را نگه می‌دارد؛ فقط `logout` صریح نشست ذخیره‌شده را پاک می‌کند.

## ساختار

- `bin/mtuse.js` — CLI
- `src/client.js` — SDK و گاردهای سطح‌بالا
- `src/direct.js` — backend مستقیم و state نشست
- `src/transport.js` — WSS روی TLS و session queue
- `src/protocol.js` — serializer، payloadها و parserها
- `src/crypto.js` — AES و framing
- `src/discovery.js` — کشف و بررسی endpoint
- `src/auth.js` — auth از env و Resume نشست ذخیره‌شده
- `src/session-state.js` — ذخیره خصوصی توکن/کوکی/Device ID مشترک با دیمن Go
- `src/operations/` — عملیات حساب، نماد، بازار، معامله و تاریخچه
- `src/mock.js` — Mock آفلاین Node
- `SKILL.md` — قانون‌نامه ایجنت

پروتکل و layoutها با ارجاع MIT در [NOTICE.md](NOTICE.md) به Node منتقل شده‌اند؛ وابستگی runtime به کتابخانه مرجع وجود ندارد.

## Agent Daemon فاز اول

`mtused` یک Session دائمی نگه می‌دارد و ایجنت‌ها از طریق Unix Domain Socket با Framing طول‌دار و درخواست‌های Multiplexed به آن وصل می‌شوند. Snapshot حساب/پوزیشن/سفارش، Quote و کندل Cache می‌شوند و رویدادهای `tick` و `state` با Subscription منتشر می‌شوند.

```bash
# تست آفلاین
node bin/mtused.js --mock --socket /tmp/mt-use.sock

# اتصال مستقیم دمو؛ رمز فقط از MT5_PASSWORD محیط امن خوانده می‌شود
MT5_LOGIN=12345678 MT5_SERVER=Broker-Demo node bin/mtused.js --socket /tmp/mt-use.sock
```

SDK ایجنت:

```js
import { createDaemonClient } from './src/index.js';
const agent = createDaemonClient({ socketPath: '/tmp/mt-use.sock' });
await agent.subscribe(['tick', 'state']);
agent.on('tick', (event) => console.log(event.payload.quote));
console.log(await agent.snapshot());
```

فاز اول برای اعتبارسنجی معماری با هسته Node است؛ مسیر نهایی طبق سند معماری، انتقال هسته Daemon به Go است.

### Daemon Go

اسکلت فاز Go در `go/` است و فعلاً Mock Session دارد:

```bash
cd go
go test ./...
go build -o /tmp/mtused-go ./cmd/mtused
/tmp/mtused-go --mock --socket /tmp/mt-use.sock
```
