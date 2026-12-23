import {
  LambdaClient, InvokeCommand, GetFunctionConfigurationCommand,
  UpdateFunctionConfigurationCommand, waitUntilFunctionUpdatedV2,
} from "@aws-sdk/client-lambda";
import { writeFileSync } from "node:fs";

const REGION = process.env.AWS_REGION ?? "us-east-1";
const COLD = +(process.env.COLD ?? 30);   // forced cold starts per function
const WARM = +(process.env.WARM ?? 500);  // warm invocations per function per mode
const FNS = { node: "bench-node", rust: "bench-rust" };

const lambda = new LambdaClient({ region: REGION });
const shuffle = (a) => a.map((x) => [Math.random(), x]).sort((p, q) => p[0] - q[0]).map((x) => x[1]);

async function invoke(fn, payload) {
  const t0 = performance.now();
  const r = await lambda.send(new InvokeCommand({
    FunctionName: fn,
    Payload: new TextEncoder().encode(JSON.stringify(payload)),
    LogType: "Tail",
  }));
  const client = performance.now() - t0;
  if (r.FunctionError) throw new Error(`${fn}: ${Buffer.from(r.Payload).toString()}`);
  const log = Buffer.from(r.LogResult ?? "", "base64").toString();
  const m = log.match(
    /Duration: ([\d.]+) ms\s+Billed Duration: (\d+) ms\s+Memory Size: (\d+) MB\s+Max Memory Used: (\d+) MB(?:\s+Init Duration: ([\d.]+) ms)?/
  );
  if (!m) throw new Error("REPORT line not found in log tail");
  const init = m[5] ? +m[5] : 0;
  return { client, duration: +m[1], billed: +m[2], mem: +m[4], init, total: +m[1] + init, cold: !!m[5] };
}

async function forceCold(fn) {
  const cfg = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: fn }));
  const vars = { ...(cfg.Environment?.Variables ?? {}), BENCH_NONCE: String(Date.now()) };
  await lambda.send(new UpdateFunctionConfigurationCommand({ FunctionName: fn, Environment: { Variables: vars } }));
  await waitUntilFunctionUpdatedV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: fn });
}

const raw = []; // {phase, mode, lang, ...metrics}

// ---- COLD: change config -> next invoke must create a fresh environment
console.log(`Cold phase: ${COLD} per function`);
for (let i = 0; i < COLD; i++) {
  for (const lang of shuffle(Object.keys(FNS))) {
    await forceCold(FNS[lang]);
    const s = await invoke(FNS[lang], { mode: "light" });
    if (s.cold) raw.push({ phase: "cold", mode: "light", lang, ...s });
  }
  process.stdout.write(".");
}
console.log();

// ---- WARM: interleave languages so network/time-of-day effects hit both equally
for (const mode of ["light", "heavy"]) {
  console.log(`Warm phase (${mode}): ${WARM} per function`);
  for (const lang of Object.keys(FNS)) for (let i = 0; i < 20; i++) await invoke(FNS[lang], { mode }); // warm-up, discarded
  let dropped = 0;
  for (let i = 0; i < WARM; i++) {
    for (const lang of shuffle(Object.keys(FNS))) {
      const s = await invoke(FNS[lang], { mode });
      if (s.cold) { dropped++; continue; }
      raw.push({ phase: "warm", mode, lang, ...s });
    }
  }
  if (dropped) console.log(`  (discarded ${dropped} unexpected cold starts)`);
}

// ---- Stats
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const f = (x) => +x.toFixed(2);

const rows = [];
for (const phase of ["cold", "warm"]) {
  for (const mode of phase === "cold" ? ["light"] : ["light", "heavy"]) {
    const g = {};
    for (const lang of Object.keys(FNS)) {
      const d = raw.filter((r) => r.phase === phase && r.mode === mode && r.lang === lang);
      const key = phase === "cold" ? "total" : "duration"; // cold = init + handler
      g[lang] = {
        n: d.length,
        p50: pct(d.map((r) => r[key]), 50), p95: pct(d.map((r) => r[key]), 95), p99: pct(d.map((r) => r[key]), 99),
        clientP50: pct(d.map((r) => r.client), 50), clientP95: pct(d.map((r) => r.client), 95),
        mem: avg(d.map((r) => r.mem)),
      };
    }
    const gain = (k) => f((1 - g.rust[k] / g.node[k]) * 100) + "%";
    rows.push({
      phase, mode,
      "node p50 ms": f(g.node.p50), "rust p50 ms": f(g.rust.p50), "p50 rust gain": gain("p50"),
      "node p95 ms": f(g.node.p95), "rust p95 ms": f(g.rust.p95), "p95 rust gain": gain("p95"),
      "node client p50": f(g.node.clientP50), "rust client p50": f(g.rust.clientP50), "client p50 gain": gain("clientP50"),
      "node MB": f(g.node.mem), "rust MB": f(g.rust.mem), "mem gain": gain("mem"),
      "n node/rust": `${g.node.n}/${g.rust.n}`,
    });
  }
}
console.table(rows);
writeFileSync("results.json", JSON.stringify({ region: REGION, COLD, WARM, rows, raw }, null, 2));
console.log("Saved results.json");
