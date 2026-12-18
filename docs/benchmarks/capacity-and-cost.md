# Capacity and cost

> Last updated: 2026-12-18 — P17.01
> Source: blueprint §16.2–16.3 · Owner of: the backend capacity model, scaling and fairness rules, free-tier unit economics, go/no-go and kill switches

**Status: only the bytes per idle long-lived connection (G-05, P2.03), dev-machine throughput of the G-06
candidate models (P2.07) and the development-host load and chaos records of P17.01 ([load and
chaos](load-and-chaos.md): metadata API latency and throughput, live-session memory, serving-runtime overhead) have
been measured** (see below). Inputs
such as `r` and bytes per message must come from measurements on the selected model and hardware; the worked
example is illustrative only. Prices are
approximate (`~`); the plans themselves are owned by the [commercial model](../product/commercial-model.md).

## Capacity model

### Variables

| Variable | Meaning |
|---|---|
| `N` | active users |
| `a` | connected mailboxes per user |
| `m` | incoming messages per mailbox per day |
| `c` | long-lived connections per mailbox |
| `k` | peak-to-average multiplier |
| `r` | measured inference throughput per worker |
| `u` | target utilization |

### Formulas

```text
messages/day          = N × a × m
inference/day         = N × a × m            (every message goes through the decision model)
avg inference/s       = inference/day ÷ 86400
peak model workers    = ceil(avg inference/s × k / (r × u))
long-lived connections = N × a × c           (IDLE / EventSource), memory = connections × measured bytes
metadata bytes/day    = messages/day × measured bytes per message incl. indexes and events
```

The [decision engine](../architecture/decision-engine.md) owns the model; the
[sync architecture](../architecture/sync.md) owns long-lived provider connections.

**Measured bytes per idle connection** (spike, not the engine; [G-05 connection scale](g05-provider-engine.md#connection-scale)):
≈ 20.6 KB client heap per IMAP IDLE or JMAP EventSource connection over TLS (Tokio + rustls, 8 KB read buffer),
plus ≈ 4–5 KB kernel per socket; ≈ 13.7 KB heap without TLS. Stalwart itself used 25–55 KB per held connection.

**Measured decision-model throughput, dev machine only** (G-06 candidates, not the selected model; [G-06 serving
runtime](g06-decision-model.md#serving-runtime-p207)): 0.09–0.40 messages/s per 4-thread CPU worker for the
GLiNER2.5 candidates, far from the `r` = 50/s of the illustrative example. Reference-server and GPU `r`: pending M12.

**Recording `r`, RSS and cost per 1M** (P9.09): one `towhom.capacity/1` record per model and runtime class
(CPU INT8, CPU FP32, GPU) in [models/capacity/records](../../models/capacity/README.md), measured by
`decision_engine::measure_capacity`; cost per 1M messages = hourly price ÷ (per-worker `r` × 3600) × 10⁶, derived
only from an owner-given price with its source (M12). No record exists yet: no model is selected (M15); the first records are task P9.10 (⏸M12, M15).

**Measured on the development host (P17.01, debug build; [load and chaos](load-and-chaos.md#records)):** one API
process served 669–785 metadata requests/s with 8–32 concurrent clients; a held client live session (`WS /v1/live`)
grows the API's RSS by ≈ 141 KB; the serving runtime adds 0.012 ms per message per worker, so `r` is the model's
alone. Reference-server values replace these with M12.

<sub>Blueprint §16.2</sub>

### Illustrative example

Illustrative only: N = 10,000, a = 1.5, m = 80 → 1.2M messages and inferences per day, ≈ 13.9 inferences/s
average; with k = 10, r = 50/s per worker, u = 0.6 → 5 peak model workers; 15,000–30,000 long-lived provider
connections.

Caveats:

- Backfill, custom box rescoring, provider throttling, redundancy and database load are not included.
- All numbers must be replaced by measurements on the selected model and hardware.

<sub>Blueprint §16.2</sub>

### Autoscaling and fair share

- Autoscaling uses queue age and utilization with a warm minimum pool.
- Fair-share scheduling prevents one heavy user from starving free users.
- Circuit breakers isolate provider outages.
- Per-provider connection limits are respected.

<sub>Blueprint §16.2</sub>

## Economics and instrumentation

### Free-user variable cost

Free-user variable cost = provider connections + sync traffic + decision-model inference + metadata
storage/backup + push + API/event traffic + auth + support allocation. There is no per-message external
classification fee, but compute is not free.

### Revenue and contribution

```text
Revenue      = Pro_subscribers × ~12 + AI_subscribers × ~25 + Team_seats × price + top-up sales
Net receipts = revenue − discounts − refunds − store/payment fees − taxes
Contribution = net receipts − sync infra − decision-model infra − AI inference − other variable ops
```

Exact prices, store price tiers and the payment vendor are open items
([open items](../reference/open-items.md)); credits are described in the [AI Gateway](../architecture/ai-gateway.md).

<sub>Blueprint §16.3</sub>

### Free-tier go/no-go

Go/no-go on the free tier is quantitative, after load test and pilot, based on:

- measured free cost per mailbox;
- AI credit cost distribution;
- store commission;
- margin by cohort;
- sustainable free-to-paid conversion.

The free-tier cost risk is tracked in the [risk register](../reference/risks.md).

<sub>Blueprint §16.3</sub>

### Degradation and kill switches

- Free classification is never silently disabled; under overload it degrades to visible delay.
- Cost alerts and kill switches exist per model, plan, account and worker.
- No unlimited AI credit is ever invented.

<sub>Blueprint §16.3</sub>
