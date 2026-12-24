# ARCHITECTURE: opencode-live-review

Техническая архитектура V1. Все разделы, помеченные «подтверждено»,
проверены фактическими прогонами против OpenCode 2.6.6 (Windows 11):
модульные тесты (node --test), интеграционные прогоны в проекте-песочнице
через API и UIA-инспекцию живого OpenCode Desktop.

## 1. Обзор

Пакет `opencode-live-review` - один npm-пакет с тремя parts (штатная схема
OpenCode V2 plugins):

```
┌────────────────────────── OpenCode 2.6.6 ──────────────────────────┐
│                                                                     │
│  ┌─ Server (фоновый сервис) ─────────┐   ┌─ Desktop (Rune GUI) ───┐ │
│  │                                    │   │                        │ │
│  │  Server part «live-review»         │   │  GUI part «live-review»│ │
│  │  ┌──────────────────────────────┐  │   │  ┌──────────────────┐  │ │
│  │  │ collector: подписка на события│  │   │  │ floating panel   │  │ │
│  │  │ tool hooks execute.before/after│ │   │  │ (window.overlay) │  │ │
│  │  │ files: снимки + diff          │  │   │  │ tabs:            │  │ │
│  │  │ metrics: агрегация            │  │◄──┼──│  Diff/Timeline/  │  │ │
│  │  │ store: ctx.storage persist    │  │RPC│  │  Performance     │  │ │
│  │  │ rpc: методы + событие updated │  │◄──┼──│  state: sync     │  │ │
│  │  └──────────────────────────────┘  │   │  └──────────────────┘  │ │
│  └────────────────────────────────────┘   └────────────────────────┘ │
│           ▲                                             │            │
│           └── event stream (SSE /api/event) ────────────┘            │
│               (GUI также слушает rpc.live-review.* события)          │
└─────────────────────────────────────────────────────────────────────┘
```

**Почему сборщик на сервере, а не в GUI:**

1. Сбор не зависит от того, открыта ли панель/окно - наблюдение
   продолжается, данные копятся с начала сессии.
2. Одна копия состояния на сервер (изоляция от нескольких окон).
3. Персистентность (`ctx.storage`) переживает перезапуск GUI.
4. GUI остаётся тонким: тянет snapshot по RPC, подписывается на `updated`.
5. Тяжёлые вычисления (diff больших файлов) - вне UI-потока Desktop.

## 2. Источники данных (серверная часть)

### 2.1 Поток событий (`ctx.event.subscribe`)

Подписываемся только на нужные типы (проверено по OpenAPI v2.6.6,
110 типов событий):

| Событие | Данные | Использование |
|---|---|---|
| `session.created` | sessionID, projectID, location, parentID, agent, model, title | реестр сессий, дерево субагентов |
| `session.idle` | sessionID | конец хода, триггер сохранения |
| `session.execution.started/succeeded/failed/interrupted` | sessionID | длительность выполнения |
| `session.step.started` | agent, model{providerID,id,variant}, started | метрики запросов |
| `session.step.first-token` | sessionID, assistantMessageID | TTFT |
| `session.step.ended` | finish, cost(USD), tokens{input,output,reasoning,cache{read,write}}, files | метрики, итог шага |
| `session.step.failed` | error{type,message,status}, tokens | ошибки API |
| `session.usage.updated` | cost, tokens (накопительно) | сверка итогов |
| `session.retry.scheduled` | attempt, at, error | повторные запросы, rate limits |
| `session.compaction.started/ended/failed` | reason, tokens, cost | сжатие контекста |
| `session.tool.called` | sessionID, assistantMessageID, id, input, executed | начало действия Timeline |
| `session.tool.input.started/delta/ended` | … | (не обязательно для V1) |
| `session.tool.success` | content, metadata, executed | завершение действия |
| `session.tool.failed` | error, content | ошибки инструментов |
| `session.tool.progress` | … | (опц.) |
| `session.shell.started/ended` | shell, output{output,cursor,size,truncated} | терминалы сессии |
| `filesystem.changed` | file, event(add/change/unlink) | изменения ФС - только файлы во вкладках Desktop (см. 2.3) |
| `session.model.selected`, `session.agent.selected` | … | смена модели/агента |
| `permission.asked/replied` | … | (опц.) блокировки ожидания |

События несут `location` (directory, workspaceID) и `durable.seq` -
используем для фильтрации по проекту и порядка.

### 2.2 Хуки инструментов (`ctx.tool.hook`)

- `execute.before` (используется): имя инструмента (в событиях его нет) и
  «до»-состояние файлов, которые инструмент тронет (путь из input:
  `path`/`filePath`/`file`). Хук выполняется строго до исполнения -
  единственный надёжный способ получить настоящий before. Чтение файла
  с таймаутом 200 мс; при ошибке наблюдение продолжается.
- Завершение инструментов берётся из событий потока
  (`session.tool.success/failed`), а не из `execute.after`: события несут
  статус, ошибку и content, и не требуют дополнительного раунда хуков.

Хуки пассивны: только читают event/input, ничего не меняют
(в отличие от transform-хуков, которые мы не используем).

### 2.3 Наблюдение за ФС (подтверждено в рантайме)

**Критический факт (проверено по исходникам и зондом в рантайме):**
серверное событие `filesystem.changed` покрывает ТОЛЬКО файлы, открытые
во вкладках Desktop (watch регистрируется через
`POST /api/experimental/fs/watch` при открытии вкладки; до 256 на папку,
TTL 24 ч). Изменения через терминальные команды агента им не покрываются.

Поэтому основной источник для терминальных изменений - собственный
наблюдатель `node:fs.watch(recursive)` на каталог сессии
(`src/server/watcher.ts`): refcount на сессии, дебаунс 150 мс на путь,
ignore-паттерны (node_modules, .git, dist, build, target, __pycache__,
.ruff_cache и т.д.). Серверные `filesystem.changed`-события тоже
обрабатываются (для файлов во вкладках) - дедупликация через кэш
снимков и окна инструментов.

Сканирования всего проекта нет: читаем только конкретный изменённый файл.

### 2.4 Классификация изменений (origin)

- **tool** - файл изменён в окне выполнения инструмента-редактора
  (execute.before → execute.after того же call id).
- **terminal** - файловое событие (наблюдатель ФС или `filesystem.changed`)
  в окне выполнения терминального инструмента (running или завершённый
  ≤1.5 с назад, с `command` в input); привязка к конкретному вызову
  по времени, `originDetail` содержит callId.
- **external** - изменение вне окон инструментов (пользователь, сторонний
  процесс). В UI явно помечается «внешнее/неизвестно», агенту не
  приписывается.
- **rename (эвристика)** - unlink+add двух путей с идентичным содержимым в
  окне ≤2 c → пара помечается как вероятное переименование (пометка
  «эвристика»).

Дедупликация: если на путь, уже покрытый tool-записью, прилетает
`filesystem.changed` в пределах execution-окна + 1.5 с - событие игнорируется
(покрывается точной записью инструмента).

## 3. Модель данных (на сессию)

```ts
SessionState {
  sessionId, parentID?, projectID, directory, title?
  agent?, model?                     // текущие
  startedAt?, endedAt?
  tools: Map<callId, ToolRecord>     // Timeline
  steps: Map<assistantMessageID, StepRecord>  // модельные шаги
  usage?: { cost, tokens }           // накопительно из usage.updated
  retries: RetryRecord[]
  compactions: CompactionRecord[]
  changes: ChangeRecord[]            // Live Diff, seq-нумерованные
  files: Map<path, FileSnapshot>     // кэш «последнее известное содержимое»
  seq: number                        // монотонный счётчик событий
}

ToolRecord {
  id, tool, input (срез), status: running|success|error
  startedAt, finishedAt?, durationMs?
  sessionId, assistantMessageID, parentSessionID?  // субагент
  cwd?, command?                       // bash и т.п.
  exitCode?, error?: {type,message,status}
  files: string[]                      // затронутые пути
  outputSlice?                         // обрезанный + redacted
}

StepRecord {
  assistantMessageID, agent, model{providerID,id,variant}
  startedAt, firstTokenAt?, endedAt?, finish?
  tokens?: {input,output,reasoning,cache{read,write}}
  costUSD?, files?: string[]
}

ChangeRecord {
  id, seq, path, at
  status: created|modified|deleted|renamed
  origin: tool|terminal|external|unknown
  originDetail?: { tool, callId, sessionId }
  before?: string, after?: string      // с учётом порога размера
  added, removed                       // строки
  truncated?: boolean                  // файл больше порога
  note?: string                        // «пропущено промежуточное состояние» и пр.
}
```

Лимиты (конфигурируемые, `DEFAULT_SETTINGS`): максимум ChangeRecord на
сессию (500, ring-buffer со сбросом старых), максимум хранимых содержимых
на файл (256 КБ), кэш снимков - 2000 записей (вытеснение самых старых),
максимум инструментов/шагов на сессию (500), максимум сессий в storage
(20, неактивные с вытеснением; активные с running-инструментами не
вытесняются).

## 4. Diff-движок (`src/lib/diff.ts`, чистый)

- Нормализация переводов строк; split по строкам.
- Общий префикс/суффикс отбрасываются; середина - LCS (DP) с ограничением
  ячеек (≈4 млн): при превышении - fallback «замена блока» с пометкой
  `truncated`.
- Бинарные файлы: проверка по нулевому байту в первых 8 КБ - не
  дифифцируем, помечаем «binary».
- Пороги: файл > 1 МБ или > 20000 строк - только счётчики без полного
  diff (пометка).
- Выход: `hunks[]` с контекстом (3 строки по умолчанию), `added`, `removed`,
  и `patch` - стандартный unified diff (для `Diff.FromPatch` в GUI и для
  экспорта).
- Алгоритм детерминирован и покрыт тестами (включая edge cases: пустые
  файлы, только удаления, переименование=strategy deleted+created).

## 5. Redaction (`src/lib/redact.ts`, чистый)

- `isSecretPath(path)`: `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`,
  `id_rsa*`, `id_ed25519*`, `credentials*`, `*secret*`, `.npmrc`, `.netrc`,
  `*.keystore`, `wallet*.json`, `secrets.*` и т.п. - содержимое не
  сохраняется вообще.
- `redactText(text)`: маскировка типичных форматов: `sk-…`, `ghp_…`, `gho_…`,
  `github_pat_…`, `AKIA…`, `xox[bp]-…`, `Bearer …`, `api[_-]?key…=…`,
  `password=…`, `token=…`, JWT (`eyJ…`), приватные ключи PEM-блоков.
  Заменяются на `[REDACTED:<тип>]`.
- Применям к: output команд (сохраняемый срез), ошибкам инструментов,
  полям input, которые могут содержать секреты (например, command строка с
  токеном). Пути и имена файлов не маскируются (нужны для навигации).
- Длина сохраняемых срезов ограничена (например, 8 КБ на вывод) с
  пометкой truncate.

## 6. Персистентность (`src/server/index.ts`)

- `ctx.storage` - durable JSON KV, scope плагина (проверено: get/set/remove/
  scan с пагинацией).
- Ключи: `lr/settings`, `lr/session/<sessionId>` (срез состояния),
  `lr/index` (список сессий + метаданные).
- Запись: debounce 2 с после изменения + обязательно на `session.idle` и
  при выгрузке плагина.
- Retention при записи: хвост записей на сессию (200 changes × 32 КБ
  содержимого, 200 tools × 2 КБ вывода, 200 steps), кэш снимков файлов
  (100 × 8 КБ), не более 20 сессий в index.
- «Восстановление после перезапуска»: при setup читаем index и импортируем
  состояния сессий; кэш снимков достраивается из `after`-полей записей
  изменений (before-состояния работают сразу, без ожидания нового
  изменения файла). Дополнительно existing-сессии локации добираются из
  `ctx.session.list` (backfill), если событие `session.created` было
  пропущено.
- История отключается настройкой `historyEnabled=false` → сбор только в
  память без записи.
- Hot-reload: рантайм-состояние живёт на `globalThis` (плагин грузится по
  разу на location); при смене `CODE_VERSION` старое состояние сохраняется
  в storage и рантайм пересоздаётся новым кодом.

## 7. RPC-контракт (`src/rpc.ts`)

`Rpc.define({ id: "live-review", methods, events })`:

| Метод | Input | Output | Назначение |
|---|---|---|---|
| `listSessions` | `{}` | `{sessions: SessionSummary[]}` | реестр сессий (вкл. восстановленные) |
| `snapshot` | `{sessionId}` | `{session, metrics}` | полный срез для панели + агрегаты метрик |
| `changes` | `{sessionId, afterSeq?}` | `{changes, seq}` | инкрементально Live Diff |
| `clear` | `{sessionId?, all?}` | `{}` | очистка истории (память + storage) |
| `settings` | `{patch?}` | `{settings}` | чтение (без patch) / запись настроек |

HTTP-форма вызова: `POST /api/rpc/live-review/<method>?location[directory]=…`
с телом `{"input": {…}}` и ответом `{"output": …}` (обвязка `RpcInput`/
`RpcOutput`). GUI-клиент (`Server.RpcAsync`) передаёт `directory` активной
сессии через `ServerRequestOptions.directory` - маршрутизация RPC в локацию
плагина.

Событие: `updated {sessionId, kind, seq}` - GUI подписан через
`Server.OnEvent("rpc.live-review.")` (тип в потоке: `rpc.live-review.updated`).

GUI вызывает `Server.RpcAsync("live-review", …)` - требует capability
`server-rpc` (единственная привилегия плагина).

## 8. GUI-часть (`gui/`)

### 8.1 Панель

- `ctx.AddSlot({ at: "window.overlay", render })` - полноэкранный overlay-
  слой; внутри корневой узел `w:"full", h:"full"` и панель с
  `pin: { left: x, top: y }`, `w`, `h` (UiPin - out-of-flow позиционирование
  относительно родителя; полноэкранный корень необходим как контейнер
  позиционирования - **подтверждено**).
- **Pointer-события в overlay-слое проходят** (подтверждено пользователем и
  drag-жестами в рантайме); полноэкранный контейнер без обработчиков не
  мешает вводу сообщений и работе чата.
- Drag: заголовок панели с `onDrag` (phase down/move/up; **dx/dy -
  кумулятивные от начала жеста**, подтверждено в рантайме) → позиция =
  база жеста + dx/dy, clamp по границам окна + `changed.Fire()`.
- Resize: ручка у правого нижнего угла с `onDrag` → {w,h}; min 320×200.
- Collapse: кнопка в заголовке → высота до заголовка (36 pt).
- Dock: кнопки «лево/право» → привязка x к краю окна с отступом;
  «Сброс» → возврат геометрии по умолчанию.
- Состояние геометрии: `Store.Value("panel-geometry", …)` (persist между
  запусками, объявлен в `[[stores]]`).
- Привязка к сессии: `Sessions.Routed()` / `Sessions.RoutedChanged`
  (авторитетно) + `props.sessionId` слота; при смене - новый snapshot;
  `directory` сессии передаётся в RPC для маршрутизации локации.
- GUI-плагин загружается для активного проекта: при переключении на
  сессию другого проекта панель выгружается (штатное per-project поведение).
- Команда: `live-review.toggle` (палитра, keybind `mod+shift+l`) +
  пункт меню сессии.
- Тема: только semantic tokens (`surface-1`, `border-weak`, `text-weak`,
  `status-success`, `status-danger`); никаких literal hex.
- Не перехватываем фокус/клавиши: панель не содержит автофокусируемых полей;
  `ui.surface.captureKeys` не используем.

### 8.2 Вкладки (реализовано и подтверждено в Desktop)

- **Live Diff**: список изменений (ui.virtualList, новые сверху): буква
  статуса (A/M/D/R), путь, +N/−M, происхождение с явным разделением
  подтверждённого (инструмент) / эвристики (терминал) / внешнего, время.
  Детайл выбранного изменения - нативный `ui.diffView` через
  `Diff.FromFiles` (in-memory, без Git; host-подсветка, intraline diff,
  нумерация строк); unified/split. Follow Agent (тумблер) с паузой
  (сбор продолжается), навигация «пред/след», фильтр по пути. Режим
  «Итог сессии» - накопительный diff по файлам (before первого наблюдения
  × after последнего) через `Diff.FromFiles` с списком файлов.
  Записи без содержимого (бинарные, секреты, пропуски) - текстовые заметки.
- **Timeline**: единая хронология (ui.virtualList): tool-вызовы, запросы
  модели, повторные запросы, сжатия контекста + записи дочерних (субагент)
  сессий с явным маркером «S» (слияние через `listSessions` по parentID +
  snapshot каждой дочери, чистая логика в `gui/timeline-entries.ts`,
  покрыта тестами); фильтры Все/Инструменты/Модель/Проблемы + переключатель
  субагентов + фильтр по файлу; кнопка «Показать в Live Diff» в детайле
  tool-записи; детайл - команда, cwd, exit code, ошибки, файлы,
  redacted-срез вывода (сворачиваемый), для шагов - модель, TTFT, токены,
  стоимость.
- **Performance**: пять веток Запросы/Инструменты/Время/Графики/Сравнение.
  Запросы - сырые метрики каждого запроса без агрегации (время, модель,
  TTFT, длительность, t/s, токены) + детайл с методикой расчётов;
  Инструменты - вызовы с длительностями и статусами; Время - распределение
  (генерация/ожидание/инструменты/повторы/простой) через union
  пересекающихся интервалов + повторные запросы и сжатия; Графики -
  `ui.chart` (line: скорость генерации ток/с по шагам; bar: токены
  выход+reasoning по шагам); Сравнение - до трёх сессий (включая
  восстановленные после перезапуска, из `listSessions`) с подгрузкой их
  snapshot-метрик и таблицей TTFT/t-s/шаги/токены/инструменты/изменения/
  цена. Сводные карточки: TTFT avg, t/s, счётчики, токеныΣ, ценаΣ.
  Явные пометки: факт / «расчёт» / N/A с методикой.

### 8.3 Производительность GUI

- Всё чтение данных - в render-безопасном кэше: snapshot подтягивается
  асинхронно (`task.spawn` + `Server.RpcAsync`), render читает только
  кэшированное; `view.Memo` с версией из seq/signal.
- Инкрементальные обновления: на `rpc.live-review.updated` - только
  `changes(afterSeq)`; при открытой вкладке Performance - перезапрос
  агрегатов с throttle (не чаще ~1/с).
- Длинные списки - `ui.virtualList`; журнал вывода - сворачиваемый, с
  ограничением числа отображаемых строк.

## 9. Безопасность и пассивность (реализация)

- Серверная часть: только `event.subscribe`, `tool.hook` (чтение),
  `storage`, `rpc.register`, `node:fs.watch` + точечное чтение файлов.
  Никаких transform-хуков, никаких `session.prompt`, никаких модификаций
  settings/permissions/providers.
- GUI: capability ровно `["server-rpc"]`; никаких `network`, `process`,
  `workspace-write`, `terminal`.
- Сетевых запросов из плагина нет вообще (все вычисления локальные; RPC -
  внутри localhost-сервера OpenCode).
- Redaction до записи в storage (раздел 5) - подтверждено в рантайме:
  секрет в выводе команды сохранён как `[REDACTED:SECRET]`.
- Управление историей: RPC `clear` (по сессии/целиком) и `settings`
  (`historyEnabled`, retention-лимиты) реализованы; UI-экспорт управления
  историей в панели - в работе (V1.x: переключатели и кнопка очистки в
  панели). До этого управление доступно через RPC/конфигурацию.

## 10. Совместимость

- Серверный Plugin API: V2 (`@opencode/plugin`), OpenCode 2.6.6.
- GUI contract: целимся в `1.22` (документация stable; хост 1.22+ выполнит;
  более новый хост тоже, с предупреждением только если плагин старше).
- Не используем experimental-хуки (`experimental.ws.*`, push и т.п.).
- Модуль-система: server - TS с ESM-импортами (Bun в рантайме OpenCode);
  GUI - TS/ESM, транслируемый хостом (Psychoscript), без нативного кода,
  файлы < 2 МиБ, ES2021-совместимый вывод. **Подтверждено**: относительные
  .ts-импорты (`./model.ts`, `./tabs/diff.ts`) загружаются Rune-транслятором.

### Загрузка GUI: обход бага резолвера OpenCode 2.6.6

Для локального каталога с `package.json name+exports` сервер резолвит части
пакета через `Bun.resolveSync` по имени пакета. Bun резолвит self-reference
только для `"."` и subpath-целей с .ts/.js-расширением; цель `.toml`
(`./gui-experimental: ./gui/plugin.toml`) падает с «Cannot find package» →
GUI-часть игнорируется (проверено probe-экспериментом: .txt/.json/.toml-цели
падут, .ts-цель работает; self-link в node_modules не помогает).

**Обход (текущая схема загрузки)**: две записи в конфиге проекта:

1. Пакет (server+rpc) - `exports` без `./gui-experimental`.
2. Папка `gui/` (gui-only, `plugin.toml` в корне) - conventional flow,
   резолвится путём без exports. Generation id = basename каталога; id
   вкладок/команд берётся из `plugin.toml` (`live-review`).

Для публикации в npm-flow (`./gui-experimental` в exports) проверка
необходима после фикса резолвера апстримом; до того момента GUI-часть
публикуемого пакета может не загружаться на 2.6.6.

### Хук execute.before: фиксы (подтверждено зондом в рантайме)

- Хук срабатывает в локации плагина; `id` хука совпадает с `id` события
  `session.tool.called` (формат `chatcmpl-tool-…`); `sessionID` совпадает.
- Хук может прийти раньше события → имя инструмента хранится в отложенной
  карте `pendingToolNames` и применяется при создании записи.
- `stat` на несуществующий файл (создание) бросает → before-состояние
  должно фиксироваться как «пусто» (`catch` внутри IIFE), иначе записи
  создания получали «предыдущее состояние не зафиксировано».
- Хук пассивен: чтение файла с таймаутом 200 мс; при ошибке наблюдение
  продолжается, инструмент не блокируется.

## 11. Риски и митигция (статусы по итогам проверки)

| Риск | Митигция | Статус |
|---|---|---|
| overlay-слот не принимает pointer-события | Прототип; fallback window.right/AddPanel | снят: события проходят, панель не мешает чату |
| `filesystem.changed` не покрывает терминальные изменения | собственный node:fs.watch; дедуп с tool-окнами | снят: наблюдатель реализован, терминальная атрибуция подтверждена |
| Пропуск быстрых правок (coalescing watcher'ом) | Tool-хуки как primary источник; пометка при расхождении | частично: tool-правки точны; fs-события могут объединять очень частые записи (помечается) |
| Рост памяти на больших сессиях | Ring-buffer, LRU-кэш, лимиты, persist-тримминг | принято: лимиты по конструкции; замер в шум сессий |
| Лаги UI на больших diff | Виртуальные списки, memo, FromFiles (host-рендер), truncate больших файлов | принято |
| Секреты в истории | Redaction + исключение secret-путей; тесты на redact | подтверждено в рантайме |
| Версионный дрейф contract | Фикс 1.22; проверка на 2.6.6; без experimental API | принято |
| Bun-резолвер: GUI-экспорт с .toml-целью | Две записи в конфиге (пакет + gui/-каталог) | обход работает; ждать фикса апстрима для npm-flow |