# Get notified in Telegram

We use telegram to send you the update status.

Each run is reported in a single message that is edited as the run progresses: scraping status, a summary of the scraped transactions and one row per storage. By default, when Telegram is configured and its bot is initialized with a chat ID, a self-contained `report.html` is sent at the end of every run with the final status, full errors, and failure screenshots embedded. The report works offline; long sections and screenshots can be expanded in a browser. To understand update bursts and rate limiting, enable `DEBUG=moneyman:report`: a single `report stats {...}` line (renders, requests, skipped unchanged renders, 429s, largest burst of mutations) is logged at the end of each run.

Set `options.notifications.telegram.sendReportFileToTelegram` to `false` to skip the HTML attachment, including HTML rendering, screenshot embedding, and reading logs for the report. Status notifications and report stats remain enabled. Captured logs can still be sent as a standalone file when `sendLogFileToTelegram` is enabled; set both options to `false` to receive neither attachment. Without an available initialized Telegram bot and chat ID, no report attachment is generated or sent.

The HTML report shows compact run details, including a localized short start date and time (hover for the full timestamp), and account/storage tables without repeating account results as scraper status. Expand a failed account or storage's status to see its full error; errors wrap within stable table columns. Storage tables show **Name**, with the destination beneath it when available, **Status**, and one wrapping **Summary** with every transaction count (including zeroes) and save time; step progression appears underneath as a compact flow, and wide tables scroll horizontally. **Transactions (N)** displays immediately as a scrollable table with sticky headers, using your browser's short date format (hover for the full timestamp). **Search transactions** filters all displayed columns using the same wildcards as log search and updates the visible count. Date, Amount, and Account header buttons toggle ascending/descending order; invalid dates stay last and tied values retain original order. Filtering preserves your chosen sort. The **Download transactions as JSON** icon always saves every original transaction from successful accounts in original order, augmented with `companyId` and `accountNumber`, as `transactions.json`, regardless of filtering or sorting. Screenshots appear below the account results in **Accounts** only when image data is available, collapsed by default under **Screenshots (N)**, including on runs without account results. Expand them for small uncropped thumbnails, then click a thumbnail for a full-size dialog; close it with **Close screenshot**, Escape, or a click outside.

**Diagnostics** opens as a chronological timeline of complete log messages, operation milestones, and exceptions. Expand an event for its multiline message, stack trace, and inherited attributes. Select a trace/run or operation (including descendants by default), or combine company, configured account index, storage, namespace, and record-type filters. The operation hierarchy shows recorded span durations and status and keeps ancestor context visible. Unscoped records and missing parents are labeled explicitly; warnings identify dropped events and malformed input.

Search is case-insensitive with Excel-style wildcards: `*` matches any sequence and `?` one character; `~*`, `~?`, and `~~` escape them. Diagnostics search matches whole events, including across line endings, and attribute values. **Download diagnostics JSON** saves the complete normalized history; **Download original OTLP** preserves the original structured input, including malformed lines. Downloads are never filtered.

**Raw console output** is separate from structured diagnostics. Its **Filter logs** search (also available in legacy text-only reports) matches individual physical lines and highlights matches without crossing line endings. **Download logs** always saves the complete original console text as `logs.txt`, including whitespace and line endings.

All report styles and scripts are inline and work without a network connection. A Content Security Policy blocks network resource loads and connections, permits only the report's hash-approved scripts and styles, and allows embedded screenshot images. It does not restrict top-level navigation or user-initiated downloads.

Setup instructions:

1. Create your bot following [this](https://core.telegram.org/bots#creating-a-new-bot)
2. Open this url `https://api.telegram.org/bot<TELEGRAM_API_KEY>/getUpdates`
3. Send a message to your bot and find the chat id

```typescript
options: {
  notifications: {
    telegram?: {
      /**
       * The super secret api key you got from BotFather
       */
      apiKey: string;
      /**
       * The chat id
       */
      chatId: string;
      /**
       * Enable OTP (One-Time Password) support for 2FA authentication.
       * When enabled, the bot will ask for OTP codes via Telegram during scraping.
       * @default false
       */
      enableOtp?: boolean;
      /**
       * Maximum time in seconds to wait for OTP response from user.
       * @default 300 (5 minutes)
       */
      otpTimeoutSeconds?: number;
      /**
       * Send the offline HTML report to Telegram.
       * @default true
       */
      sendReportFileToTelegram?: boolean;
      /**
       * Send captured logs: inside the report, with a standalone fallback if they cannot be included or delivered.
       * Set false to omit logs from Telegram. Requires secure logging.
       * @default true
       */
      sendLogFileToTelegram?: boolean;
      /**
       * Minimum time in milliseconds between edits of the status message.
       * Values below 250 are raised to 250 to stay within Telegram's rate limits.
       * @default 500
       */
      updateIntervalMs?: number;
    };
  };
};
```

## Commands

When moneyman runs in [long running mode](../README.md#long-running-mode)
(`MONEYMAN_LONG_RUNNING=true`) it stays connected to Telegram and listens for commands.
Only the configured `chatId` can use them — messages from any other chat are ignored.

| Command              | Description                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------- |
| `/scrape [scrapeId]` | Run a scrape now, optionally for one named login ID (`/fetch` is an alias)                         |
| `/scrape_accounts`   | Show buttons that immediately scrape a named login ID                                              |
| `/scrape_failed`     | Retry eligible failed login IDs from the latest finished run                                       |
| `/refresh_secrets`   | Refresh the secret-provider configuration without starting a scrape                                |
| `/help`              | List the currently available commands                                                              |
| `/status`            | Report whether a scrape is running, how the last one ended and when the next scheduled run happens |

`/scrape` replies immediately, then progress and the summary are sent to the same chat while the
scrape runs. Errors and screenshots are included in the final HTML report. Automatic runs are configured with
[`options.scheduling.cron`](../README.md#other-configurations).

Summaries and the HTML report identify named logins as `companyId · scrapeId` (for example,
`hapoalim · home-bank`); unnamed logins retain the provider name. Successful logins that return
no accounts are identified too. `/status` shows all failed login labels from the latest finished
run in full, listing repeated labels within the same provider only once.

Without an ID, `/scrape` uses the full configured scope. Everything after the single space following the command is one literal `scrapeId`, including spaces and Unicode (for example, `/scrape home account`); do not add quotes. Unknown or no-longer-allowed IDs are rejected, never replaced with a full scrape.

`/scrape_accounts` is available only with allowed named logins, `/scrape_failed` only with eligible failed logins, and `/refresh_secrets` only with a [secret provider](./secret-providers.md). Unavailable commands are hidden from the menu and cannot run even when typed manually.

`/refresh_secrets` fetches and validates bank/storage credentials and per-run settings without changing the running Telegram bot or schedule. Manual refreshes can run alongside scraping or other refreshes without changing an active scrape's configuration. Duplicate scrape requests still receive an already-running response.

## Using OTP 2FA with OneZero Accounts

If you have OneZero accounts that require 2FA authentication, you can enable OTP support:

1. **Enable OTP in your configuration**:

   ```json
   {
     "options": {
       "notifications": {
         "telegram": {
           "apiKey": "your-telegram-bot-token",
           "chatId": "your-chat-id",
           "enableOtp": true,
           "otpTimeoutSeconds": 300
         }
       }
     }
   }
   ```

2. **Configure your OneZero account with phone number**:

   ```json
   {
     "accounts": [
       {
         "companyId": "oneZero",
         "email": "your-email@example.com",
         "password": "your-password",
         "phoneNumber": "+972501234567"
       }
     ]
   }
   ```

3. **During scraping**: When a OneZero account requires 2FA, the bot will:
   - Send a message asking for the OTP code
   - Wait for you to reply with the code (4-8 digits)
   - Continue the scraping process automatically
