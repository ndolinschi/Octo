# Отчёт по реальному CPU-роутеру v7 в Octo MCP (`router_real`)

> **Статус:** ФИНАЛЬНЫЙ ОТЧЁТ (завершены все 6 разрешённых попыток).
>
> Пути вида `router_real/...` и `octo-router-ml/...` указывают на локальное рабочее пространство обучения; эти артефакты (данные, веса, логи) в репозиторий не публикуются.

**Финальная лучшая попытка:** `attempt_03` (`bge-small-en-v1.5-v7-real-attempt03`), артефакты: `router_real/handoff/attempt_03/`, логи MCP: `router_real/mcp_eval/attempt_03/`.
**Репозиторий MCP:** `ndolinschi/Octo`, ветка `feat/router-real-mcp`, коммит `a08c1db` (основные сплиты `attempt_03` сняты на `1ccb18b`, повтор `cursor_sessions_bench` с `remaining_turns_est=0` — на `a08c1db`).

---

## 1. Состав данных и происхождение меток

Источник: `router_real/data/composition.md` и `router_real/data/composition.json`.

### Сплиты

| Сплит | Строк | Размер (байт) | SHA-256 | Файл |
|---|---:|---:|---|---|
| `train` | 74 761 | 24 977 336 | `d0c2d94f96b19ea508e5fffd8c715944f83da390d73c051ee8263a2522b743c4` | `router_real/data/train.parquet` |
| `val` | 1 160 | 388 868 | `7bddc2f1a9ab7c2a2996169d2b29d6ec1fba8792e2407471bd6d647271bb4ed4` | `router_real/data/val.parquet` |
| `test_id` | 1 161 | 397 265 | `e38e4b3d2ec6fb4654ce9c10370c2dcdf2ddcb83407b5996dc7ba72c819cf03c` | `router_real/data/test_id.parquet` |
| `test_ood` | 720 | 330 638 | `48277232684b64be77514b2fd70ca8fc576169414d3e84c6d44cefaf91529fac` | `router_real/data/test_ood.parquet` |

### Источники `train.parquet` (все 16 источников рецепта v7)

| Источник (`origin`) | Строк | Происхождение | Тип меток | Лицензия |
|---|---:|---|---|---|
| `routerbench` | 11 805 | `octo-router-ml/data/external` (RouterBench) | measured benchmark outcomes (без effort) | Apache-2.0 (проверить upstream) |
| `arena_140k` | 9 961 | `octo-router-ml/data/external` (LMSYS Arena 140k) | estimated (из human preference) | Upstream LMSYS Arena terms |
| `llmrouterbench` | 9 069 | `octo-router-ml/data/train.parquet` | measured (точные solve rates и стоимости на фиксированном пуле моделей) | MIT |
| `reasoning_aux` | 8 300 | `octo-router-ml/data/reasoning_aux.parquet` (WildChat, Nectar, Big-Math-RL) | estimated (парные прогоны с/без reasoning) | Mixed upstream (ODC-By / Apache-2.0) |
| `stackoverflow_se` | 5 806 | `octo-router-ml/data_v3` | estimated (разметка Qwen2.5-3B-Instruct) | CC-BY-SA-4.0 |
| `agentic_step_decoupled` | 5 000 | `octo-router-ml/data_v7` | estimated (синтетические step-decoupled шаблоны) | Synthetic / project |
| `arena_55k` | 4 500 | `octo-router-ml/data/external` (LMSYS Arena 55k) | estimated (из human preference) | Upstream LMSYS Arena terms |
| `routerarena` | 3 600 | `octo-router-ml/data/external` (RouterArena) | measured/benchmark labels | Не зафиксирована в репо |
| `agentic_tool_wire` | 3 100 | `octo-router-ml/data_v5` (APIGen / xLAM / Hermes) | estimated (public tool-call + эвристики) | Mixed (CC-BY-4.0 / Apache-2.0) |
| `agentic_multiturn_trace` | 3 000 | `octo-router-ml/data_v5` | estimated / synthetic | Mixed upstream + synthetic |
| `agentic_subagent_orch` | 2 200 | `octo-router-ml/data_v7` | estimated (synthetic) | Synthetic / project |
| `agentic_swarm_orch` | 2 200 | `octo-router-ml/data_v7` | estimated (synthetic) | Synthetic / project |
| `agentic_policy_orch` | 2 060 | `octo-router-ml/data_v5` | estimated / synthetic | Synthetic / project |
| `agentic_wire_multiturn` | 1 500 | `octo-router-ml/data_v6` | estimated / synthetic | Synthetic / project |
| `agentic_code_diff_trace` | 1 340 | `octo-router-ml/data_v5` | estimated / synthetic | Synthetic / project |
| `bbeh` | 1 320 | `octo-router-ml/data/external` (BIG-Bench Extra Hard) | measured/benchmark labels | Apache-2.0 (проверить upstream) |

---

## 2. Проверка утечек

- **Базовый сплит (`router_real/data/leakage_report.json`):** исходно 74 761 строк в `train`, удалено 0, итого 74 761. Пересечений с `val`, `test_id`, `test_ood` по всем правилам (`exact_raw`, `exact_normalized`, `prefix_200_normalized_chars`, `first_40_tokens_sha256`, `ood_source_in_train`) — ровно **0**.
- **Аудит учителя для попыток 5–6 (`router_real/ATTEMPTS.md`, раздел попытки 5):** обучающие таблицы всех компонентов кэша `teacher_targets_v10c_full.npz` (`train_v7` 74 761, `train_v8` 81 961, `train_v9a` 75 561, `train_v10` 82 719) проверены против `val`, `test_id`, `test_ood` — **0 пересечений** по `id`, `exact_raw`, `exact_normalized`, `prefix_200`. Выравнивание с `train_a3_with_cost.parquet` по точному raw prompt: 74 719 / 74 761 (99.94%), на `llmrouterbench` 9 058 / 9 069 (99.88%); на 42 несовпавших строках `has_teacher = 0`.
- **Калибровка:** температуры и пороги `tau_low / tau_mid` подбирались строго на `val.parquet` при `batch=1` без padding; на `test_id` и `test_ood` выполнялся ровно один прогон на попытку.

---

## 3. Журнал попыток (1–6)

Подробные предрегистрации и разбор: `router_real/ATTEMPTS.md`.

| Попытка | Главное изменение | Эпоха | `wb_dhl_auroc` (val) | Val Q / S (int8 b1) | Офлайн `test_id` Q / S | Офлайн `test_ood` Q / S | MCP `test_id` (англ.) Q / S | Критерии (1)/(2)/(4) | Основной лог |
|---|---|---:|---:|---|---|---|---|---|---|
| `attempt_01` | Базовый v7 (без LRB×3) | 2 | 0.4915 | 97.02% / 23.47% | 96.25% / 25.23% | 96.91% / 44.39% | — | ✗ / ✗ / ✓ | `attempt_01/offline_eval_attempt01.json` |
| `attempt_02` | Калибровка с фильтром на rand | 3 | — | 99.62% / 4.22% | 98.79% / 6.66% | 99.57% / 2.24% | — | ✗ / ✗ / ✓ | `attempt_02/offline_eval_attempt02.json` |
| **`attempt_03`** | LRB×3, SourceGrouped 4×8, `cost_w`≤2.5 на d/rank, правило val≥97.3% | 3 | 0.5161 | **97.33% / 25.14%** | **97.43% / 24.62%** | 94.69% / 57.10% | **97.12% / 24.02%** | **✓ / ✗ / ✓** | `attempt_03/offline_eval_attempt03.json`, `mcp_eval/attempt_03/attempt_03_mcp_detailed.json` |
| `attempt_04` | Явные пары exp_mid/exp_high в ranking | 2 | 0.4918 | 97.31% / 22.92% | 96.80% / 26.58% | 94.97% / 45.96% | 96.46% / 26.33% | ✗ / ✗ / ✓ | `attempt_04/offline_eval_attempt04.json`, `mcp_eval/attempt_04/attempt_04_mcp_detailed.json` |
| `attempt_05` | Дистилляция учителя v10c (`kd_weight=0.75`) поверх `attempt_03` | 3 | 0.5253 | 97.31% / 24.54% | 96.76% / 25.46% | 95.98% / 52.08% | 96.25% / 24.90% | ✗ / ✗ / ✓ | `attempt_05/offline_eval_attempt05.json`, `mcp_eval/attempt_05/attempt_05_mcp_detailed.json` |
| `attempt_06` | Долларовый вес `clip(cost_high/mean, 0.2, 10)` на tier+d+rank + KD 0.75 | 2 | 0.4856 | 97.32% / 24.34% | 96.55% / 26.75% | 95.36% / 57.04% | 96.21% / 25.92% | ✗ / ✗ / ✓ | `attempt_06/offline_eval_attempt06.json`, `mcp_eval/attempt_06/attempt_06_mcp_detailed.json` |

---

## 4. Официальная оценка лучшей попытки через MCP (`attempt_03`)

Все числа ниже взяты строго из `router_real/mcp_eval/attempt_03/attempt_03_mcp_detailed.json`, `attempt_03_mcp_summary.json` и `router_real/attempt_03/offline_eval_attempt03.json`.
Пресет: `quality_q97` (`tau_low=0.64`, `tau_mid=0.60`, температуры `[2.1421, 1.6508, 1.8079]`; файл `router_real/handoff/attempt_03/config_patch.json`).
Неанглоязычные запросы при `OCTO_ML_REQUIRE_ONNX=1` без v8 возвращают ошибку инструмента и исключены из метрик (указаны отдельно): `val` 23 из 1 160, `test_id` 33 из 1 161, `test_ood` 34 из 720. Все успешные ответы имеют `model_used = "onnx:v7"`, прочих ошибок 0.

### 4.1. `test_id` через MCP (1 128 англ. строк из 1 161; 33 неанглоязычных исключены)

Источник: `router_real/mcp_eval/attempt_03/attempt_03_mcp_detailed.json` (`test_id`), сырой лог: `attempt_03_test_id_raw.jsonl`.

| Стратегия | Качество (% от high) | 95% ДИ качества | Экономия (%) | 95% ДИ экономии |
|---|---:|---|---:|---|
| `always_high` | 100.00% | [100.00, 100.00] | 0.00% | [0.00, 0.00] |
| `always_mid` | 90.93% | [88.16, 93.64] | 75.02% | [73.47, 76.48] |
| `always_low` | 83.94% | [81.17, 86.67] | 94.25% | [93.87, 94.61] |
| `random_same_shares` (1 000 повторов, доли 0.2757/0.0771/0.6472) | 94.89% | [93.99, 95.76] | 31.72% | [31.60, 31.94] |
| `model_quality_q97` (pred: low 311, mid 87, high 730) | **97.12%** | [95.84, 98.53] | **24.02%** | [20.75, 27.29] |
| `random_matched_on_quality` (доп. строка, смесь 0/0.3174/0.6826) | 97.12% | [96.24, 97.98] | 23.81% | [23.32, 24.28] |

- **Парная разница vs `random_same_shares`:** качество **+2.24 п.п.** `[+0.92, +3.54]`, экономия **−7.70 п.п.** `[−11.03, −4.47]`.
- **Парная разница vs `random_matched_on_quality`:** экономия **+0.21 п.п.** `[−3.13, +3.47]`.
- **AUROC по вероятностям ответа (цель `p_tier ≥ 0.5`):** `p_low = 0.7933`, `p_mid = 0.8073`, `p_high = 0.7825`.
- **Матрица ошибок (`target_tier` строки × `pred` столбцы, порядок `low / mid / high`):**
  `[[208, 42, 153], [48, 17, 179], [55, 28, 398]]`, `target_tier_acc = 0.5523`.
- **Effort / exec_mode:** `effort_acc = 0.5709` (n=1 128); `exec_mode` на `test_id` не размечен (предсказания: `direct: 1128`).

### 4.2. `test_ood` через MCP (686 англ. строк из 720; 34 неанглоязычных исключены)

Источник: `router_real/mcp_eval/attempt_03/attempt_03_mcp_detailed.json` (`test_ood`), сырой лог: `attempt_03_test_ood_raw.jsonl`.

| Стратегия | Качество (% от high) | 95% ДИ качества | Экономия (%) | 95% ДИ экономии |
|---|---:|---|---:|---|
| `always_high` | 100.00% | [100.00, 100.00] | 0.00% | [0.00, 0.00] |
| `always_mid` | 93.83% | [91.18, 96.68] | 72.52% | [71.37, 73.65] |
| `always_low` | 89.12% | [86.34, 92.03] | 84.63% | [83.71, 85.53] |
| `random_same_shares` (1 000 повторов, доли 0.1735/0.4869/0.3397) | 95.16% | [93.56, 96.82] | 50.06% | [49.38, 50.62] |
| `model_quality_q97` (pred: low 119, mid 334, high 233) | **94.41%** | [92.10, 96.83] | **57.12%** | [53.91, 60.05] |
| `random_matched_on_quality` (доп. строка, смесь 0/0.9058/0.0942) | 94.41% | [92.02, 96.99] | 65.69% | [64.65, 66.71] |

- **Парная разница vs `random_same_shares`:** качество **−0.75 п.п.** `[−2.27, +0.89]`, экономия **+7.05 п.п.** `[+4.07, +10.01]`.
- **Парная разница vs `random_matched_on_quality`:** экономия **−8.58 п.п.** `[−11.47, −5.80]`.
- **AUROC общий (цель `p_tier ≥ 0.5`):** `p_low = 0.4740`, `p_mid = 0.4978`, `p_high = 0.5156`.
- **AUROC по каждому бенчмарку `test_ood` (`pass_auroc`, `p_low / p_mid / p_high`):**
  - `arenahard_coding` (n=221): `0.4691 / 0.5031 / 0.5440`
  - `gpqa` (n=195): `0.5918 / 0.5806 / 0.6454`
  - `livemathbench` (n=117): `0.5772 / 0.6033 / 0.5883`
  - `tau2` (n=153): `0.4072 / 0.4559 / 0.4746`
- **Матрица ошибок (`target_tier` × `pred`):** `[[59, 130, 115], [36, 93, 57], [24, 111, 61]]`, `target_tier_acc = 0.3105`.
- **Effort / exec_mode:** `effort_acc = 0.3192` (n=686); предсказания `exec_mode`: `direct: 685, swarm: 1`.

### 4.3. `orchestration_eval_60` через MCP

Источник: `router_real/mcp_eval/attempt_03/attempt_03_mcp_detailed.json` (`orchestration_eval_60`), сырой лог: `attempt_03_orchestration_eval_60_raw.jsonl`.
- `n_ok = 60/60`, ошибок 0.
- `exec_mode_acc = 0.9333` (56/60), матрица (`direct / subagent / swarm`): `[[17, 1, 2], [1, 19, 0], [0, 0, 20]]`.
- `effort_acc = 0.8833`, матрица (`low / medium / high`): `[[18, 2, 2], [2, 20, 1], [0, 0, 15]]`.

### 4.4. Размер модели и задержка CPU

- **Размер `int8`:** **32.63 MB** (34 217 214 байт), sha256 `ee1b7cfcb637810a5299998e51c1ed96bced7fae6deffbe525de952878fcd1cf` (`router_real/attempt_03/offline_eval_attempt03.json`).
- **Офлайн CPU (4 потока ORT, batch=1, 150 прогонов; `offline_eval_attempt03.json`):** короткий промпт (16 токенов) p50 **2.58 ms** / p95 2.71 ms; 512 токенов p50 **39.20 ms** / p95 46.58 ms.
- **Через MCP stdio round-trip (`OCTO_ML_ORT_THREADS=4`, 220 вызовов; `router_real/mcp_eval/attempt_03/attempt_03_latency_4t.jsonl`):**
  - короткий запрос: p50 **5.06 ms**, p95 **6.95 ms**, p99 **8.24 ms**, mean 5.38 ms;
  - шаг 512 токенов: p50 **75.64 ms**, p95 **107.67 ms**, p99 **109.79 ms**, mean 79.98 ms.

### 4.5. Сессионные бенчмарки через `octo_compose_step`

Источник: `router_real/mcp_eval/attempt_03/attempt_03_mcp_detailed.json` (`sessions`). Симуляция стоимости: low 0.80/4, mid 3/15, high 15/75 $/1M токенов.

| Набор | Коммит MCP | Сессий / шагов | Ошибок | Hard недомаршрут. L1 | Hard недомаршрут. после L2 | Easy → low (L1 / composed) | Экономия сим. (L1 / composed) | Лог |
|---|---|---|---:|---|---|---|---|---|
| `cursor_sessions_bench` | `a08c1db` (30 шагов с `remaining_turns_est=0`) | 30 / 262 | 0 | 10/51 (19.61%) | 4/51 (7.84%) | 26.35% / 25.68% | 59.81% / 22.59% | `attempt_03_cursor_sessions_bench_raw.jsonl` |
| `creeping_sessions_bench` | `1ccb18b` | 36 / 1 043 | 0 | 313/469 (66.74%) | 50/469 (10.66%) | 18.51% / 17.96% | 66.00% / 39.56% | `attempt_03_creeping_sessions_bench_raw.jsonl` |

- Все 262 и 1 043 шага выполнены с `l1_model_used = "onnx:v7"`. `effort_acc_l1` на `cursor_sessions_bench`: **0.6412**.

### 4.6. Тесты паритета, not-stub и обработки отказов

Источник: `router_real/mcp_eval/attempt03_pnpm_test.log` и `attempt_03_mcp_detailed.json` (`val_offline_mcp_parity`).
- `pnpm --filter @octo/mcp test` с `OCTO_ML_PARITY_JSONL=handoff/attempt_03/val_parity_200.jsonl`: **55/55 pass, 0 fail**.
- **Parity 200/200:** `tier_agreement_pct = 100%` (0 расхождений), `max_abs_tl = 4.99e-7`, `max_abs_dp = 5.00e-7`, `max_abs_el = 4.99e-7`, `max_abs_eml = 5.00e-7`, `max_abs_prob = 4.74e-7`.
- **Parity полный `val` (англ.):** **1 137 / 1 137 (100%)** совпадений tier с офлайн-референсом (`eval_attempt03_cpu.blend_probs + cascade_route`, int8 batch=1), `max_abs_prob_diff = 5e-5` (округление вывода MCP до 4 знаков).
- **Not-stub и отказы (все зелёные):** `runs real ONNX logits (not deterministic fallback)`, `sha_mismatch`, `tokenizer_missing` (отсутствующий файл и unset env), `onnx_load_failed`, `throws on non-English prompts when OCTO_ML_REQUIRE_ONNX=1 and v8 is not loaded`, `invalid JSON from router becomes 502 and triggers fallback`.

---

## 5. Что НЕ сделано / ограничения и оговорки

1. **Неанглоязычные запросы через MCP не маршрутизировались:** при `OCTO_ML_REQUIRE_ONNX=1` и отсутствии мультиязычной модели v8 сервер возвращает ошибку инструмента. Из метрик MCP исключены 23/1 160 строк `val`, 33/1 161 `test_id` и 34/720 `test_ood`.
2. **Оговорка по кэшу учителя `v10c` (попытки 5–6):** на `llmrouterbench` доля `v9b` (Qwen3-0.6B) составляет лишь ~2.0%, остальные 98% — температурно-калиброванный ансамбль v7+v8.
3. **Разметка `exec_mode`:** на `test_id` и `test_ood` истинные метки `exec_mode` отсутствуют; качество головы `exec_mode` измерено на `orchestration_eval_60`.
4. **Доступ к весам в Google Drive:** файлы весов лежат в приватном Google Drive владельца проекта (не публичные, ID в репозитории не публикуются). Скрипт `packages/mcp/scripts/fetch_router_weights.sh` по умолчанию проверяет SHA-256 локальной директории (`OCTO_ML_MODELS_DIR`), а скачивание с Drive поддерживает через `--from-drive` при наличии `GDRIVE_ACCESS_TOKEN` и ID файлов в переменных `OCTO_ROUTER_DRIVE_ID_*`.
5. **Интеграция в `apps/router`:** ONNX-инференс и parity с MCP переносятся в ветке `feat/router-stage2` (см. `docs/models/README.md`); отчёт описывает эпоху MCP-only.

---

## 6. Команды воспроизведения оценки через MCP

```bash
# 1. Проверить SHA-256 весов и токенизатора
packages/mcp/scripts/fetch_router_weights.sh "$OCTO_ML_MODELS_DIR"

# 2. Собрать @octo/mcp (на ветке feat/router-real-mcp, коммит a08c1db)
cd router_real/repo
COREPACK_HOME=/tmp/corepack pnpm --filter @octo/mcp build

# 3. Запустить unit + parity + failure тесты
COREPACK_HOME=/tmp/corepack   OCTO_ML_MODELS_DIR=router_real/handoff/attempt_03   OCTO_ML_PARITY_JSONL=router_real/handoff/attempt_03/val_parity_200.jsonl   pnpm --filter @octo/mcp test

# 4. Прогнать полный MCP-eval (val, test_id, test_ood, cursor/creeping sessions, latency)
cd router_real/mcp_eval
octo-router-ml/.venv-verify/bin/python -u run_mcp_eval.py   --attempt attempt_03   --models-dir router_real/handoff/attempt_03   --out-dir router_real/mcp_eval/attempt_03

# 5. Досчитать финальные метрики, ДИ, матрицы ошибок, AUROC и сессии из сырых JSONL
octo-router-ml/.venv-verify/bin/python -u finalize_mcp_metrics.py   --attempt attempt_03   --models-dir router_real/handoff/attempt_03   --out-dir router_real/mcp_eval/attempt_03
```

---

## 7. Итоговый выбор и разбор критерия (2)

### Выбор финальной попытки

После всех 6 попыток **финальной лучшей моделью выбрана `attempt_03` (`bge-small-en-v1.5-v7-real-attempt03`)**:
1. **Выполнение критериев спецификации:** ни одна из 6 попыток не выполнила критерий (2) на `test_id`. Из всех попыток наибольшее число критериев выполняет только `attempt_03` — **2 из 3** (критерий (1): MCP `test_id` качество **97.12% ≥ 97%** и экономия **24.02% ≥ 20%**, офлайн **97.43% / 24.62%**; критерий (4): **32.63 MB ≤ 40 MB**, p50 на 512 токенах **39.20 ms** офлайн / **75.64 ms** через MCP ≤ 120 ms). Попытки 4, 5 и 6 провалили критерий (1) по качеству на `test_id` (офлайн 96.80%, 96.76%, 96.55%; MCP 96.46%, 96.25%, 96.21%).
2. **Валидация (`val.parquet`, единое правило `quality ≥ 97.3%`):** `attempt_03` показала наибольшую экономию — **25.14%** при качестве **97.33%** (против 22.92% у `attempt_04`, 24.54% у `attempt_05` и 24.34% у `attempt_06`).
3. **Сессионная безопасность (`octo_compose_step` на `a08c1db`):** на `cursor_sessions_bench` у `attempt_03` недомаршрутизировано 4/51 (**7.84%**) сложных шагов после L2 (против 5/51 = 9.80% у `attempt_05` и 21/51 = 41.18% у `attempt_06`), при экономии composed **22.59%**.

### Честный разбор: почему критерий (2) не выполнен ни одной попыткой

Критерий (2) требует, чтобы на `test_id` модель обгоняла по долларовой экономии и `random_same_shares`, и `random_matched_on_quality` при том же или лучшем качестве с нижней границей 95% ДИ разницы экономии **> 0**. Почему все 6 попыток (базовый v7, фильтрация калибровки, LRB×3 + SourceGrouped, явные пары exp_mid/exp_high, дистилляция v10c, долларовое взвешивание до ×10) не смогли этого достичь:

1. **Межбенчмарковый vs внутрибенчмарковый сигнал:** на `test_id` (LLMRouterBench) общий AUROC высокий (**0.78–0.81**), потому что 33M-энкодер (`bge-small-en-v1.5`, окно 512 токенов) хорошо распознаёт тип бенчмарка (SimpleQA/MMLU-Pro vs SWE-bench/HLE). Однако **внутри одного бенчмарка** `within_bench_dhl_auroc` во всех 6 попытках остался на уровне шума (**0.485–0.525**).
2. **Асимметрия долларовой стоимости:** самые дешёвые запросы (короткие QA) модель надёжно отправляет в `low`, сохраняя качество, но экономя доли цента. Самые дорогие запросы (длинные задачи программирования/рассуждений) модель консервативно отправляет в `high`: у `attempt_03` на MCP `test_id` **179 из 244** истинно `mid`-решаемых задач ушли в `high`. Из-за этого при тех же долях тиров случайный выбор `random_same_shares` иногда случайно отправляет дорогие запросы в `low/mid` и получает более высокую долларовую экономию (31.72% против 24.02%, разница −7.70 п.п.), но платит за это значимым падением качества (94.89% против 97.12%, модель лучше на +2.24 п.п., ДИ `[+0.92, +3.54]`).
3. **Сравнение с `random_matched_on_quality`:** смесь `mid/high` того же качества 97.12% даёт экономию 23.81% против 24.02% у `attempt_03` (+0.21 п.п., 95% ДИ `[−3.13, +3.47]`; на офлайн `val` +2.07 п.п., ДИ `[−1.06, +5.24]`). Преимущество модели положительно по точке, но статистически неотличимо от нуля на выборке `n=1 128`.
4. **Структурный потолок архитектуры и данных:** в кэше учителя v10c доля более сильной модели Qwen3-0.6B (`v9b`) на `llmrouterbench` составляла лишь ~2%, поэтому дистилляция не добавила нового сигнала сложности; а прямое долларовое взвешивание до ×10 в `attempt_06` лишь увеличило дисперсию градиента и ухудшило внутрибенчмарковый AUROC (0.4856). Чтобы уверенно обыграть `random_matched_on_quality` по долларам на `test_id`, требуется либо более крупный энкодер/дистилляция от сильной LLM, обученной именно на LRB, либо явные метапризнаки длины/токенов и ожидаемой стоимости в архитектуре роутера.