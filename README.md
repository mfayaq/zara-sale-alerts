# zara-sale-alerts

Telegram alerts for Zara India sale items that meet a minimum discount.

An unofficial personal tool. It is not affiliated with Zara or Inditex. It reads the same public JSON the Zara India website uses, so it may stop working or be restricted at any time. Check Zara's terms before using it.

## How it works

- A GitHub Actions workflow (`.github/workflows/zara-sale-runner.yml`) runs on manual dispatch.
- `runner/src/run.js` reads the India category tree, finds the SALE section under Woman, Man and Kids, and fetches each of its categories in one request per category.
- Items at or above the threshold are grouped into one Telegram message per category, with prices, discount and in-stock sizes.
- Items at or above the higher threshold go out first in their own 🔥 message.
- Alert state lives in `seen.json` on a separate `state` branch, so an item is sent once and only re-sent when its discount goes up.
- Optional back-in-stock alerts are controlled by `restockAlerts`.
- The workflow takes one optional `filter` input: comma-separated `section:category` pairs (a sale category id as `--list-categories` prints it, or `*` for a whole section). Blank runs every category, which is what the schedule always sends. A filtered run only fetches and considers the categories it names; thresholds, dedup and message format are unchanged.
- The workflow also takes an optional `mode` input. `new` (the default) sends only items that were never alerted or whose discount went up - exactly what the schedule sends. `all` sends every item at or above the discount, ignoring what was already alerted, and lifts the first-run cap of 20 per section. Sizes are fetched for every item it sends, one request each, so an `all` run over the whole sale takes several minutes.
- Every run writes `categories.json` next to `seen.json` on the `state` branch: the sale categories it resolved from the live tree, with their labels. That is what the Telegram control bot lists, so the panel follows a season change instead of a hand-kept list.

No dependencies. Node 20 (the version the workflow pins) has everything it needs.

## Setup

Add these repository secrets (Settings > Secrets and variables > Actions):

- `TELEGRAM_BOT_TOKEN` - token of your own bot, from BotFather
- `TELEGRAM_CHAT_ID` - the chat that receives alerts

Run the workflow once with `dry_run` enabled to check counts without sending messages or writing state.

## Configuration

`runner/config.json`:

- `defaults.minDiscount` (60) and `defaults.highDiscount` (70) - the alert threshold and the high-priority threshold.
- `sections[].categories` - per-category overrides, for example
  `"I2024R-MUJER-VESTIDOS": { "label": "DRESSES", "minDiscount": 50 }`.
  A category can be keyed by its category key or by its label; the label keeps working after a season change, the key does not.
- `sections[].firstRunLimit` (20) - how many matches to send on a section's first run, so switching the bot on does not flood the chat. `all` sends every match.
- `restockAlerts`, `restockWindowDays` (7), `maxRestockChecks` (300) - back-in-stock alerts, limited to items alerted in the last few days so a run stays a few minutes long.
- `delayMs` (400) - pause between requests.
- `marketPath` (`in/en`) and `storeId` (`11744`) - the India market.

## Checking what will be scanned

```
node runner/src/run.js --list-categories
```

Prints the SALE category ids, keys and labels the runner resolves for each section. Use it after a season change: Zara renames sale categories every season, and this shows what the config overrides should point at.

## Failures

The run fails loudly, and the workflow goes red, when:

- Zara answers 403, 429 or 503 to any request (an Akamai block, rather than "nothing new").
- A category returns 3,000 products, which is the API's cap, so the list may be truncated.
- More than three categories fail inside a section.
- No section has a sale node at all.

A single category that answers 500 (Zara's personalised "Selected for you" spaces do this) or a product that has been delisted is skipped with a warning.

## Schedule

Not in the workflow file, on purpose. The same external `cron-job.org` job that triggers the H&M bot can dispatch this workflow with `workflow_dispatch`, which keeps the timing in one place.
