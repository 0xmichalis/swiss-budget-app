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

## Configuration

`.env.example` lists the settings you are most likely to need. `server/src/config.ts` has all of them.

- **`SELF_NAME_PATTERNS`**: your name as your banks write it, so transfers between your own accounts are not
  counted as spending.
- **`SALARY_PATTERNS`**: your employer's name, so its payments are recognised as salary.
- **Property and Pillar 3a** (optional): copy `server/config/property.example.json` to `property.local.json`, fill it
  in, then run `pnpm --filter server script src/db/seed-mortgage.ts` and `src/db/seed-pillar3a.ts`. You can also enter
  the figures in the app.
- **Saxo** (optional): create an app in the Saxo developer portal, set the `SAXO_*` values, then open
  `/api/saxo/connect` once to give consent. The app only reads from Saxo.

## Monthly report figures

The server calculates amounts, comparisons and both category shares (of spending and of income).
A dash indicates a missing or non-positive denominator. For commentary and report chat, the model
ranks server-written statements and suggestions. The server validates the selection and falls back
to calculated facts when the model is unavailable or returns invalid output. Questions outside
the report's available facts may go unanswered.

## Portfolio committee

Four AI roles rate a holding: Quality and value, Growth, Skeptic, and Portfolio risk. A fifth, the Chair, reads their
answers and sets the final view: buy, hold, sell, or no view. The page shows how each role voted, the strongest case
against the holding, and what would change the view. These are research suggestions, not financial advice, and nothing is traded.

It is off until you set `ANTHROPIC_API_KEY`. It only runs when you press **Rate**, which makes five model calls
billed to your key.

- **Evidence.** The committee cannot look anything up. It sees the holding's name, ISIN, ticker, type, price and share of your
  portfolio, plus the notes you type in. Without facts in the notes, expect it to take no view.
- **Rules.** Each role scores quality, valuation, growth, risk and sentiment from 0 to 10, with a separate confidence. The
  code, not the model, turns the weighted score into a view: buy from 7, sell up to 3.5, none when confidence is below 50%.
- **Agreement is weak evidence.** All roles use the same model and the same facts.
- **Your policy** (optional): copy `server/config/committee-policy.example.json` to `committee-policy.local.json` to set your
  horizon, a maximum position size and other constraints.
- **Changing the roles:** edit the files in `server/committee/`. Earlier ratings are then marked as outdated, as are those
  older than 28 days.

`COMMITTEE_MODEL` picks the model. The default, Claude Opus 5.6, needs an Anthropic account with 30-day data retention.

## Security and privacy

- Without a password the app only answers on this machine. To use it from anywhere else, set `AUTH_USERNAME` and
  `AUTH_PASSWORD` and put an HTTPS reverse proxy in front: the password is sent with every request and there is no
  limit on login attempts.
- The database is **not encrypted**. It holds your transactions and, if you connect Saxo, its refresh token. Protect and
  back up `server/data/` accordingly.
- Some features contact other services: exchange rates and share prices (Yahoo, or Finnhub with a key), Zerion
  (receives your wallet addresses) and Saxo. Ollama is used only on this machine unless you set
  `OLLAMA_ALLOW_REMOTE=true`.
- The committee sends the details listed [above](#portfolio-committee) and your policy to Anthropic, only when you press **Rate**. It
  does not send amounts, quantities or your other holdings.
- Statements, databases and `.env` files are ignored by git. Check `git status` before you commit anyway.

## Known limitations

- Unrealised profit uses today's exchange rate for the purchase price too, so it leaves out currency gains and losses.
- A broker PDF that lists nothing at all, not even cash, does not clear the old positions. One that lists only cash does.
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
  config.ts        every environment variable, typed
  parsers/         one statement importer per bank or broker
  services/        the calculations
  external/        clients for Saxo, Zerion, Yahoo, Finnhub, Anthropic and exchange rates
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
