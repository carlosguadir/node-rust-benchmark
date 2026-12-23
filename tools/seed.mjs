import { MongoClient } from "mongodb";

const c = new MongoClient(process.env.MONGO_URI);
const col = c.db("bench").collection("items");

await col.drop().catch(() => {});
const docs = Array.from({ length: 10000 }, (_, i) => ({
  _id: i + 1,
  group: (i % 10) + 1,   // 10 groups x 1000 docs
  value: i % 1000,
  name: `item-${i + 1}`,
  tags: ["a", "b", "c"],
  note: "x".repeat(120),
}));
await col.insertMany(docs);
await col.createIndex({ group: 1 });
console.log("seeded", await col.countDocuments(), "docs");
await c.close();
