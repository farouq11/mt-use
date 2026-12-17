# Capability map

`mt-use` is a direct Node.js WSS protocol client. The public method names remain API-shaped for agent compatibility, but this is not the official MetaTrader5 package and unsupported protocol features return structured `UNSUPPORTED` errors.

| Method / feature | Direct WSS | Mock | CLI / SDK |
|---|---:|---:|---|
| account profiles (Add Account) | Yes, registry only | Yes | `account add/list/select/remove/show`, SDK `accountAdd/...` |
| initialize / discovery + hello | Yes | Yes | `discover`, `initialize` |
| login / logout / shutdown | Yes | Yes | `login --yes`, `logout --yes` |
| ping / heartbeat / reconnect | Yes | n/a | SDK backend |
| version / last_error / terminal_info | Yes, client-side | Yes | `version`, `last-error`, `terminal` |
| account_info + equity/margin summary | Yes | Yes | `account` |
| symbols_total / symbols_get | Yes | Yes | `symbols` |
| symbol_info | Partial decoded specs | Yes | `symbol SYMBOL` |
| symbol_info_tick / live quote | Yes, subscription | Yes | `quote SYMBOL` |
| symbol_select subscribe | Yes | Yes | `select SYMBOL` |
| symbol_select unsubscribe | No | Yes | structured unsupported |
| market_book_add/get/release | No | Yes | structured unsupported |
| copy_rates_from/from_pos/range | Yes | Yes | `candles` |
| copy_ticks_from/range historical | No | Yes | structured unsupported |
| orders_total/get | Yes | Yes | `orders` |
| positions_total/get | Yes | Yes | `positions` |
| history_orders/deals total/get | Yes | Yes | `history-orders`, `history-deals` |
| order_calc_margin/profit | No | Yes | structured unsupported |
| order_check server-side | No | Yes | structured unsupported |
| order_send market | Yes | Yes | `buy`, `sell`, raw `order-send` |
| pending limit/stop/stop-limit | Yes | Yes | `pending` |
| modify position SL/TP | Yes | Yes | `modify-position` |
| modify pending | Yes | Yes | `modify-order` |
| cancel pending | Yes | Yes | `cancel` |
| close partial/full | Yes | Yes | `close [--volume]` |
| true close-by | No | Yes | structured unsupported |

## Protocol limits

- The broker must expose a compatible WSS terminal endpoint for the exact trade server.
- Host discovery verifies the HTTPS terminal announcement and server name before login. TLS verification cannot be disabled.
- Symbol info currently decodes contract size, trade mode, volume min/max/step, digits, sessions, and derived tick size/value. Stops level and filling mode are not decoded and are reported as `0`/unknown rather than invented.
- Account equity/margin are summarized from the account record and open-position profit/margin. Position margin is estimated from volume, contract size, current price, and leverage when leverage is known.
- Commission, swap, and fee offsets were not reliably decoded in the observed records and are not exposed as authoritative values.
- Magic number is not present in the observed trade payload; comments and idempotency keys carry intent identity locally.
- Account creation, deposits/withdrawals, password changes, chart objects, Strategy Tester, Expert Advisors, indicators, and GUI settings are outside this protocol client.

## Account profiles and native login status

- Account profiles store broker/company, server, login, transport (`web-terminal` or `native`), native login protocol (`auto`, `legacy`, or `fb80`), optional host/endpoint and a credential reference (private 0600 file, Secure Vault opaque reference, or runtime env name). Raw passwords are rejected and never stored or printed. The registry is 0600/atomic; removal needs explicit confirm and credential/session deletion needs separate explicit flags. Existing `MT5_*` env configuration wins over profiles.
- Native LiteFinance profiles can be defined, but native credential use remains gated by `endpointVerified` plus per-login `allowCredentialUse`. Modern build-6230 servers reject the legacy native hello/auth with status 1035 and require the FB80 login protocol; mt-use now stops before sending any credential-derived auth frame (`MODERN_LOGIN_REQUIRED`) instead of falling through to the doomed legacy login. FB80 now has a modular fail-closed seam, explicit account-profile selection, fixture validator and retry classification, but the wire codec itself is not implemented until byte-exact hello/challenge/auth-proof/config-stream fixtures are available; explicit FB80 stops before opening/sending guessed bytes and never falls back to legacy.
