# mt5-wine-terminal

ماژول اختیاری اجرای **ترمینال رسمی Windows MetaTrader 5** روی Linux با Wine و نمایش مجازی دائمی. این بخش جایگزین مسیر مستقیم `mt-use` نیست و برای وقتی است که رابط گرافیکی رسمی لازم باشد؛ پروتکل مستقیم mt-use همچنان بدون Windows، Wine و مرورگر کار می‌کند.

## معماری تأییدشده

- Wine ‏11.6 و ترمینال رسمی MT5 ‏build 6390 در حالت `/portable`
- Xvfb دائمی روی display ‏`:99` با وضوح `1600x900x24` و بدون گوش‌دادن TCP
- Openbox به‌عنوان window manager سبک
- x11vnc فقط روی localhost و با فایل رمز خصوصی
- noVNC/websockify فقط روی `127.0.0.1:6080` و متصل به VNC محلی `127.0.0.1:5900`
- systemd برای display، window manager، VNC، noVNC و ترمینال؛ واحد `.path` وقتی `terminal64.exe` فراهم شود ترمینال را شروع می‌کند
- ورود به حساب، افزودن اندیکاتورهایی مثل Ichimoku و تنظیم‌هایی مثل Chart Shift عملیات دستی داخل GUI هستند و در این ماژول هیچ credential یا داده حسابی ذخیره نمی‌شود

## چیدمان مورد انتظار

مسیرها با متغیر محیطی قابل تغییرند. پیش‌فرض اسکریپت‌ها:

```text
$MT5_WINE_ROOT/                 # پیش‌فرض: ~/mt5-wine-terminal
├── MT5/terminal64.exe          # پوشه نصب رسمی و portable؛ داخل Git نیست
├── prefix/                     # Wine prefix خصوصی؛ داخل Git نیست
├── wine-11.6/bin/wine          # یا WINE_BIN سفارشی
└── .vncpasswd                  # فایل رمز VNC با مجوز 600؛ داخل Git نیست
```

باینری MT5، installer، prefix، config حساب، لاگ، screenshot و فایل رمز را commit نکنید. لاگین را فقط دستی داخل ترمینال رسمی انجام دهید و قوانین بروکر/پراپ درباره VPS، دستگاه دوم و اتوماسیون را قبل از استفاده بررسی کنید.

## اجرای دستی

```bash
export MT5_WINE_ROOT="$HOME/mt5-wine-terminal"
export DISPLAY=:99
./mt5-wine-terminal/scripts/run-terminal.sh
```

## نصب واحدهای systemd

پیش‌نیازها: `Xvfb`، ‏`openbox`، ‏`x11vnc`، ‏`websockify` و فایل‌های noVNC در `/usr/share/novnc`. ابتدا رمز VNC را محلی بسازید:

```bash
mkdir -p "$HOME/mt5-wine-terminal"
x11vnc -storepasswd "$HOME/mt5-wine-terminal/.vncpasswd"
chmod 600 "$HOME/mt5-wine-terminal/.vncpasswd"
```

سپس قالب‌ها را با کاربر و مسیرهای خودتان render و نصب کنید:

```bash
sudo MT5_WINE_ROOT="$HOME/mt5-wine-terminal" \
  MT5_WINE_USER="$USER" MT5_WINE_HOME="$HOME" \
  ./mt5-wine-terminal/scripts/install-systemd.sh
sudo systemctl enable --now mt5-xvfb.service mt5-openbox.service \
  mt5-x11vnc.service mt5-novnc.service mt5-terminal.path
```

`install-systemd.sh` فقط واحدها را نصب و `daemon-reload` می‌کند؛ سرویس‌ها را خودکار enable/start نمی‌کند. VNC و noVNC عمداً فقط localhost هستند. برای دسترسی راه دور از SSH tunnel یا شبکه خصوصی امن استفاده کنید و پورت‌ها را مستقیم روی اینترنت باز نکنید.

## بررسی

```bash
bash mt5-wine-terminal/test/check-templates.sh
systemctl status mt5-xvfb mt5-openbox mt5-x11vnc mt5-novnc mt5-terminal
ss -ltnp | grep -E ':(5900|6080)\b'
```

خروجی `ss` باید bind محلی را نشان دهد. این ماژول هیچ سفارش یا تغییری در حساب انجام نمی‌دهد.
