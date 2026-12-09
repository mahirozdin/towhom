# Capacity records

> Last updated: 2026-12-09 — P9.09 · Rule: [decision engine](../../.claude/rules/decision-engine.md) · Doc: [rollout](../../docs/architecture/decision-engine.md#rollout), [capacity and cost](../../docs/benchmarks/capacity-and-cost.md)

| File | Content |
|---|---|
| `records/<model_version>.<runtime>.json` | Schema `towhom.capacity/1`: `model_version`, `runtime` (`cpu_int8` / `cpu_fp32` / `gpu`), `environment`, `measured_on`, `workers`, `threads_per_worker`, `max_batch`, `messages`, `wall_seconds`, `throughput_per_s`, `cold_start_ms`, `peak_rss_bytes`, optional `cost` (`hourly_price`, `currency`, `source`) and the derived `cost_per_million` |

Records come from `decision_engine::measure_capacity` on the measured machine. Validation recomputes
`throughput_per_s` and `cost_per_million` (hourly price ÷ (per-worker throughput × 3600) × 10⁶); a price is
never guessed: without an owner-given price (M12) `cost` and `cost_per_million` stay `null`.

Gate (`cargo test -p decision-engine --test rollout`, K2): every record validates and every `selected` registry
model has at least one record. No record exists yet: no model is selected (G-06 waits for M15); the first records are task P9.10.
