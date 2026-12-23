# Node.js vs Rust on AWS Lambda + MongoDB: Results

*December 2026*

Two functions, same job, same database, measured side by side. This article reports the results of
running the benchmark in this repository: a Node.js 22 Lambda and a Rust Lambda, both reading from
the same MongoDB Atlas collection, compared on cold-start latency, warm latency, tail latency,
memory use and cost.

## Test conditions

| Setting | Value |
|---|---|
| Cloud | AWS Lambda, `us-east-1` |
| Architecture | `arm64` (both functions) |
| Memory | 512 MB (both functions) |
| Timeout | 30 s |
| Node.js runtime | `nodejs22.x`, ESM handler, `mongodb` driver 6.22.0 |
| Rust runtime | `provided.al2023`, `lambda_runtime` 0.13.0, `mongodb` 3.11.0, release build with LTO |
| Connection pool | 5 (both) |
| MongoDB | MongoDB Atlas cluster in `us-east-1` |
| Connection timing | Opened in the INIT phase in both, with one priming read (`_id: 1`) before the handler is ready |
| Data | 10,000 documents, 10 groups of 1,000, index on `group`, `_id` lookup via the default index |
| Benchmark driver | `tools/bench.mjs`, invoking the functions directly with the AWS Lambda Invoke API from the author's computer |
| Samples | COLD = 30 per function; WARM = 500 per function per mode; 20 discarded warm-ups per function and mode |
| Ordering | Languages interleaved in random order on every iteration |

## The tests

**Cold / light.** A fresh execution environment is forced before each invocation by updating the
function's environment variables and waiting for the configuration update to complete. The
function is then invoked once with `mode: "light"`. The reported figure is `Init Duration +
Duration` from the Lambda `REPORT` line, i.e. the total time to start a new environment, run init
(including loading the driver and connecting to Atlas) and serve one indexed read.

**Warm / light.** After 20 discarded warm-up invocations, the function serves an indexed read by
`_id` (the typical CRUD operation). This mostly measures network round-trip and database wait.

**Warm / heavy.** The function reads 1,000 documents for one group, sums a field in application
code, and JSON-serializes the full result (~250 KB). This stresses CPU: BSON decoding, data
processing and JSON serialization.

For each scenario we report the server-side p50 and p95 from the Lambda `REPORT` line, the
client-observed p50 (wall-clock time around the `Invoke` call, including network), the average
`Max Memory Used`, and the gain of Rust relative to Node.js
(`(1 - rust / node) × 100`).

## Limitations

- **Client latency is network-dominated.** The benchmark ran from a laptop over the internet. For
  warm/light, the client-observed p50 is ~204 ms for both languages while server work is 3–4 ms;
  for warm/heavy it is ~700 ms while server work is ~32–35 ms, because the ~250 KB response is
  transferred back to the client. Server-side `REPORT` durations are the meaningful comparison;
  client numbers only tell us the user-visible latency was effectively identical for light calls.
- **512 MB means roughly 0.3 vCPU.** Lambda allocates CPU proportionally to memory. The heavy
  scenario is a CPU benchmark, so differences are compressed at this memory setting; results at
  full vCPU (1769 MB) may differ.
- **One run.** These are single-run numbers from one region at one time of day, without confidence
  intervals. Run-to-run variance on shared Lambda infrastructure and a shared Atlas tier can move
  p50s by several percent. The cold p95 is based on only 30 samples.
- **Sequential invocations only.** The loop invokes one function at a time. It measures
  single-environment warm latency, not throughput under concurrency.
- **Atlas tier not controlled.** A free/shared tier has noisy neighbors; both functions see the
  same cluster, so the comparison is fair, but absolute numbers are noisier than a dedicated tier.
- **Heavy numbers predate the Rust serialization fix.** The benchmarked Rust build constructed a
  `serde_json::Value` via `json!` before serializing, adding allocations that Node's direct
  `JSON.stringify` does not have. The handler has since been changed to serialize a derived
  `Serialize` struct directly; re-running the heavy scenario would likely widen Rust's advantage
  further.
- **Cold-start forcing method.** Fresh environments are created by updating environment variables.
  This reliably forces a new execution environment, but it is slower and more API-heavy than
  publishing a new function version for each cold sample.
- **Scope.** Only read paths are benchmarked. Writes, transactions, authentication, and
  API Gateway end-to-end latency are out of scope.
- **Cost figures** exclude free tiers, data transfer, CloudWatch and Atlas charges, and use
  published arm64 Lambda prices at the time of writing.

## Comparison

| Scenario | Metric | Node.js | Rust | Rust gain |
|---|---|---:|---:|---:|
| Cold / light | p50 (Init + Duration) | 641.93 ms | 172.99 ms | **73.05%** |
| | p95 | 681.23 ms | 190.40 ms | 72.05% |
| | Client p50 | 921.75 ms | 450.41 ms | 51.14% |
| | Avg max memory | 101.27 MB | 20.27 MB | 79.99% |
| Warm / light | p50 (Duration) | 4.42 ms | 2.79 ms | **36.88%** |
| | p95 | 11.57 ms | 3.86 ms | 66.64% |
| | Client p50 | 204.19 ms | 203.94 ms | 0.12% |
| | Avg max memory | 116.21 MB | 20.00 MB | 82.79% |
| Warm / heavy | p50 (Duration) | 35.40 ms | 31.93 ms | **9.80%** |
| | p95 | 49.82 ms | 41.75 ms | 16.20% |
| | Client p50 | 711.53 ms | 673.23 ms | 5.38% |
| | Avg max memory | 140.69 MB | 24.00 MB | 82.94% |

*Samples: cold 30/30, warm 500/500 per mode. Gain = `(1 - rust/node) × 100`.*

### What the numbers mean

**Cold starts are where Rust wins decisively.** A new Rust environment is ready and has served its
first read in a median of 173 ms versus 642 ms for Node.js — about **3.7× faster cold**. Node pays
for starting V8 and loading the JavaScript driver before it can connect; the Rust binary has a
much smaller init path. The advantage survives in the client-observed number (450 ms vs 922 ms,
more than 2× better), so this is not an artifact of the measurement setup.

**Warm, I/O-bound reads: Rust is faster on the server but the difference disappears in the
network.** Server-side p50 is 2.79 ms vs 4.42 ms (~37% lower) and p95 is 3.86 ms vs 11.57 ms (~67%
lower), so Rust also has a much tighter tail. Yet client-observed p50 is 204 ms for both: the
network round-trip dwarfs the 1.6 ms server-side saving. For a remote caller doing typical CRUD,
users will not notice which language serves the request.

**Warm, CPU-bound work: a consistent but modest Rust edge.** Rust is ~10% faster at p50 and ~16%
faster at p95, with a visibly better tail. This is in line with the caveat that 512 MB gives only
~0.3 vCPU, shared between the same MongoDB fetch and BSON decoding work; the benchmarked Rust build
also copied the documents through an intermediate `json!` value, which narrows the gap. This is a
scenario worth re-running at 1 full vCPU before drawing firm conclusions.

**Tail behavior.** Node's relative tail is fatter: for warm/light, p95/p50 is ~2.6× on Node vs
~1.4× on Rust (11.57 vs 4.42 ms, 3.86 vs 2.79 ms), consistent with V8 GC and JIT effects. Rust's
p95 stays close to its p50 in every scenario.

**Memory.** Rust's peak memory is 20–24 MB across all scenarios; Node's grows from 101 MB cold to
141 MB on the heavy path. That is a 5–6× smaller footprint (~80% lower), independent of speed.

## Cost advantages

Lambda bills **configured memory × billed duration** (duration rounded up to 1 ms). Since both
functions were deployed at 512 MB, the cost difference in this benchmark comes entirely from
speed; memory footprint matters when right-sizing the deployment.

Illustrative compute cost for 1 million invocations at 512 MB, using arm64 Lambda pricing of
~$0.0000133334 per GB-second (requests at ~$0.20 per million are additional and identical for
both):

| Scenario (512 MB) | Node.js compute / 1M | Rust compute / 1M | Rust saving |
|---|---:|---:|---:|
| Cold / light | ~$4.28 | ~$1.15 | ~3.7× cheaper |
| Warm / light | ~$0.029 | ~$0.019 | ~1.6× cheaper |
| Warm / heavy | ~$0.236 | ~$0.213 | ~1.1× cheaper |

Takeaways:

- **Cold-heavy workloads** (spiky traffic, scale-to-zero APIs) see the largest cost win: Rust's
  faster init alone cuts per-invocation compute cost by roughly 3.7×.
- **Warm, light workloads** are cheap either way. At ~$0.20 per million requests, the request
  charge dominates the ~$0.02–0.03 per million compute cost, so language choice barely moves the
  bill.
- **Memory headroom enables further savings.** Node's peak usage of 141 MB requires a larger
  configured memory (and therefore more expensive per millisecond at the same duration) than
  Rust's 24 MB, which can comfortably run in a much smaller configuration. Because memory also
  scales CPU, right-sizing is most attractive for I/O-bound light workloads; CPU-bound heavy
  workloads should keep enough memory for CPU. The cleanest way to express the result is: at
  identical memory, Rust is 1.1–3.7× cheaper; with right-sized memory its floor is lower still.
- These are compute-only estimates; data transfer, CloudWatch Logs and Atlas costs are excluded
  and are identical or independent in this setup.

## Future tests

1. **Run from an EC2 instance in `us-east-1`** (or another in-region host) to remove laptop
   network jitter from client-observed latency and isolate the Lambda service overhead.
2. **Run at 1769 MB (1 full vCPU)**, and sweep memory (256, 512, 1024, 1769 MB) to see how the
   CPU-bound heavy gap grows when CPU is no longer throttled.
3. **Repeat the whole run 3 times at different times of day** and report ranges or bootstrap
   confidence intervals; raise `COLD` to 50+ so p95 is more stable.
4. **Re-deploy and re-measure the heavy scenario after the Rust serialization fix.** The handler
   now serializes a derived `Serialize` struct directly over `&[Document]` instead of `json!` +
   `Value`; re-run to see how much of the ~10% heavy gap remains.
5. **Test concurrency.** Pre-warm N environments and run 10–50 parallel invocations to measure
   throughput and latency under load, not just single-stream warm latency.
6. **Separate init from handler time** in cold starts and compare `PublishVersion` + `Qualifier`
   as the cold-start forcing mechanism instead of environment-variable updates.
7. **End-to-end HTTP tests** through the API Gateway endpoints (with a load generator such as k6
   or hey), keeping in mind API Gateway adds shared overhead to both languages.
8. **Explore other workloads:** writes, multi-document transactions, larger documents, and
   database-side aggregation vs in-code aggregation.
9. **Different Atlas tiers** (M0 vs M10) to quantify how much of the absolute latency and
   tail variance comes from the database side.
