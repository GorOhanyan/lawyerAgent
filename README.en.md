# lawyerAI

[Русская версия](README.md) (the full one)

lawyerAI answers questions about court practice from the court decisions and statutes in your own database. A lawyer asks in plain language and gets an explanation with example cases, verbatim quotes and links to the decisions. It currently covers one jurisdiction (Russia) and seven areas of civil disputes; the UI, prompts and answers are in Russian.

**Court decisions and a ready database are not part of this repository.** You load them yourself. Decision texts in the test files are anonymised; the sample corpus is synthetic.

![Chat answer](docs/screens/chat-answer.png)

## Two modes

- **Quick chat** (`/`): one cheap model call plans the search, one strong model writes a streamed answer.
- **Detailed report** (`/detailed`): a background pipeline with scenarios, outcome shares and Wilson intervals computed by code, factors, quotes and a critic model. Takes minutes and needs "case cards" extracted by models (paid).

## Why the quotes can be trusted

Code, not a model, searches every quoted span in the text of the decision it refers to (normalising whitespace, quote marks, dashes and «ё»); unverified quotes are removed or unquoted. Court, case number and date come from the database. This proves that a quote exists, not that the model understood the case correctly.

## Quick start

Requires an [OpenRouter](https://openrouter.ai/) key and model ids.

```bash
git clone https://github.com/GorOhanyan/lawyerAgent.git
cd lawyerAgent
cp .env.example .env   # OPENROUTER_API_KEY and all LLM_*_MODEL(S) variables
```

With Docker (recommended, also for a public server):

```bash
docker compose up -d --build
docker compose exec worker pnpm ingest:sample
docker compose exec worker pnpm db:analyze
# http://localhost:3000
```

The full Docker Compose stack has not been verified by hand; the CI `docker` job covers it and has not run yet.

Without Docker (Node.js 22+, pnpm 9; embedded PGlite, local use only): set `DATABASE_URL=pglite://./data/pglite` in `.env`, then

```bash
pnpm install
pnpm db:migrate
pnpm ingest:sample
pnpm db:analyze
pnpm dev
```

PGlite cannot cancel running queries and ignores `statement_timeout`; use PostgreSQL with pgvector for anything public.

`ingest:sample` loads invented decisions (their court names end with «учебный пример», Russian for "training example") and an invented edition of law 218-ФЗ. **Real data needs a separate empty database:** an import into a database that holds the sample is refused, and so is loading the sample next to other data. With Docker, `docker compose down -v` (deletes the whole database) followed by `docker compose up -d` gives an empty one; without Docker, point `DATABASE_URL` at a new PGlite folder or Postgres database and run `pnpm db:migrate`.

`LLM_COUNCIL_MODELS` must name models of different vendors (the part of the id before `/`); two models of one vendor are a configuration error.

## Before you expose it

Set a long random `APP_PASSWORD` (one password for the whole site; API and MCP accept it as a Bearer token), set `TRUSTED_IP_HEADER` for your proxy, use HTTPS and put a spending limit on the OpenRouter key: the built-in rate limits live in process memory and reset on restart. Questions and decision fragments are sent to the model providers. See [SECURITY.md](SECURITY.md).

Site crawlers are off by default; check the source site's terms before enabling one. In Docker pass the switch with `-e`: a variable set on the host does not reach `docker compose exec`.

```bash
docker compose exec -e PRACTICE_SUDACT_ENABLED=true worker pnpm crawl:sudact --pages 2 --import
```

After importing the legislation again, `pnpm provisions:relink --j ru` re-links the norms in the case cards.

## More

[Architecture](docs/ARCHITECTURE.md) (Russian) · [Contributing](CONTRIBUTING.md)

## Disclaimer and licence

This is a research tool, **not legal advice**. Answers may be incomplete or wrong; verify them against the primary sources.

The code is licensed under the [GNU AGPL-3.0](LICENSE): you may use, modify and distribute it. If you distribute a modified version or let people use one over a network (for example as a website), offer them its source code under the same licence. Separately from that, the bundled fonts in `src/app/fonts` are under the SIL Open Font License.
