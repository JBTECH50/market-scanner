# Market scanner with Telegram alerts (runs with your computer off)

Scans Deriv's forex, crypto and commodity prices and sends new signals to Telegram with entry, take profit and stop loss.
It checks chart patterns (breakouts) and smart-money setups (SMC order block, ICT sweep + OTE, SMC trend, SMC reversal).

## Set up on GitHub (free, about 10 minutes)

1. **Telegram bot.** In Telegram open @BotFather, send /newbot, copy the token. Open your bot and press Start.
   Get your chat ID: send the bot a message, open `https://api.telegram.org/bot<your token>/getUpdates` and copy the number after `"chat":{"id":`.
2. **Create a GitHub repository** (github.com, New repository). Public is best: scheduled runs are unlimited and your token stays hidden in Secrets. Private repositories have a monthly minutes limit.
3. **Upload the files.** Add file, Upload files: upload `scan.js` and `README.md`.
   Then Add file, Create new file, name it `.github/workflows/scan.yml` (typing the slashes creates the folders) and paste in the contents of `scan.yml` from this zip. Commit.
4. **Add your secrets.** Settings, Secrets and variables, Actions, New repository secret. Create two:
   `TELEGRAM_TOKEN` = your bot token, `TELEGRAM_CHAT_ID` = your chat ID.
   Never put the token inside a file.
5. **Turn on and test.** Open the Actions tab, enable workflows if asked, choose "Market scan", then Run workflow.
   After about a minute Telegram should show "Scanner connected". From then on every 15 minutes it scans and sends only new signals.

## Settings (edit in `scan.yml`)

| Setting | Meaning | Default |
|---|---|---|
| TIMEFRAME | candle size in seconds | 3600 (H1) |
| MIN_QUALITY | minimum quality for chart patterns | 65 |
| MARKETS | which Deriv markets to scan | forex, crypto, commodities |
| TIMEZONE | time shown in messages | Africa/Lagos |
| MAX_PER_RUN (optional) | most messages per scan | 10 |
| FIRST_RUN_SEND=1 (optional) | send the setups already open on the first run too | off |

## Good to know

- **Timeframe:** GitHub runs about every 15 minutes, sometimes later. That suits H1, H4 and D1. For M5 or M15 signals you need a machine that runs all the time (see below), because a breakout can come and go between checks.
- **No repeats:** `state.json` records what was sent, so you don't get the same signal twice. Do not delete it unless you want repeats.
- **If alerts stop:** GitHub can pause scheduled runs on a repository with no activity for 60 days. Open the Actions tab and re-enable the workflow.
- **Pending means limit order.** Pending signals are limit-order setups: place the order at Entry, and cancel it if the signal no longer shows or price has already run to the take profit.
- **Check your broker's price.** Prices are Deriv's feed. Avoid trading into major news, and test on demo before real money. Past results ignore spread and slippage.

## Running it on an always-on machine instead (any timeframe)

On a VPS, Raspberry Pi, or a host such as Render or Railway, with Node 22+:

```
export TELEGRAM_TOKEN=...  TELEGRAM_CHAT_ID=...  TIMEFRAME=900
node scan.js --loop
```
It rescans every 2 minutes (change with POLL_SECS). `node scan.js --test` sends a test message.
