# Strave SDK for Rust

The official Rust SDK for [Strave API v2](https://strave.gg/docs/api). It is async and uses
`reqwest` and `tokio`.

```sh
cargo add strave
```

```rust,no_run
# async fn run() -> Result<(), strave::Error> {
use strave::{Strave, api::ListEventMatchesOptions};

// The Sandbox needs no account. `Strave::from_env()` reads STRAVE_SANDBOX and STRAVE_API_KEY.
let strave = Strave::builder().sandbox(true).build();

let event = strave.events().get("event_sbx_eml_s7").await?.data;
let completed = ListEventMatchesOptions {
    status: Some("completed".into()),
    ..Default::default()
};
let mut matches = strave.events().list_matches(&event.id, completed).all();
while let Some(game) = matches.next().await? {
    println!("{} {}", game.id, game.status);
}
# Ok(()) }
```

Await a list to get one page. `.limit()` and `.cursor()` select the page, and `.all()` reads every page.

## Change data

Writes need the revision that you read. If another person changed the resource, the API answers
with `revision_mismatch`.

```rust,no_run
# async fn run(strave: strave::Strave, event_id: &str, playday_id: &str) -> Result<(), strave::Error> {
use strave::ApiErrorCode;

let playday = strave.playdays().get(event_id, playday_id).await?.data;
match strave.playdays().activate(event_id, playday_id, playday.revision).await {
    Err(error) if error.code() == Some(&ApiErrorCode::RevisionMismatch) => {
        // Read the playday again and decide.
    }
    result => println!("{}", result?.data.revision),
}
# Ok(()) }
```

An optional field that you can also clear has the type `Option<Option<T>>`: `Some(None)` clears it.

## Follow a live event

```rust,no_run
# async fn run(strave: strave::Strave, event_id: &str) -> Result<(), strave::Error> {
let mut changes = strave.events().stream(event_id);
while let Some(change) = changes.next().await? {
    println!("{} {}", change.r#type, change.data);
}
# Ok(()) }
```

## Receive webhooks

```rust,no_run
# fn run(secret: &str, headers: reqwest::header::HeaderMap, body: &[u8]) -> Result<(), strave::webhook::WebhookError> {
let delivery = strave::webhook::verify(secret, |name| headers.get(name)?.to_str().ok(), body)?;
println!("{} {:?}", delivery.delivery_id, delivery.event.r#type);
# Ok(()) }
```

## Sign in

```rust,no_run
use strave::Strave;

Strave::builder().api_key("strave_sk_...").build();
Strave::builder().access_token(|| async { Ok("token".to_owned()) }).build();
Strave::builder().client_credentials("app_...", "secret", &["event:read"]).build();
Strave::builder().oidc_workload("app_...", || async { Ok("assertion".to_owned()) }, &["event:read"]).build();
```
