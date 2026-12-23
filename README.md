# Node.js vs Rust on AWS Lambda + MongoDB

A fairer benchmark than a "hello world": both functions talk to the same MongoDB Atlas cluster, run on the same architecture and memory size, and are measured with enough samples to report medians and tail latency instead of 5 runs.

## What is tested
| Scenario | What it does | What it mostly stresses |
|---|---|---|
| cold / light | New environment, then 1 indexed read | Init time + driver load + TLS connect |
| warm / light | 1 indexed read by `_id` | Network + DB wait (typical CRUD) |
| warm / heavy | Read 1000 docs, sum in code, JSON-serialize (~250 KB) | CPU: BSON decode + serialization |

## Fairness controls
- Same region as the Atlas cluster, both functions `arm64`, same memory (default 512 MB), same Mongo URI, same pool size.
- Connection is opened in the INIT phase in both, and cold results report **Init + Duration**.
- Cold starts are forced by changing an env var (guarantees a fresh execution environment).
- Languages are interleaved in random order, so network noise and time of day affect both equally.
- Warm-up runs are discarded; unexpected cold starts during the warm phase are dropped and reported.
- Reported: p50, p95 and client-observed latency (what a real caller sees), plus max memory used.

## Project layout
| Path | Description |
|---|---|
| `node/` | Node.js 22 Lambda handler (`bench-node`) |
| `rust/` | Rust Lambda (`bench-rust`), built with `cargo lambda` |
| `tools/seed.mjs` | Seeds 10,000 docs + index in Atlas |
| `tools/bench.mjs` | Runs the cold/warm benchmark and writes `results.json` |
| `template.yaml` | SAM template: both functions + HTTP API |

## Requirements
- AWS CLI + SAM CLI configured, with permissions to deploy CloudFormation/Lambda/API Gateway and to call `lambda:UpdateFunctionConfiguration` (used to force cold starts).
- Node.js 20+.
- Rust + `cargo-lambda` + Zig 0.13+ (`cargo lambda build --arm64` cross-compiles using Zig).
- A MongoDB Atlas cluster in the **same AWS region** (free tier M0 works, but a dedicated M10 gives less noisy results).
- For the test, allow `0.0.0.0/0` in Atlas network access (or use PrivateLink), and remove it afterwards.

## Setup

### 1. Configure environment
```bash
export MONGO_URI='mongodb+srv://USER:PASS@cluster.xxxxx.mongodb.net/?retryWrites=true'
export AWS_REGION=us-east-1          # same region as the cluster
```

### 2. Seed the database
```bash
(cd tools && npm install && node seed.mjs)   # 10,000 docs + index on group
```

### 3. Build both functions
```bash
(cd node && npm install --omit=dev)
(cd rust && cargo lambda build --release --arm64)   # -> rust/target/lambda/bench-rust/bootstrap
```

### 4. Deploy with SAM
```bash
sam deploy --guided \
  --stack-name bench \
  --parameter-overrides MongoUri="$MONGO_URI" MemorySize=512
```

Both `bench-node` and `bench-rust` are declared in `template.yaml`, so a single deploy creates both functions (plus the HTTP API below). Tune memory with `MemorySize=1769` (1 full vCPU), for example.

## HTTP endpoints
Both functions are also exposed through a public API Gateway HTTP API (GET), useful for manual smoke tests:

| Function | Endpoint |
|---|---|
| `bench-node` | `GET <NodeEndpoint>?mode=light&id=1` or `?mode=heavy&group=1` |
| `bench-rust` | `GET <RustEndpoint>?mode=light&id=1` or `?mode=heavy&group=1` |

The URLs are printed as stack outputs after `sam deploy` (`NodeEndpoint`, `RustEndpoint`):
```bash
aws cloudformation describe-stacks --stack-name bench --query 'Stacks[0].Outputs'
curl "$NODE_ENDPOINT?mode=heavy&group=1"
```

`bench.mjs` still invokes the functions directly with the AWS Lambda API, not through the HTTP API.

## Running the benchmark
```bash
(cd tools && node bench.mjs)
```

This runs ~2,100 invocations (a few minutes, cost is cents), prints the comparison table and saves `results.json` in the tools directory. Tune with `COLD=50 WARM=1000 node bench.mjs`.

## Getting results you can trust
1. Run it 3 times at different times of day and compare; trust patterns that repeat.
2. Repeat at another memory size, e.g. `MemorySize=1769` (1 full vCPU): Node benefits more from extra CPU.
3. Look at p95, not only p50. Node's GC and Rust's allocator behave differently in the tail.
4. Read "client p50": it includes network and the Lambda service, so it is the user-visible gain.
5. Expect the light scenario to show a small gain (DB wait dominates) and the heavy one a larger gain.
   If you see otherwise, that is a result worth reporting, not hiding.

## Known limits
- Lambda invoke from your laptop adds network jitter; run `bench.mjs` from an EC2 instance in the same region for cleaner client-side numbers.
- Atlas shared tiers (M0/M2/M5) have noisy neighbors.
- The Rust code was written for `mongodb` 3.x and `lambda_runtime` 0.13; if versions drift, adjust the small API differences.