# lawyerAI

[Русский](README.md) · **English**

lawyerAI answers questions about court practice using the court decisions and statutes in your own database. A lawyer asks in plain words, for example "Can the boundaries of a land plot be clarified if its area grows by more than 10%?", and gets an analysis with example cases, verbatim quotes and links to the decisions.

Who it is for: lawyers who need to find similar cases quickly, and developers building court practice search for their own country or field. One jurisdiction is connected so far (Russia), with seven areas of civil cases: land, housing, family, inheritance and labour disputes, consumer protection, contracts and obligations. The interface, prompts and answers are in Russian.

**Court decisions and a ready-made database are not part of this repository.** You load them yourself, see [Loading laws and decisions](#loading-laws-and-decisions). The decision texts in the test files are anonymised, and the sample corpus `pnpm ingest:sample` is entirely invented.

![A chat answer: the gist, how courts decide, links to cases](docs/screens/chat-answer.png)

<details>
<summary>Start screen</summary>

![Start screen with example questions](docs/screens/chat-start.png)

</details>

## Two modes

| | Quick chat (`/`) | Detailed report (`/detailed`) |
|---|---|---|
| What you get | A streamed answer: the gist, how courts decide, examples, norms, what to do; you can ask follow-ups | Scenarios, outcome shares with confidence intervals, factors, quotes, limitations |
| How it works | Searches fragments of decisions and articles of law, then one model writes the answer | Searches until saturation, builds a scenario map, computes shares in code, synthesises, checks quotes, runs a critic |
| Model calls | One cheap (area and search query) and one strong | Many |
| What the database needs | Decisions and norms | Also "case cards" extracted from the decisions by models (paid) |
| Time and price | Usually under a minute and under a cent per answer | Minutes; about $0.35 per report (an estimate from `.env.example`, depends on the models) |

There is also the decision database (`/cases`), with full-text search and reading of decisions without a language model, and the markup review page (`/review`), which lists cases where the models disagreed on the outcome.

## How an answer is made and why the quotes can be trusted

1. A cheap model picks the area of law (unless you chose it yourself) and writes the search query.
2. The search takes fragments of decisions and articles of law in their current edition: Postgres full-text search, plus vector search if embeddings are configured. Everything is filtered by country and area.
3. The model receives numbered fragments `[C#]` (up to 10 decisions, 2 fragments each) and articles `[N#]` (up to 7).
4. From here on only code works:
   - every quoted passage is searched for in the text of the decision it refers to (string comparison with normalised whitespace, quote marks, dashes and the letter "ё"); a long quote that is not found is removed, a short one loses its quote marks;
   - the court, case number and date come from the database, not from the model's answer;
   - a mention of an article that was not among those found is removed from the norms section or marked "(не проверено по базе)", "not checked against the database";
   - if there are no suitable cases, the answer says so directly and relies on the law alone.

What this does **not** guarantee: it is checked that the quote really is in the decision, but not that the model understood it correctly, nor that the case resembles yours. Open the decisions through the links.

In the detailed report, percentages and Wilson intervals are computed by code from the case cards; the model receives ready numbers. All instances of one dispute count as one vote. When n < 5, the report warns that there is little data.

## Architecture

```mermaid
flowchart LR
  subgraph Loading
    L[Sources of laws] --> I[Adapters and parsing]
    P[Decisions: folder, exports, crawlers] --> I
    I --> DB[(Postgres + pgvector)]
    DB --> X[Case cards: extraction and labelling by models]
    X --> DB
  end
  subgraph Query
    U[Browser, API, MCP] --> APP[Next.js]
    APP -->|chat| S[Search] --> M[One model] --> Q[Checks by code] --> APP
    APP -->|report| J[pg-boss queue] --> W[Worker: search, statistics, synthesis, critic]
  end
  DB --- S
  DB --- W
  M --- OR[OpenRouter]
  W --- OR
  X --- OR
```

More: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (in Russian).

## Quick start

You need an [OpenRouter](https://openrouter.ai/) key and model ids from its catalogue. Without them the site starts and the decision database works, but the chat and reports do not.

```bash
git clone https://github.com/GorOhanyan/lawyerAgent.git
cd lawyerAgent
cp .env.example .env
```

Fill in `.env`: `OPENROUTER_API_KEY`, `LLM_SYNTH_MODEL`, `LLM_EXTRACT_MODEL`, `LLM_COUNCIL_MODELS`, `LLM_CRITIC_MODEL`, `LLM_DECISION_MODEL`. All five model variables are required, even if you only need the chat.

### With Docker (recommended, also for a public server)

```bash
docker compose up -d --build                     # Postgres, migrations, site, worker
docker compose exec worker pnpm ingest:sample    # sample corpus (invented data)
docker compose exec worker pnpm db:analyze       # statistics for the query planner
```

The site is at http://localhost:3000. It listens on `127.0.0.1` only; before opening it to the network, read [Access and limits](#access-and-limits). If your user id is not 1000, set `DATA_UID` and `DATA_GID` in `.env`, otherwise the worker cannot write to `./data`.

> The full `docker compose` stack with the database could not be checked by hand before publication. The CI job "Docker image and compose" checks it; it had not run before publication. If something does not start, please open an issue.

To stop: `docker compose down` (the data stays in the volume; `-v` deletes it too).

**The sample corpus and real data belong in different databases.** `pnpm ingest:sample` loads invented decisions (the court name carries the mark "учебный пример", "training example") and an invented edition of law 218-ФЗ. Real laws and decisions need a separate empty database: an import into a database with the sample corpus is refused, and the sample corpus is not loaded into a database with other data. With Docker, `docker compose down -v` (deletes the whole current database) followed by `docker compose up -d` gives an empty one; without Docker, point `DATABASE_URL` at a new PGlite folder or a new Postgres database and run `pnpm db:migrate`.

### Without Docker

You need Node.js 22+ and pnpm 9 (`corepack enable`). Local work does not need a separate Postgres: [PGlite](https://pglite.dev/) is built in. Set in `.env`:

```bash
DATABASE_URL=pglite://./data/pglite
```

```bash
pnpm install
pnpm db:migrate
pnpm ingest:sample     # sample corpus
pnpm db:analyze
pnpm dev               # http://localhost:3000
```

To build and run outside development mode: `pnpm build && pnpm start`.

With `pglite://` only one process can open the database folder: stop the site before `pnpm ingest`. In this mode reports are built inside the site process and do not survive a restart. To run a separate worker, serve the database over the Postgres protocol and point `DATABASE_URL` at it:

```bash
pnpm db:serve          # first terminal: port 5433
# in .env: DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres
pnpm worker            # second terminal
pnpm dev               # third terminal
```

PGlite does not cancel queries that have started and ignores `statement_timeout`: the query of a visitor who has left runs to the end and delays everyone else. For a public server use PostgreSQL with pgvector (the Docker option or your own server: set `DATABASE_URL` and run `pnpm db:migrate`).

## Environment variables

The full list with comments is in [.env.example](.env.example). Variables already set in the environment take precedence over the `.env` file.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | `postgres://…` or `pglite://<folder>` |
| `OPENROUTER_API_KEY` | key of the only supported LLM provider |
| `LLM_SYNTH_MODEL` | the report text; by default the chat answer too |
| `LLM_CHAT_MODEL`, `LLM_CHAT_REASONING` | a separate chat model and its reasoning budget (optional) |
| `LLM_EXTRACT_MODEL` | extraction of case cards |
| `LLM_COUNCIL_MODELS` | the "council", comma-separated: models of different vendors, preferably three or more; the vendor is the part of the id before `/`, and two models of one vendor are a configuration error |
| `LLM_CRITIC_MODEL` | the report critic |
| `LLM_DECISION_MODEL` | cheap decisions: area of the question, relevance |
| `EMBEDDINGS_PROVIDER`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_API_KEY` | vector search (`voyage`, `cohere` or `openrouter`), dimension 1024; without them the search goes by words only |
| `EMBEDDINGS_TIMEOUT_MS` | how long to wait for the vector of the question (8000 ms by default); after that the search goes by words, and the chat says so |
| `RERANK_PROVIDER`, `RERANK_MODEL`, `RERANK_API_KEY` | reranking (optional) |
| `APP_PASSWORD`, `TRUSTED_IP_HEADER`, `RATE_LIMIT_*`, `MAX_CONCURRENT_ANSWERS` | access and limits |
| `APP_BIND`, `APP_PORT` | docker compose: address and port of the site on the host (`127.0.0.1:3000` by default) |
| `POSTGRES_PORT` | docker compose: database port on `127.0.0.1` (5432 by default) |
| `DATA_UID`, `DATA_GID` | docker compose: owner of the `./data` folder (1000 by default) |

User questions and fragments of decisions are sent to OpenRouter and to the embedding providers. Keep this in mind if the questions contain information about clients.

## Loading laws and decisions

With Docker, run these commands in the worker container: `docker compose exec worker pnpm …`; the project folder `./data` is available there as `/app/data`.

### Laws

From the official portal actual.pravo.gov.ru (editions of acts on civil cases; full texts of editions are available from 1 March 2022):

```bash
pnpm legislation:fetch     # download to data/legislation/actual, one request at a time with a pause; can be interrupted
pnpm legislation:import    # load into the database
pnpm legislation:verify    # check that the needed articles are found
pnpm provisions:embed      # vectors of articles (paid if embeddings are configured; --dry shows the volume)
```

ConsultantPlus or Garant exports (RTF, DOCX, HTML) from a folder: `pnpm ingest --j ru --legislation --source consultant --dir ./data/in` (or `garant`, `files`).

### Decisions

Your own files (PDF, DOCX, RTF, HTML, TXT):

```bash
pnpm ingest --j ru --d civil/land --source files --dir ./data/in
```

For ConsultantPlus and Garant exports use `--source consultant` or `garant`; the sites of these systems are not crawled. The `--embed` flag computes vectors right away, `--extract` extracts case cards (model calls, paid).

Crawlers of open sources are off until you enable them explicitly. **First read the terms of use of the site and make sure that your use complies with them and with the law.**

```bash
PRACTICE_SUDACT_ENABLED=true pnpm crawl:sudact --pages 2 --import     # sudact.ru
PRACTICE_KAD_ENABLED=true pnpm tsx scripts/crawl-kad.ts --pages 2 --import   # kad.arbitr.ru
```

With Docker, a variable set before `docker compose exec` does not reach the container; pass it with `-e`:

```bash
docker compose exec -e PRACTICE_SUDACT_ENABLED=true worker pnpm crawl:sudact --pages 2 --import
docker compose exec -e PRACTICE_KAD_ENABLED=true worker pnpm tsx scripts/crawl-kad.ts --pages 2 --import
```

The crawlers work in one thread with pauses, store the originals in `data/` and continue from where they stopped. Text in scans is not recognised.

After a bulk load run `pnpm db:analyze`. Decisions contain personal data to the extent that the source has not anonymised them: store and publish the database accordingly.

## Access and limits

**`APP_PASSWORD` is set.** All pages require signing in at `/login`; the cookie lasts 30 days, and changing the password ends all sessions. The API and MCP accept the same cookie or the header `Authorization: Bearer <APP_PASSWORD>`. Without signing in, only the `/login` page, static build files and `/api/health` are available.

**`APP_PASSWORD` is not set.** The site is open: this mode is for local work only. `/review` is read-only until `REVIEW_WITHOUT_PASSWORD=true` is set.

There is one password for the whole site, with no separate users or roles.

**Limits on paid requests** (chat, detailed report, MCP `practice_stats` and `search_cases`):

| Variable | Default | What it limits |
|---|---|---|
| `RATE_LIMIT_PER_MINUTE` | 10 | requests from one address |
| `RATE_LIMIT_PER_DAY` | 300 | requests of the whole site |
| `RATE_LIMIT_REPORTS_PER_DAY` | 20 | new detailed reports of the whole site, one counter for the site and MCP |
| `MAX_CONCURRENT_ANSWERS` | 4 | simultaneous chat answers and paid MCP calls |

`0` turns a limit off. The counters live in process memory: they reset on restart, and each process has its own.

`TRUSTED_IP_HEADER` is the header with the client address set by **your** proxy (Cloudflare: `cf-connecting-ip`; nginx, Caddy: `x-forwarded-for`). Without it, the per-minute limit and the limit on failed sign-in attempts are shared by all visitors.

**Before you publish the site:**

- a long random `APP_PASSWORD` (`openssl rand -base64 24`);
- `TRUSTED_IP_HEADER`;
- HTTPS on the proxy in front of the app;
- a spending limit on the OpenRouter key itself: it is the only limit that survives a restart.

About vulnerabilities: [SECURITY.md](SECURITY.md).

### API and MCP

| Address | What it does |
|---|---|
| `POST /api/chat` | streamed chat answer (Server-Sent Events) |
| `POST /api/query` | put a detailed report in the queue |
| `GET /api/queries/{id}/status` | state of a report |
| `GET /api/reports/{id}`, `…/export` | a report as JSON and as Markdown |
| `/api/mcp` | MCP (Streamable HTTP): `practice_stats`, `search_cases`, `get_case` |
| `GET /api/health` | state of the app and the database |

```bash
curl -N http://localhost:3000/api/chat \
  -H "content-type: application/json" \
  -H "authorization: Bearer <APP_PASSWORD>" \
  -d '{"question":"Как уточнить границы участка?","jurisdiction":"ru","domain":"civil/land"}'
```

## Commands

| Command | What it does |
|---|---|
| `pnpm dev` / `pnpm build` / `pnpm start` | the site |
| `pnpm worker` | background jobs: loading, cards, vectors, reports |
| `pnpm db:migrate` | apply migrations |
| `pnpm db:generate` | create a migration after a schema change |
| `pnpm db:serve` | serve PGlite over the Postgres protocol (port 5433) |
| `pnpm db:analyze` | refresh the statistics of the search tables after a bulk load |
| `pnpm ingest`, `pnpm ingest:sample` | load decisions and laws |
| `pnpm legislation:fetch` / `import` / `verify` | laws from actual.pravo.gov.ru |
| `pnpm provisions:embed` | vectors of articles |
| `pnpm provisions:relink --j ru` | re-link the norms in case cards without models |
| `pnpm proceedings:mark` | mark the type of proceedings |
| `pnpm regroup --j ru` | recompute how instances are joined into disputes (back up the database first; `--dry` only shows the changes) |
| `pnpm eval` | evaluation on the golden set (calls real models, paid) |
| `pnpm eval:golden` | check the golden set files (no models) |

## Checks

```bash
pnpm typecheck && pnpm lint && pnpm test   # no network and no paid calls
```

End-to-end tests run against a fake OpenRouter and a separate empty Postgres database with pgvector (they refuse to run on port 5433):

```bash
pnpm exec playwright install chromium
pnpm build
E2E_DATABASE_URL=postgres://user:password@localhost:5432/e2e pnpm exec tsx e2e/run.ts
```

CI (`.github/workflows/ci.yml`) checks types, the linter, tests, the build, migrations on Postgres and starting docker compose.

## Adding a country or an area of law

The core (`src/core`) knows nothing about the country or the field: everything comes from plugins.

**Area of law:** a folder `src/domains/<field>/<name>/` with `index.ts` (exports `definition`), `taxonomy.yaml`, `outcomes.yaml`, `card-schema.ts` and `prompts/`. The easiest way is to copy [src/domains/civil/land](src/domains/civil/land).

**Country:** a folder `src/jurisdictions/<code>/` with `index.ts` (exports `plugin`), `manifest.ts` (language, full-text search configuration, court hierarchy, case number format) and the adapters `legislation/` and `practice/`. See [src/jurisdictions/ru](src/jurisdictions/ru) for an example.

Then run `pnpm plugins:gen` and load the data. The chat prompts and interface texts are currently in Russian and written for a Russian lawyer; another country needs those changed too.

## Limitations

- An answer is no more complete than the database. If a case or an article is not in it, the system does not know about it. Reviews and Plenum rulings of the Supreme Court are not loaded automatically.
- Civil cases of the Russian Federation only. Coverage by courts, regions and years depends on what you loaded.
- The chat uses articles in their current edition, not in the edition in force on the date of your dispute.
- The model may misunderstand a decision or apply it to a dissimilar situation, even when the quote is real.
- Without embeddings the search goes by words only and is worse at finding cases described in other terms.
- After a database restart the first question may take long while data is read from disk. The chat waits for the search for at most 45 seconds and then shows an error saying that the database search took too long.
- On PGlite the time of full-text search grows quickly with the length of the query: in the largest area of the development database (49 thousand fragments) 100 characters took about 2 s, 400 took 6 s, 1000 took 26 s. That is why the search query is cut to 400 characters. These measurements were not made on PostgreSQL.
- The limit counters live in memory and reset on restart.
- The golden set (40 questions) is a draft and has not been checked by a lawyer. `pnpm eval` metrics without a reference are marked "не измерено" ("not measured") in the report.
- The chat dialogue is stored only in the browser (localStorage).

## Not legal advice

lawyerAI is a tool for search and analysis. Its answers are not legal advice and may be incomplete or wrong. Check decisions and norms against the primary sources and consult a lawyer. The authors are not responsible for the consequences of decisions made on the basis of the system's answers.

## Contributing and licence

How to propose a change: [CONTRIBUTING.md](CONTRIBUTING.md) (in Russian).

The licence is [GNU AGPL-3.0](LICENSE). You may use, modify and distribute the code. If you distribute a modified version or let people use one over a network (for example as a website), offer them its source code under the same licence.

The IBM Plex Sans and PT Serif fonts are in the repository (`src/app/fonts`) under their own SIL Open Font License, separate from the project licence: [IBM Plex Sans](src/app/fonts/ibm-plex-sans-OFL.txt), [PT Serif](src/app/fonts/pt-serif-OFL.txt).
