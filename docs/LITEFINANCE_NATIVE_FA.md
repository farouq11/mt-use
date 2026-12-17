# LiteFinance-MT5-Live: تحقیق و موانع

تاریخ بررسی: 2026-12-17

## نتیجه کوتاه

در منابع عمومی، host تأییدشده‌ای برای MT5 Web Terminal اختصاصی LiteFinance پیدا نشد. نام `LiteFinance-MT5-Live` معتبر است، اما نام سرور به‌تنهایی آدرس اتصال نیست. تا وقتی host صفحه `/terminal` دقیقاً همین سرور را اعلام نکند، نباید رمز ارسال شود.

## شواهد

- FAQ رسمی LiteFinance می‌گوید وب‌ترمینال داخل Client Profile است و برای IP دیتاسنتر مناسب اتصال ترمینال باید با Live Chat، نام کامل حساب و کشور اتصال را داد:
  https://www.litefinance.org/support/faq/
- دایرکتوری‌های عمومی نام سرور را فهرست می‌کنند، ولی host وب‌ترمینال یا IP دسترسی را نمی‌دهند. نمونه:
  https://github.com/tradevpsnet/mp-apis-broker-servers
- پروتکل دسکتاپ MT5 اختصاصی و روی TCP پورت 443 است؛ صرف بازبودن پورت، سازگاری پروتکل را ثابت نمی‌کند.
- پروژه مستقل `broker-wire-session` ادعای کلاینت TCP مستقیم MT5-compatible دارد، اما استفاده از آن در mt-use با قاعده «بدون کتابخانه آماده MT5» تعارض دارد و پیش از هر استفاده باید کد، مجوز، challenge/auth، device identity و رفتار reconnect آن مستقل audit شود:
  https://github.com/Jordan-Hall/broker-wire

## جست‌وجوی دقیق شرکت

طبق دستور کاربر، عبارت جست‌وجو فقط `LiteFinance` است و چیزی به آن اضافه نمی‌شود؛ سپس گزینه Live از نتایج انتخاب می‌شود.

- دایرکتوری عمومی MetaQuotes با فیلتر دقیق `LiteFinance` این نتایج را دارد: `LiteFinance-MT5-Demo`، `LiteFinance-MT5-Live` و `LiteFinanceMU-Live`. انتخاب Live یعنی `LiteFinance-MT5-Live`، اما دایرکتوری فقط نام سرورها را منتشر می‌کند و host/IP ندارد:
  https://metatraderweb.app/trade/servers?version=5&all=1
- API عمومی TradeVPS برای broker دقیق `LiteFinance` فقط `LiteFinance-MT5-Demo` و `LiteFinance-MT5-Live` را با نوع demo/real برمی‌گرداند؛ host/IP در پاسخ نیست:
  https://broker-servers.apis.tradevps.net/
- رجیستری عمومی web-terminal در `rhamaxv/mt5direct` بررسی شد و برای LiteFinance مدخلی ندارد. همان پروژه تصریح می‌کند MetaQuotes نام سرورها را منتشر می‌کند، نه host وب‌ترمینال‌ها را:
  https://github.com/rhamaxv/mt5direct
- FAQ رسمی LiteFinance برای IP دیتاسنتر مناسب، تماس با Live Chat و دادن نام کامل حساب و کشور اتصال را لازم می‌داند؛ IP عمومی منتشر نشده است:
  https://www.litefinance.org/support/faq/
- منابع latency/access-point فقط شهر یا نام access point را گزارش می‌کنند و با هم یکدست نیستند: Frankfurt، London و AWS Singapore دیده شده‌اند. هیچ‌کدام host/IP/port قابل اتصال نمی‌دهند، پس نباید از آن‌ها آدرس ساخت.

نتیجه دقیق: **selectedServer=`LiteFinance-MT5-Live`، host=null، port=null، hostStatus=`HOST_NOT_PUBLISHED`، loginAttempted=false**.

## چه چیزی در این نسخه ساخته شد

1. جست‌وجوی exact-company با عبارت ثابت `LiteFinance` و انتخاب ثابت Live؛ هر عبارت یا انتخاب دیگر رد می‌شود.
2. حذف hostهای حدسی از candidate generation؛ به عبارت جست‌وجو پسوند اضافه نمی‌شود.
3. Parser صفحه `__terminal_params` و fail-closed روی نام سرور ناهماهنگ یا صفحه نامعتبر، برای وقتی host رسمی داده شود.
4. CLI با `search --company LiteFinance --select Live --dry-run|--probe` بدون credential.
5. Native route guard: parse آدرس، پیش‌فرض پورت 443، probe TCP بدون ارسال داده، و خطای صریح برای authenticate/trade.
6. تست واحد برای همه مسیرهای بالا.

## مانع بعدی

یکی از این دو داده لازم است:

- host واقعی WebTrader که `/terminal` آن `LiteFinance-MT5-Live` را اعلام کند؛ یا
- IP/host رسمی access server از LiteFinance برای کشور/خروجی اتصال.

بعد از دریافت آدرس، مرحله بعد فقط تست بدون رمز است: TLS/announcement برای WSS یا دسترس‌پذیری TCP برای Native. لاگین فقط پس از تأیید endpoint، هویت دستگاه پایدار، مسیر امن credential و رضایت صریح برای همان حساب مجاز است.

## نکته اجرایی

یک clone جدا در `~/workspace/mt-use-litefinance` ساخته شد، اما نتیجه ابزار clone در بررسی امنیتی اجرا قرنطینه شد؛ بنابراین روی آن build/test/git اجرا نشد و مبنای این نسخه قرار نگرفت. این prototype از صفر و جدا ساخته شد تا دیمن و ریپوی فعلی دست‌نخورده بمانند.

## به‌روزرسانی resolver و access pointهای Native — 2026-12-17

بررسی عمیق‌تر نشان داد دو مسیر discovery متفاوت‌اند:

1. **دایرکتوری عمومی MetaQuotes** برای جست‌وجوی شرکت فقط نام سرورها را می‌دهد و host وب‌ترمینال یا access point را منتشر نمی‌کند.
2. **`servers.dat` ترمینال MT5** رکورد رمزنگاری‌شده سرور، access pointها و کلیدها را نگه می‌دارد و خود ترمینال آن را دانلود/به‌روزرسانی می‌کند؛ راه headless عمومی و رسمی برای وادارکردن ترمینال به ساخت این رکورد فقط از نام سرور پیدا نشد.
3. **Resolver عمومی MTAPI** در `GET https://mt5.mtapi.io/Search?company=LiteFinance` طبق مستنداتش IP/DNS سرورها را برمی‌گرداند. این سرویس رسمی MetaQuotes یا LiteFinance نیست، اما پاسخ زنده آن در 2026-12-17 یک رکورد دقیق برای `LiteFinance-MT5-Live` داشت.

Access pointهای برگشتی و نتیجه تست TCP بدون credential و بدون ارسال بایت برنامه‌ای:

| Address | TCP |
|---|---|
| `18.198.252.47:1965` | reachable |
| `18.135.145.110:1955` | reachable |
| `15.229.23.254:1950` | reachable |
| `43.204.209.227:1950` | reachable |
| `18.141.239.105:1950` | reachable |
| `78.157.36.5:443` | reachable |
| `94.232.175.35:443` | reachable |
| `94.232.175.106:443` | reachable |

این‌ها **Native MT5 access point** هستند، نه host وب‌ترمینال. روی سه آدرس پورت 443، درخواست HTTPS به `/terminal` announcement معتبر نداد و fetch ناموفق بود. mt-use فعلی فقط پروتکل `direct-wss` وب‌ترمینال را پیاده کرده است؛ پس انتخاب سرور و پیدا شدن IP به‌تنهایی لاگین را ممکن نمی‌کند. برای لاگین بدون وب، یکی از این‌ها لازم است:

- پیاده‌سازی و audit مستقل codec Native MT5 در نسخه جدا، شامل hello/challenge، device identity پایدار، session keys، reconnect و sync؛ یا
- اجرای ترمینال رسمی MT5/Wine با انتخاب `LiteFinance` و سپس `LiteFinance-MT5-Live`؛ یا
- host رسمی وب‌ترمینال LiteFinance برای مسیر WSS فعلی.

از نظر امنیتی، پاسخ resolver شخص ثالث و بازبودن TCP هویت بروکر را اثبات نمی‌کند. قبل از ارسال رمز، دست‌کم یکی از آدرس‌ها باید با پاسخ رسمی پشتیبانی LiteFinance یا `servers.dat` تولیدشده توسط ترمینال رسمی corroborate شود. بنابراین IP از پشتیبانی دیگر برای *پیدا کردن* endpoint لازم نیست، اما تأیید رسمی یکی از همین IP:portها برای کشور/خروجی اتصال، داده دقیق لازم برای اعتماد به endpoint است.

منابع این بخش:

- مستندات MTAPI Search: https://git.mtapi.io/root/tradecopy-trial/-/blame/3c2d3fb3eb1eb80b37c43e2ceed5fc787457ffbe/mt5.md
- توضیح `servers.dat` و resolver: https://mt5.tryqkt.com/headless-login/
- FAQ رسمی LiteFinance: https://www.litefinance.org/support/faq/

## پیاده‌سازی Native codec/client — 2026-12-17

### چرا mt-use فعلی لاگین نمی‌کرد

mt-use فعلی فقط پروتکل Web Terminal WSS را بلد است و برای LiteFinance هیچ host وب‌ترمینالی که `LiteFinance-MT5-Live` را اعلام کند پیدا نشده است. access pointهای پیدا شده Native TCP هستند؛ پس مسئله کمبود آدرس نبود، نبودِ codec پروتکل دسکتاپ MT5 بود.

### Audit منابع عمومی

- `broker-wire` (https://github.com/Jordan-Hall/broker-wire، commit `2fba380c98c97f308e33bb31bb23dbdb991ad881`): Rust، مجوز MIT، کلاینت TCP مستقیم MT5-compatible با framing، hello/challenge/auth، مفسر برنامه‌های challenge تگ 28/35 برای client build 6182، کلید نشست/معامله، sync حساب/سفارش/پوزیشن، quotes، history و trade امضاشده. محدودیت‌های خودش: فقط build 6182 تأیید شده؛ certificate enrollment/passkey/OTP socket flow کامل نیست؛ profile باید login/server/build دقیق را از قبل بداند.
- `mt5direct`: فقط Web Terminal WSS؛ برای LiteFinance بدون host وب‌ترمینال کاربرد ندارد.
- کتابخانه‌های باینری/پولی Native SDK: کد بسته، با قاعده «بدون کتابخانه آماده» و audit‌پذیری تعارض دارند؛ استفاده نشدند.

### چه چیزی ساخته شد (پیاده‌سازی مستقل JS، بدون vendoring کد broker-wire)

- `src/native-codec.js`: framing نه‌بایتی + parser افزایشی + reassembly، TLV، MD5 با state قابل تنظیم، password hash/challenge response، device identity پایدار (فایل 0600)، startup cipher و session cipher، hello/auth، parse challenge/auth result، مشتق‌سازی کلید نشست (AES-128-CBC) و کلید معامله (SHA-256)، مفسر challenge تگ 28/35 با BigInt، login wrapper و sync request، LZO1X decompress/store، parser کامل ساختاری sync (حساب، terms، symbols، orders، positions، routing/access points) با fail-closed روی تگ ناشناخته.
- `src/native-client.js`: transport TCP، session state machine (hello → challenge → auth → sync)، اعتبارسنجی هویت سرور (دقیقاً یک TLV0 برابر نام سرور، دقیقاً یک تگ 28 و 35)، reconnect با auth تازه و circuit breaker، guards معامله (confirm + allowTrading + SL اجباری + idempotency + عدم retry بعد از ارسال)، ساخت و امضای رکورد معامله 800 بایتی، parse آپدیت معامله، subscription و decode quotes، سازنده‌های درخواست history، و `NativeUnsupportedError` ساخت‌یافته.
- تست‌ها فقط mock/fixture هستند؛ هیچ credential واقعی، لاگین زنده یا سفارشی انجام نشد. بردارهای known-answer مصنوعی منتشرشده تحت MIT استفاده شدند.

### موانع دقیق باقی‌مانده برای لاگین زنده LiteFinance

1. **Corroboration endpoint**: هشت access point از resolver غیررسمی MTAPI آمده‌اند؛ قبل از ارسال رمز باید دست‌کم یکی با پشتیبانی LiteFinance یا `servers.dat` ترمینال رسمی تأیید شود. در کد، `endpointVerified` و `allowCredentialUse` هر دو لازم‌اند.
2. **Server build نامعلوم**: تا اولین auth result، build سرور/record معلوم نیست. کد build مشاهده‌شده را می‌پذیرد ولی `buildUnverified=true` گزارش می‌کند؛ اگر `expectedServerBuild` تنظیم شود، mismatch رد می‌شود.
3. **Environment metadata (تگ 127)**: متن فعلی صادقانه `file=mt-use-native` است؛ پذیرش آن توسط سرور LiteFinance اثبات نشده و ممکن است سرور metadata ترمینال واقعی بخواهد.
4. **Client build**: challenge فقط برای build 6182 پیاده شده؛ اگر سرور build جدیدتر بخواهد، auth رد می‌شود.
5. **Certificate/OTP/passkey**: اگر حساب certificate بخواهد (status 1003)، خطای ساخت‌یافته UNSUPPORTED داده می‌شود؛ enrollment پیاده نشده است.
6. **Token resume بومی وجود ندارد**: هر reconnect یک auth تازه با همان device identity پایدار است؛ این با مسیر WSS فرق دارد و نباید با آن قاطی شود.
7. **شرایط استفاده بروکر**: استفاده از کلاینت غیررسمی باید با قوانین LiteFinance سازگار باشد؛ این بررسی حقوقی/قراردادی انجام نشده است.

## Corroboration مستقل و تلاش لاگین — 2026-12-17

بدون پشتیبانی LiteFinance، شواهد مستقل زیر جمع شد:

1. Resolver عمومی MTAPI با جست‌وجوی دقیق `LiteFinance` دوباره query شد و دقیقاً یک رکورد `LiteFinance-MT5-Live` با همان هشت access point برگرداند؛ دایرکتوری عمومی MetaQuotes نام سرور را مستقل تأیید می‌کند، اما host/IP منتشر نمی‌کند.
2. مالکیت شبکه: پنج endpoint در AWS (Frankfurt/London/Sao Paulo/Mumbai/Singapore، ASN 16509) و سه endpoint در دیتاسنترهای ایران (ASNهای 62442 و 48434) هستند؛ این با الگوی access pointهای منطقه‌ای LiteFinance سازگار است، ولی به‌تنهایی هویت بروکر را ثابت نمی‌کند.
3. Probe رسمی `probeNativeHello` اضافه شد: فقط command 0 با login مصنوعی 1، بدون رمز، بدون پاسخ challenge و بدون سفارش. هر هشت endpoint پاسخ Native معتبر دادند: frame command 0، sequence 1، flags 2، payload رمزگشایی‌شده 32 بایت، challenge شانزده‌بایتی، status برابر 1035 و پنج فیلد build همگی 6230. Sao Paulo یک بار در proxy CONNECT timeout شد و در retry با probe رسمی در 520ms همان پاسخ را داد.
4. Hello به‌تنهایی نام بروکر را ثابت نمی‌کند (`identityProvenByHello=false`)؛ نام سرور فقط در auth result (TLV 0) می‌آید و کد قبل از sync آن را با `LiteFinance-MT5-Live` تطبیق می‌دهد. Registry هشت endpoint در `src/native/litefinance/endpoints.js` با منطقه، ASN، status و build candidate ثبت شد.
5. با مجوز صریح کاربر دقیقاً یک تلاش لاگین read-only روی endpoint Frankfurt انجام شد. تلاش در مرحله hello متوقف شد، چون کد هر status غیرصفر را رد می‌کرد؛ auth frame و پاسخ رمز اصلاً ارسال نشدند، پس رمز ذخیره‌شده رد نشده و غلط بودنش ثابت نیست. هیچ سفارش، modify یا close انجام نشد.
6. بررسی بعدی بدون credential نشان داد status 1035 روی هر هشت endpoint Live، روی endpointهای Demo و با client buildهای 6060/6180/6182/6230 ثابت است و همیشه با challenge معتبر شانزده‌بایتی و build fields برابر 6230 همراه است؛ ساختار hello ما نیز byte-for-byte مطابق مرجع broker-wire است. نتیجه: 1035 در build 6230 به‌احتمال زیاد «challenge صادر شد» است، نه رد لاگین. کد اصلاح شد تا statusهای 0 و 1035 را challenge-issued بداند؛ موفقیت همچنان فقط با auth result status 0 و تطابق هویت سرور ثابت می‌شود. تست mock برای 1035 اضافه شد.
7. طبق مجوز «دقیقاً یک تلاش»، پس از اصلاح retry زنده انجام نشد.
8. کاربر سپس مجوز صریح تلاش دوم read-only داد. دقیقاً یک تلاش روی Frankfurt (`18.198.252.47:1965`) با login حساب، `expectedServerBuild=6230` و credential فایل خصوصی انجام شد؛ reconnect/retry عمداً bypass شد. hello با challenge status 1035 پذیرفته شد، اما اتصال در مرحله `authenticate` و پیش از دریافت auth result با `CONNECTION_CLOSED` / «native TCP connection closed» بسته شد. auth summary وجود ندارد، پس status رد رمز یا موفقیت لاگین دریافت نشد و غلط‌بودن رمز ثابت نیست. sync انجام نشد، account/positions/orders خوانده نشد و هیچ سفارش، modify، cancel یا close انجام نشد. تلاش دیگری بدون مجوز تازه انجام نمی‌شود.


## اصلاح علت بسته‌شدن اتصال (2026-12-17)

Audit byte-for-byte نشان داد hello/auth فعلی با مرجع MIT broker-wire برای مسیر legacy سازگار است: layout سی‌وچهاربایتی hello/auth، challenge response، password hash، device identity، startup cipher مستقل هر frame، sequence/flags و TLVها تفاوت آشکاری ندارند؛ environment metadata نیز در sync ارسال می‌شود، نه authenticate، پس علت بسته‌شدن پیش از auth result نیست.

شاهد تعیین‌کننده از منابع عمومی MTAPI آمد: سرور مدرن به hello مدرن «FB80» نیاز دارد و سقوط به legacy login با `1035 / timeout` توصیف شده است؛ همچنین برای سرورهای قدیمی build زیر 5990، FB80 hello رد می‌شود. LiteFinance build 6230 روی هر هشت endpoint، Live/Demo و client buildهای مختلف به hello legacy status 1035 می‌دهد و تلاش مجاز دوم پس از ارسال auth legacy پیش از auth result بسته شد. نتیجه اصلاح‌شده: 1035 «challenge صادر شد» نیست؛ رد مسیر legacy و نیاز به FB80 است. برداشت قبلی در همین سند superseded است.

اصلاح پیاده‌شده در `src/native/modern-login.js`: classification صریح challenge، خطای ساخت‌یافته `MODERN_LOGIN_REQUIRED` برای 1035، توقف پیش از ارسال هر frame مشتق از رمز، و probe بدون credential که classification را برمی‌گرداند. FB80 با حدس پیاده نشده است؛ برای پیاده‌سازی کامل، fixture byte-exact از hello/challenge/auth-proof/config-stream لازم است. تست regression ثابت می‌کند در status 1035 فقط hello ارسال می‌شود و command 1 هرگز ارسال نمی‌شود.

فرضیه‌های رتبه‌بندی‌شده و تست امن هرکدام:
1. نیاز FB80 روی سرور مدرن — قوی‌ترین؛ تست: probe بدون credential و مشاهده 1035/build 6230 (انجام‌شده)، سپس fixture رسمی/ثبت‌شده FB80.
2. anti-flood/proxy close — ممکن اما ثانویه؛ تست امن: probeهای کم‌تعداد بدون credential روی endpointهای مختلف و ثبت FIN/RST/timeout، بدون تکرار تهاجمی.
3. OTP/passkey/certificate — شاهد مستقیم ندارد؛ 1035 برای login مصنوعی و Demo هم ثابت بود. تست: فقط با مستند پروتکل یا پاسخ auth ساخت‌یافته، نه ارسال credential آزمایشی.
4. خطای auth frame/hash/device — ضعیف، چون audit و known-answer fixtureها سالم‌اند. تست: مقایسه fixture تازه فقط اگر capture معتبر به دست آمد.

تلاش سوم با credential واقعی انجام نشده است. پیش از آن باید FB80 fixture-verified پیاده شود و مجوز صریح تازه برای دقیقاً یک تلاش read-only روی endpoint مشخص داده شود.

## Audit و seam پروتکل FB80 — 2026-12-17

### منابع عمومی چه چیزی را ثابت می‌کنند و چه چیزی را نه

- commit عمومی MTAPI با عنوان `fix(fb80): stop stale receiver poisoning retries + treat TCP RST as retryable` ثابت می‌کند FB80 مسیر لاگین تولیدی سرورهای مدرن است؛ stale receiver می‌تواند retryها را خراب کند، anti-flood ممکن است TCP را reset کند و reset/closed/aborted باید retryable باشد. سقوط به legacy login با `1035 / timeout` «doomed» توصیف شده است. منبع: https://git.mtapi.io/root/mt5-net-api-trial/-/commit/c9d7f45adf26f1b9c01bfaf4350f067565d99adb
- commit عمومی دوم MTAPI از `Fb80 timeout fallback` در مسیر OrderSend نام می‌برد و ثابت می‌کند FB80 فقط نام status 1035 نیست، بلکه session/login path جداگانه است. منبع: https://git.mtapi.io/root/mt5-net-api-trial/-/commit/bb05df4455f117f63284052ad7d43f1529e15f9f
- هیچ منبع عمومی/مجاز پیدا نشد که layout بایت‌های FB80 hello، challenge، auth-proof، config-stream، مشتق‌سازی session/trade key یا گذار به sync را منتشر کند. تغییر MTAPI باینری بود؛ DLL دانلود، decompile، کپی یا دور زده نشد. `broker-wire` MIT فقط مسیر legacy build 6182 را مستند می‌کند.

### Probeهای بدون credential

روی endpoint Frankfurt و فقط با login مصنوعی 1، هشت تفسیر ساده از نام FB80 جداگانه آزموده شد؛ credential واقعی، auth مشتق از رمز و سفارش وجود نداشت:

| Candidate | نتیجه |
|---|---|
| legacy baseline | پاسخ 41 بایتی، status 1035، buildهای 6230، challenge شانزده‌بایتی |
| raw prefix `fb 80` / `80 fb` | اتصال بدون پاسخ بسته شد |
| marker offset 4 = `fb 80` / `80 fb` | پاسخ عادی legacy با status 1035 |
| frame flags با wire bytes `fb 80` | اتصال بدون پاسخ بسته شد |
| frame flags با wire bytes `80 fb` | پاسخ عادی legacy با status 1035 |
| frame command `0xfb` | اتصال بدون پاسخ بسته شد |

نتیجه: FB80 صرفاً prefix، command یا تغییر ساده marker/flags در hello legacy نیست. probe بیشترِ حدسی روی endpoint بروکر انجام نمی‌شود.

### چه چیزی پیاده شد

- `src/native/modern-login.js`: انتخاب صریح `auto|legacy|fb80`، classification status 1035، capability صادقانه `implemented=false/status=fixture-required`، validator fixture چهارمرحله‌ای با provenance/license/build و رد credential واقعی، classification retry برای TCP reset/closed/aborted و seam fail-closed.
- `NativeSession`: اگر `loginProtocol=fb80` باشد، پیش از ارسال هر بایت با `FB80_FIXTURE_REQUIRED` یا `FB80_CODEC_NOT_IMPLEMENTED` متوقف می‌شود؛ fallback به legacy وجود ندارد. مسیر legacy برای challenge status 0 و توقف پیش از auth روی 1035 حفظ شده است.
- LiteFinance adapter: پیش‌فرض `loginProtocol=fb80` و `expectedServerBuild=6230`؛ capability قبلیِ گمراه‌کننده `ready-with-explicit-credential-authorization` به `blocked-fb80-fixture-required` اصلاح شد و connect پیش از ساخت transport متوقف می‌شود.
- Add Account: فیلد `nativeLoginProtocol=auto|legacy|fb80` در registry/SDK/CLI (`--native-login-protocol`) اضافه شد؛ پروفایل‌های قبلی بدون این فیلد با پیش‌فرض `auto` خوانده می‌شوند و WSS/daemon دست‌نخورده‌اند.
- reconnect: خطاهای قطعی FB80/fixture retry نمی‌شوند؛ reset/closed در codec آینده retryable طبقه‌بندی می‌شود، ولی هرگز به legacy credential auth سقوط نمی‌کند.

### بخش کم و مسیر جایگزین واقعی

FB80 کامل هنوز پیاده نشده است. fixture byte-exact و مجاز برای هر چهار مرحله لازم است: `hello`، `challenge`، `auth-proof` و `config-stream`، به‌همراه cipher state، session/trade key derivation و گذار به sync. fixture نباید رمز واقعی، auth proof قابل استفاده مجدد، session key یا token داشته باشد؛ باید synthetic/redacted و دارای source/license باشد.

مسیرهای واقعی:
1. capture کنترل‌شده از ترمینال رسمی کاربر با حساب demo/synthetic و redaction پیش از commit؛
2. spec/fixture عمومی یا دارای مجوز سازگار با پیاده‌سازی مستقل؛
3. پوشه نصب‌شده رسمی MT5 برای fallback Wine GUI؛ این mt-use Native نیست، ولی ترمینال رسمی می‌تواند وصل شود؛
4. host رسمی Web Terminal LiteFinance برای مسیر WSS فعلی؛
5. API/SDK شخص ثالث فقط با تصمیم صریح کاربر، چون با جهت قبلی «بدون کتابخانه آماده MT5» تعارض دارد.

تا وقتی codec با fixture اثبات نشده، credential واقعی خوانده نمی‌شود و تلاش لاگین زنده انجام نمی‌شود. بعد از اثبات fixture و تست، برای دقیقاً یک تلاش read-only مجوز صریح تازه لازم است.
