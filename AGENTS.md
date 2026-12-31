# lawyerAI — правила для агентов

Система аналитики судебной практики. Два режима:

- **Быстрый чат** (главная страница `/`, `POST /api/chat`, `src/core/chat`) — основной. Вопрос → поиск
  фрагментов решений и статей законов → ОДНА модель читает их и отвечает по-человечески потоком (обычно в пределах
  минуты). Без процентов и долей, без совета, критика и карты сценариев.
- **Подробная справка** (`/detailed`, `/reports`, воркер `report.answer`) — тяжёлый конвейер:
  сценарии, доли исходов (считает код), факторы, дословные цитаты, критик. Занимает минуты.

Как устроено: `docs/ARCHITECTURE.md`. Запуск, переменные окружения, доступ: `README.md`.

## Команды

```bash
pnpm install
cp .env.example .env              # заполнить OPENROUTER_API_KEY и все LLM_*_MODEL(S)
docker compose up -d postgres     # Postgres 16 + pgvector (или DATABASE_URL=pglite://./data/pglite)
pnpm db:migrate                   # применить drizzle/ к DATABASE_URL
pnpm dev                          # Next.js на :3000 (UI + app/api/* + app/api/mcp)
pnpm worker                       # pg-boss воркер (отдельный процесс; с PGlite — через pnpm db:serve)
docker compose up                 # всё сразу: postgres, migrate, app, worker

pnpm typecheck && pnpm lint && pnpm test   # обязательно перед коммитом
pnpm eval:golden                  # проверка файлов золотого набора, без моделей
pnpm build && E2E_DATABASE_URL=postgres://… pnpm exec tsx e2e/run.ts   # e2e: поддельный OpenRouter, пустая база
pnpm db:generate                  # после правки src/core/db/schema.ts -> новая миграция
pnpm db:analyze                   # статистика планировщика после массовой загрузки
pnpm regroup --j ru [--dry]       # пересчитать склейку инстанций (сначала копия базы)
pnpm provisions:relink --j ru [--dry]   # перепривязать нормы в карточках, без моделей
pnpm plugins:gen                  # пересобрать src/plugins/generated.ts (dev/build/test/typecheck делают это сами)
pnpm ingest --j ru --d civil/land [--source files --dir ./data/in]
pnpm eval                         # золотой набор на настоящих моделях (платно)
```

## Структура

```
src/app/                    Next.js: страницы, app/api/*, app/api/mcp
src/app/_lib/               обработчики запросов, доступ (access.ts), лимиты (limits.ts)
src/middleware.ts           проверка доступа и Content-Security-Policy
src/components/             UI (Tailwind)
src/core/types.ts           общие контракты: Report, BaseCaseCard, ParsedQuery, SourceRef
src/core/db/                Drizzle-схема (единственный источник истины), подключение, миграции
src/core/llm/               единый слой LLM: OpenRouter, модели из env, zod structured output, совет
src/core/ingest/            загрузка законов (legislation/) и решений (practice/)
src/core/chat/              быстрый чат: plan (направление + запрос), context (фрагменты и нормы), prompt,
                            quotes и postprocess (проверки кодом), run (оркестратор, события SSE)
src/core/extract/           карточки дел, разметка исхода советом, очередь проверки
src/core/retrieval/         гибридный поиск, rerank, насыщение, фильтр релевантности
src/core/{analytics,synthesis,verify}/   статистика, синтез, проверка цитат и критик
src/plugins/registry.ts     интерфейсы плагинов + реестр; generated.ts — автоген
src/jurisdictions/<code>/   manifest.ts, legislation/, practice/, index.ts (export plugin)
src/domains/<area>/<slug>/  taxonomy.yaml, outcomes.yaml, card-schema.ts, prompts/, index.ts (export definition)
src/worker/                 pg-boss: jobs.ts (имена и payload задач), tasks.ts, index.ts
scripts/                    CLI: загрузка, краулеры, обслуживание базы
drizzle/                    SQL-миграции (генерирует drizzle-kit; 0000 включает CREATE EXTENSION vector)
eval/                       golden/, run.ts, reports/
e2e/                        Playwright с поддельным OpenRouter
```

## Быстрый чат (основной режим)

- Один ответ = 1 вызов сильной модели (`LLM_CHAT_MODEL`, по умолчанию `LLM_SYNTH_MODEL`, стриминг через
  `llm.streamText`) + 1 дешёвый (`LLM_DECISION_MODEL`: направление и переформулировка запроса). Больше LLM-вызовов нет.
- Контекст модели: до 10 решений × до 2 фрагментов (≤1500 знаков) `[C#]` и до 7 статей `[N#]` (действующая редакция).
  Фильтр по `jurisdiction` + `domain` обязателен; нерелевантные решения отсекаются по векторной дистанции
  (без векторов — по словам запроса).
- Код, а не модель: ссылки `/cases/<id>?o=&l=#quote`, реквизиты дела (суд, номер, дата) из БД, проверка цитат
  строковым поиском по `decisions.text` (нормализация пробелов/кавычек), цитата у каждого примера и проверка номеров
  статей (`postprocess.ts`). Неподтверждённая цитата удаляется (длинная) или теряет кавычки (короткая).
  В тексте не остаётся `[C#]` и `[[…]]`.
- Нет подходящих дел → модель пишет «В базе похожих дел не нашлось» и отвечает по закону; код обнуляет счётчик
  и убирает ссылки на дела.
- Диалог хранится на клиенте (localStorage), историю клиент присылает в каждом запросе.
- Правила 1, 2 и 5 ниже (проценты, один голос, полнота/`limitations`) относятся только к режиму «Подробная справка».
  Правила 3, 4 (в части источника у утверждений о практике), 6, 7, 8, 9, 10 действуют везде.

## Правила (не нарушать)

1. **Проценты только из кода** (режим «Подробная справка»; в быстром чате процентов нет вообще). `share`, `ci_low`, `ci_high`, `n` считает `src/core/analytics`
   по `case_cards`. LLM получает готовые числа и не может их менять. Интервал — Wilson.
2. **Одно дело — один голос.** Инстанции одного спора склеены через `case_group_id`;
   считается `final_outcome` группы. Дубли отсекаются по `content_hash`.
3. **Цитаты дословно.** Каждая цитата — `decisions.text.slice(offset, offset + quote.length)`.
   Проверка строковым сравнением, не моделью.
4. **У каждого утверждения есть источник:** `case_id` или `provision_id` (`SourceRef`).
   Нормы — в редакции на дату решения (`valid_from <= date < valid_to`).
5. **Полнота:** редкие позиции (n=1) показываются отдельной строкой, ничего не схлопывается
   в «прочие»; сценарии без дел — в `uncovered_scenarios`; раздел `limitations` обязателен.
   Нет данных — пишем «по базе установить нельзя».
6. **Плагинная архитектура.** `src/core/**` не знает о стране и отрасли и не импортирует
   `@/jurisdictions/*` / `@/domains/*` (lint-правило). Всё через `getRegistry()`.
   Новая страна/направление = новая папка + `pnpm plugins:gen`.
7. **Все запросы фильтруются по `jurisdiction` и `domain`.**
8. **LLM только через `src/core/llm`.** Рантайм-провайдер — OpenRouter (`openai` SDK).
   Модели — только из env (`LLM_*_MODEL`, `LLM_COUNCIL_MODELS`), id в коде не хардкодим.
   - синтез текста справки — одна модель (`LLM_SYNTH_MODEL`);
   - совет (`council.vote` / `union` / `critique`) — разметка исхода, карта сценариев, критика;
   - `llm.decide()` — дешёвые yes/no / choice с вероятностью (Decisions API или chat fallback).
   Каждая попытка пишется в `llm_calls` (стоимость из `usage.cost` OpenRouter).
9. **Секреты только через env.** `.env` не коммитим; новые переменные добавляем в `.env.example`.
10. **Схема БД меняется только через `src/core/db/schema.ts` + `pnpm db:generate`.**
    Не правьте применённые миграции.

## Изменения

- Контракты (`src/core/types.ts`, `src/plugins/registry.ts`, `src/core/db/schema.ts`,
  `src/core/llm/*`) меняются осознанно: расширяйте, не ломайте; упомяните изменение в описании.
- Новые зависимости — только при необходимости и с объяснением.
- Тесты LLM-логики — с `MockProvider` из `src/core/llm/testing.ts`, без сети.
- Не коммитьте персональные данные: тестовые тексты решений обезличены или выдуманы.
