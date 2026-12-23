use std::collections::HashMap;

use futures::TryStreamExt;
use lambda_runtime::{run, service_fn, Error, LambdaEvent};
use mongodb::{
    bson::{doc, Document},
    options::ClientOptions,
    Client, Collection,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize)]
struct HeavyResp<'a> {
    count: usize,
    total: i64,
    docs: &'a [Document],
}

#[derive(Deserialize, Default)]
struct Body {
    mode: Option<String>,
    id: Option<i32>,
    group: Option<i32>,
}

#[derive(Deserialize)]
struct Req {
    mode: Option<String>,
    id: Option<i32>,
    group: Option<i32>,
    // API Gateway HTTP API event fields (absent on direct Lambda invokes).
    #[serde(rename = "queryStringParameters", default)]
    query_string_parameters: Option<HashMap<String, String>>,
    #[serde(default)]
    body: Option<String>,
}

async fn handler(coll: Collection<Document>, event: LambdaEvent<Req>) -> Result<Value, Error> {
    let req = event.payload;

    // Direct invoke: { mode, id, group }. HTTP API: GET /rust?mode=heavy&group=1
    let (mode, id, group) = match req.query_string_parameters {
        None => (req.mode, req.id, req.group),
        Some(q) => {
            let mut body = Body::default();
            if let Some(raw) = &req.body {
                body = serde_json::from_str(raw)?;
            }
            let mode = body.mode.or_else(|| q.get("mode").cloned()).or(req.mode);
            let id = body.id.or_else(|| q.get("id").and_then(|v| v.parse().ok())).or(req.id);
            let group = body.group.or_else(|| q.get("group").and_then(|v| v.parse().ok())).or(req.group);
            (mode, id, group)
        }
    };

    if mode.as_deref().unwrap_or("light") == "light" {
        // typical CRUD: one indexed read by _id
        let one = coll.find_one(doc! { "_id": id.unwrap_or(1) }).await?;
        return Ok(json!({ "statusCode": 200, "body": serde_json::to_string(&one)? }));
    }

    // heavy: read 1000 docs, aggregate in code, serialize everything
    let docs: Vec<Document> = coll
        .find(doc! { "group": group.unwrap_or(1) })
        .limit(1000)
        .await?
        .try_collect()
        .await?;
    let total: i64 = docs.iter().map(|d| d.get_i32("value").unwrap_or(0) as i64).sum();
    // Serialize directly from the docs (no intermediate serde_json::Value tree),
    // matching Node's single-pass JSON.stringify.
    let body = serde_json::to_string(&HeavyResp {
        count: docs.len(),
        total,
        docs: &docs,
    })?;
    Ok(json!({ "statusCode": 200, "body": body }))
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    let mut opts = ClientOptions::parse(std::env::var("MONGO_URI")?).await?;
    opts.max_pool_size = Some(5);
    let client = Client::with_options(opts)?;
    let coll: Collection<Document> = client.database("bench").collection("items");

    // Connect during the INIT phase, same as the Node version.
    coll.find_one(doc! { "_id": 1 }).await?;

    run(service_fn(move |event| {
        let c = coll.clone();
        async move { handler(c, event).await }
    }))
    .await
}
