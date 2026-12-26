# Swiss budget app

A self-hosted personal finance app for people who bank in Switzerland. Import statements from your bank and
broker, and see spending, budgets, investments, mortgage, Pillar 3a and net worth in CHF. Everything is stored
in one SQLite file on your own machine.

This is a personal project shared as is. The numbers can be wrong (see [Known limitations](#known-limitations));
check them against your statements. Nothing here is financial or tax advice.

## Features

- Monthly overview, budgets per category, subscriptions, upcoming bills and spending analytics
- Automatic categorisation from built-in rules and from how you labelled the same merchant before
- Joint accounts counted at 50%, shared bills, and bills spread over several months
- Net worth across cash, investments, crypto, property, mortgage and Pillar 3a
- Optional [portfolio committee](#portfolio-committee): AI second opinions on your holdings
- Work expenses, monthly reports, reconciliation and data quality checks

## Supported imports

| Source | File |
|---|---|
| ZKB (own and joint account) | CSV |
| Yuh (own and joint account) | CSV; portfolio PDF |
| Revolut | CSV, including the consolidated statement |
| Swisscard | CSV |
| Plasma One | CSV |
| ether.fi | CSV or XLSX |
| VIAC | portfolio PDF |
| Saxo | portfolio PDF, or the read-only OpenAPI |
| Interactive Brokers | read-only [Flex Web Service](#interactive-brokers) |
| Kraken | balances through the read-only API |

Before a portfolio PDF is imported, the app compares the rows it read with the total on the statement. If they
differ, it shows the gap and imports nothing unless you accept it. The current Saxo report has no total that covers
only the positions, so compare that one yourself.

Banks change their export formats without notice. If a file no longer imports, please open an issue with a
**made-up** sample, never a real statement.

## Run it

You need Node 22 or newer and [pnpm](https://pnpm.io) 10.

```sh
pnpm install
cp .env.example .env
pnpm db:migrate
pnpm dev
```

Open <http://localhost:5173>. The API listens on port 3001.

### Docker

```sh
cp .env.example .env.docker   # then set AUTH_USERNAME and AUTH_PASSWORD
docker compose up -d --build
```

Open <http://localhost:3001>. The database is in `server/data/`, and migrations run at every start.

## Database backups

SQLite can keep committed transactions in a separate write-ahead log. Copying just the database
file can miss them, even after shutdown. Use the online backup while the app is running.

For a local installation, run this from the repository root.

```sh
pnpm --filter server script src/scripts/backup.ts
```

For Docker, run this from the repository root with the app container running.

```sh
docker compose exec app node dist/scripts/backup.js
```

The command prints the new snapshot path. Each run creates a private directory next to the
configured database (`server/data/` by default, mounted at `/app/server/data/` in Docker).
Store the snapshot on separate encrypted storage. It includes any linked Saxo tokens.
It does not include [API keys entered in Settings](#api-keys). After a restore, enter them again or
copy `api-keys.json` yourself and run `chmod 600` on the copy.
Check the latest imported transactions and balances in an isolated restore before relying on it.

## Configuration

`.env.example` lists the settings you are most likely to need. `server/src/config.ts` has all of them.

- For passwordless use on a trusted machine, keep `HOST=127.0.0.1`. Even with `AUTH_DISABLED=true`,
  the server accepts only local Host headers (`localhost`, `127.0.0.1` or `[::1]`) on a loopback listener.
  This protection does not apply when you disable authentication on `0.0.0.0`, including inside Docker.
- **`SELF_NAME_PATTERNS`**: your name as your banks write it, so transfers between your own accounts are not
  counted as spending.
- **`SALARY_PATTERNS`**: your employer's name, so its payments are recognised as salary.
- **Property and Pillar 3a** (optional): copy `server/config/property.example.json` to `property.local.json`, fill it
  in, then run `pnpm --filter server script src/db/seed-mortgage.ts` and `src/db/seed-pillar3a.ts`. You can also enter
  the figures in the app.
- To track **Bitcoin**, add the extended public key (`xpub`, `ypub` or `zpub`) of each account on the Crypto page and press
  **Sync**. No API key is needed. Hardware wallets keep one account per address type, each with its own key. Multisig
  and testnet keys are not supported.
- For the optional **Saxo** integration, register a read-only app in the Saxo developer portal, enter its key and
  secret under [API Keys](#api-keys) and set the other `SAXO_*` values. Open `/api/saxo/connect` on the
  hostname in `SAXO_REDIRECT_URI` and finish consent in the same browser within ten minutes. Starting again
  replaces the pending consent in that browser.
- For optional **Kraken** balances, create an API key with only the `Funds permissions - Query` permission. Leave trading,
  withdrawal and every other permission off. Enter the key and secret under [API Keys](#api-keys), then press
  **Sync** on the Crypto page. Coins count as crypto and fiat as cash. If you entered your Kraken balance as a manual account
  before, set its `currentBalance` to 0 with `PATCH /api/accounts/:id` so it is not counted twice.

### API keys

Enter the Finnhub, Zerion, Kraken, Anthropic, OpenAI-compatible, Saxo and Interactive Brokers keys under **Settings → API Keys**. Changes apply
at once, also to scripts, without a restart.

- **A key set in the environment wins.** Settings shows it as set there and does not change it. Leave the
  variable blank to use the key entered in the app.
- **The keys are not encrypted unless you choose it.** They are in `api-keys.json` next to the database (`server/data/` by default),
  readable only by the user that runs the server, like a private `.env`. The app never shows them again.
- **Encryption (optional):** choose a password of at least 8 characters under **Encrypt with a password**. The app then
  asks for it after every restart. Until you enter it, services that need a stored key are off and the rest of the
  app works. Scripts such as `saxo-sync.ts` cannot use encrypted keys; set theirs in the environment.
  - A forgotten password cannot be reset. Stop the app, delete `api-keys.json` and enter the keys again.
  - This protects the file, for example in a copied folder. It does not protect against someone who controls the
    running server. The database and its Saxo tokens stay unencrypted, and older plaintext copies of the
    file can survive on the disk or in backups, so replace keys that may have been exposed.
- **They are not in database backups.** See [Database backups](#database-backups).
- **Damaged file:** the app ignores the stored keys, says so in Settings and refuses changes until you repair or delete the file.
- **Without a password on an open address** (`AUTH_DISABLED=true` with `HOST=0.0.0.0`), the app refuses to change keys.
- **Saxo:** changing or removing the app key or secret deletes the stored Saxo tokens. Connect again afterwards.

Addresses, models, access and remote-use settings stay in the environment, so nobody can use the app to send
a stored key to another server.

## Interactive Brokers

The app reads positions and cash from a Flex report, which cannot place orders. In Client Portal:

1. Under **Performance & Reports > Flex Queries**, create an **Activity Flex Query** with these sections.

   | Section | Options | Fields |
   |---|---|---|
   | Open Positions | Summary | Currency, Asset Class, Symbol, Description, ISIN, Report Date, Quantity, Mark Price, Position Value, Cost Basis Price, Level of Detail |
   | Cash Report | Currency Breakout | Currency, Ending Cash |

2. Set the format to **XML**, models to **Optional**, the period to **Last Business Day** and the date format to
   **yyyyMMdd**. Leave a breakout by day off.
3. Enable the **Flex Web Service** and generate a token. It expires after six hours unless you choose a longer validity.
4. Enter the token and the query ID under [API Keys](#api-keys) and press **Sync IBKR** on the Investments page.

To sync on a schedule, send `POST /api/ibkr/sync`. Snapshots carry the date of the report. A report that fails or lacks
a section or field changes nothing, and the message says what to fix. Without an exchange rate, positions count as 0
and cash at face value. Portfolio marks both, as well as futures and CFDs, which count as 0 because their reported value
is the size of the contract.

**Refresh Prices** looks up the ticker of each holding by ISIN on Yahoo, then by the IBKR symbol for US securities, then on
Finnhub, and stores it if its price is within
20% of the broker's. It also runs after an IBKR sync and when you open the page with old prices. Holdings
without a match keep the **Map** badge, where you can enter a ticker yourself.

## Portfolio committee

Four AI roles rate a holding: Quality and value, Growth, Skeptic, and Portfolio risk. A fifth, the Chair, reads their
answers and sets the final view: buy, hold, sell, or no view. The page shows how each role voted, the strongest case
against the holding, and what would change the view. These are research suggestions, not financial advice, and nothing is traded.

It is off until you add an Anthropic key under [API Keys](#api-keys) or choose a [ChatGPT plan](#chatgpt-plan). It only runs
when you press **Rate**, which makes five model calls, billed to your key or counted towards your plan.

- **Evidence.** The committee cannot look anything up. It sees the holding's name, ISIN, ticker, type, price and share of your
  portfolio, plus the notes you type in. Without facts in the notes, expect it to take no view.
- **Rules.** Each role scores quality, valuation, growth, risk and sentiment from 0 to 10, with a separate confidence. The
  code, not the model, turns the weighted score into a view: buy from 7, sell up to 3.5, none when confidence is below 50%.
- **Agreement is weak evidence.** All roles use the same model and the same facts.
- **Your policy** (optional): copy `server/config/committee-policy.example.json` to `committee-policy.local.json` to set your
  horizon, a maximum position size and other constraints.
- **Changing the roles:** edit the files in `server/committee/`. Earlier ratings are then marked as outdated, as are those
  older than 28 days.

`COMMITTEE_MODEL` picks the Anthropic model. The default, Claude Opus 5.6, needs an Anthropic account with 30-day data retention.

## Budget AI

Report chat, monthly commentary and dashboard insights share one model. The same model can categorise
transactions via `POST /api/ai/categorize` and `POST /api/ai/categorize-batch` when rules have no match.
The app's auto-categorise button uses only rules and merchant history. Budget AI is off by default.
The portfolio committee has its own settings.

For monthly reports and report chat, the server calculates amounts, comparisons and both category shares
(of spending and of income). A dash indicates a missing or non-positive denominator. The model ranks
server-written statements and suggestions using structured output. Its own prose is never displayed in
these two views. A provider that cannot return a valid selection gets the same rule-based fallback as
an offline model. Questions outside the report's available facts may go unanswered.

For a local OpenAI-compatible server running on port 8080 with the model alias `qwen4`, set these
values in `.env` and restart the app server.

```dotenv
OPENAI_COMPATIBLE_BASE_URL=http://127.0.0.1:8080/v1
OPENAI_COMPATIBLE_MODEL=qwen4
```

Use the API root and exact model ID for your server. The app sends non-streaming requests to
`/chat/completions` with `max_completion_tokens` and reads the first reply's text.
If the server requires a bearer token, enter it under [API Keys](#api-keys).

A reasoning model can spend its token budget before returning an answer. If your
server supports `reasoning_effort: "none"`, you can disable reasoning for either
task independently. Both settings default to `false`.

- `OPENAI_COMPATIBLE_DISABLE_CATEGORY_REASONING=true` reserves 30 tokens for a category label.
- `OPENAI_COMPATIBLE_DISABLE_REPORT_RANKING_REASONING=true` reserves 512 tokens for selecting
  statement IDs in monthly commentary and report chat.

Other requests keep the server's default.

Settings shows **Model listed** when `/models` includes the configured ID. This check does not send
a prompt. If the server omits the model list, Settings shows **Configured** and chat can still work.
In Docker, use `.env.docker` and a host reachable from the container. Loopback addresses inside the
container refer to the container itself.

To use Ollama, leave both OpenAI-compatible fields above blank and set `OLLAMA_URL` to
`http://localhost:11434` for a local installation. Setting either compatible field selects
that provider and requires both fields. The app never retries a failed request with another provider.

## ChatGPT plan

Budget AI and the committee can each use a ChatGPT plan instead of an API key. Calls count towards the plan's Codex limits.

1. Install the [Codex CLI](https://learn.chatgpt.com/docs/non-interactive-mode) on the machine that runs the server.
2. For the committee, choose **ChatGPT plan** under **Settings → API Keys → Committee AI**. For budget AI, set
   `BUDGET_AI_PROVIDER=chatgpt` in `.env` and restart the app server.
3. Settings then shows a sign-in command. Run it in a terminal on that machine and reload the page. The login belongs to this
   app and is separate from your own Codex login.

Settings also has the model, which both use. Changes apply at once and are stored in `ai-settings.json` next to the database.
`COMMITTEE_PROVIDER` and `CHATGPT_MODEL` in the environment win over them. Set `CODEX_PATH` to the full path if the server
does not find `codex`. The Docker image does not include the CLI.

Codex is a coding agent, so the app runs it without a shell, web search or your own Codex instructions. The app ignores
OpenAI API keys, refuses a login that uses one, and never retries with another provider. Budget AI can take several
seconds per answer, including for each monthly report.

## Security and privacy

- Set both `AUTH_USERNAME` and `AUTH_PASSWORD` in production and when binding outside loopback.
  The server refuses to start without them unless you explicitly opt out with `AUTH_DISABLED=true`.
  Passwordless loopback listeners still require a local Host header (`127.0.0.1`, `localhost` or `[::1]`).
  This check does not protect a listener bound to `0.0.0.0`, including the Docker container.
  Keep the app private. For remote use, put an HTTPS reverse proxy with login throttling in front.
  The browser sends the password on every request.
- The database is **not encrypted**. It holds your transactions and, if you connect Saxo, its refresh token. Protect and
  back up `server/data/` accordingly. API keys entered in Settings are in the same folder, unencrypted unless you [choose a password](#api-keys).
- Some features contact other services: exchange rates and share prices (Yahoo, or Finnhub with a key), Zerion
  (receives your wallet addresses), Kraken, Saxo and Interactive Brokers. Bitcoin balances and prices come
  from blockchain.info, which receives the addresses derived from your key and can link them to each other, but never
  receives the key.
- With [budget AI](#budget-ai) enabled, categorisation and chat can send transaction details and questions
  to the model. Dashboard insights use balances. **Each monthly report fetch**, including archiving,
  sends spending and merchant names for commentary and may incur a charge with a paid provider.
  Local requests bypass proxies. The app refuses redirects. A remote OpenAI-compatible provider requires
  HTTPS and `OPENAI_COMPATIBLE_ALLOW_REMOTE=true`. Remote Ollama requires `OLLAMA_ALLOW_REMOTE=true`.
- The committee sends the details listed [above](#portfolio-committee) and your policy to Anthropic, or to OpenAI with a ChatGPT plan, only when you press **Rate**. It
  does not send amounts, quantities or your other holdings.
- With a [ChatGPT plan](#chatgpt-plan), prompts go to OpenAI under the data settings of your ChatGPT account.
  `server/data/codex/auth.json` holds the login. Treat it like a password.
- Statements, databases and `.env` files are ignored by git. Check `git status` before you commit anyway.

## Known limitations

- Unrealised profit uses today's exchange rate for the purchase price too, so it leaves out currency gains and losses.
- A broker PDF that lists nothing at all, not even cash, does not clear the old positions. One that lists only cash does.
- Kraken balances without a CHF, USD or EUR price on Kraken, and tokenized assets (`.T`), show as unpriced and are
  left out of the totals.
- A Bitcoin sync stops after at least 20 unused addresses in a row, like most wallets. It checks at most 1,000 receiving
  and 1,000 change addresses per address type and fails if that is not enough.
- Only Swisscard bills are recognised as credit card payments. Bills of other cards count as spending.

## Development

```sh
pnpm check                              # typecheck, lint and tests
pnpm build
pnpm --filter server db:generate        # new migration after editing server/src/db/schema.ts
```

```
client/src/        React, Vite, TanStack Query, shadcn/ui
server/src/
  app.ts           middleware and routes
  config.ts        every setting, typed
  utils/           helpers; key-store.ts holds the API keys that Settings can change
  parsers/         one statement importer per bank or broker
  services/        the calculations
  external/        clients for Saxo, Interactive Brokers, Zerion, Kraken, blockchain.info, Yahoo, Finnhub, Anthropic, ChatGPT and exchange rates
  db/              Drizzle schema (migrations are in server/drizzle/)
server/committee/  the committee's roles and their weights
```

To try a change without touching your own data, point `DATABASE_PATH` at a copy of the database and run on other ports:

```sh
PORT=3101 DATABASE_PATH=/path/to/copy.db pnpm --filter server dev
VITE_PORT=5273 VITE_API_TARGET=http://127.0.0.1:3101 pnpm --filter client dev
```

Tests and fixtures must use invented data only.

## License

[MIT](LICENSE)
