import { MongoClient } from "mongodb";

const client = new MongoClient(process.env.MONGO_URI, { maxPoolSize: 5 });
const coll = client.db("bench").collection("items");

// Connect during the INIT phase, same as the Rust version, so both pay
// the connection cost in the same place.
await coll.findOne({ _id: 1 });

// Accepts both direct Lambda invoke payloads ({ mode, id, group }) and
// API Gateway HTTP API events (GET /node?mode=heavy&group=1).
function parseRequest(event) {
  if (!event.requestContext?.http && !event.httpMethod) return event;
  const params = { ...(event.queryStringParameters ?? {}) };
  if (event.body) Object.assign(params, JSON.parse(event.body));
  if (params.id !== undefined) params.id = Number(params.id);
  if (params.group !== undefined) params.group = Number(params.group);
  return params;
}

export const handler = async (event) => {
  const req = parseRequest(event);
  const mode = req.mode ?? "light";

  if (mode === "light") {
    // typical CRUD: one indexed read by _id
    const doc = await coll.findOne({ _id: req.id ?? 1 });
    return { statusCode: 200, body: JSON.stringify(doc) };
  }

  // heavy: read 1000 docs, aggregate in code, serialize everything
  const docs = await coll.find({ group: req.group ?? 1 }).limit(1000).toArray();
  const total = docs.reduce((s, d) => s + d.value, 0);
  return { statusCode: 200, body: JSON.stringify({ count: docs.length, total, docs }) };
};
