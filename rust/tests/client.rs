use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
    time::Duration,
};
use strave::{ApiErrorCode, Builder, Strave, types};
use tokio::time::{Instant, advance};

/// A server that answers each connection with the next reply and records the request.
struct Server {
    url: String,
    requests: Arc<Mutex<Vec<String>>>,
}

/// `None` closes the connection without an answer.
fn serve(replies: Vec<Option<String>>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = requests.clone();
    std::thread::spawn(move || {
        for reply in replies {
            let (mut connection, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(connection.try_clone().unwrap());
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                reader.read_line(&mut request).unwrap();
            }
            let length = value(&request, "content-length").map_or(0, |text| text.parse().unwrap());
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            request.push_str(&String::from_utf8(body).unwrap());
            seen.lock().unwrap().push(request);
            if let Some(reply) = reply {
                connection.write_all(reply.as_bytes()).unwrap();
            }
        }
    });
    Server { url, requests }
}

impl Server {
    fn client(&self, settings: Builder) -> Strave {
        // An idle connection has a timer, which the paused clock would jump to.
        let http = reqwest::Client::builder()
            .pool_max_idle_per_host(0)
            .no_proxy();
        settings
            .base_url(&self.url)
            .token_url(format!("{}/token", self.url))
            .http_client(http.build().unwrap())
            .build()
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

fn value<'a>(request: &'a str, name: &str) -> Option<&'a str> {
    let mut lines = request.lines();
    lines.find_map(|line| line.strip_prefix(name)?.strip_prefix(": "))
}

fn reply(status: u16, headers: &str, body: &str) -> Option<String> {
    let length = body.len();
    Some(format!(
        "HTTP/1.1 {status} X\r\nconnection: close\r\ncontent-length: {length}\r\n{headers}\r\n{body}"
    ))
}

fn failure(status: u16, code: &str, headers: &str) -> Option<String> {
    let body = format!(
        r#"{{"error":{{"code":"{code}","message":"Refused.","requestId":"req_1","details":{{}}}}}}"#
    );
    reply(status, headers, &body)
}

const HEALTH: &str = r#"{"status":"ok","version":"v2"}"#;
const DELETED: &str = r#"{"data":{"deleted":true}}"#;

fn sandbox() -> Builder {
    Strave::builder().sandbox(true)
}

fn live() -> Builder {
    Strave::builder().sandbox(false)
}

#[tokio::test]
async fn sends_the_revision_a_command_key_and_the_query() {
    let server = serve(vec![
        reply(
            200,
            "x-ratelimit-remaining: 9988\r\nidempotency-replayed: true\r\n",
            DELETED,
        ),
        reply(
            200,
            "",
            r#"{"data":[],"meta":{"nextCursor":null,"hasMore":false}}"#,
        ),
    ]);
    let client = server.client(live().api_key("strave_sk_1").installation_id("inst_1"));

    let result = client
        .webhooks()
        .delete_endpoint("app_1", "hook/1", 7)
        .idempotency_key("key_1")
        .await
        .unwrap();
    assert!(result.data.deleted && result.replayed);
    assert_eq!(
        (result.rate_limit.remaining, result.rate_limit.limit),
        (Some(9988), None)
    );
    let filters = strave::api::ListEventMatchesOptions {
        stage_id: Some("stage 1".into()),
        ..Default::default()
    };
    client
        .events()
        .list_matches("event_1", filters)
        .limit(5)
        .await
        .unwrap();

    let requests = server.requests();
    assert!(
        requests[0].starts_with("DELETE /developer/apps/app_1/webhook-endpoints/hook%2F1 "),
        "{}",
        requests[0]
    );
    assert_eq!(
        value(&requests[0], "authorization"),
        Some("Bearer strave_sk_1")
    );
    assert_eq!(value(&requests[0], "if-match"), Some("\"7\""));
    assert_eq!(value(&requests[0], "idempotency-key"), Some("key_1"));
    assert_eq!(
        value(&requests[0], "strave-installation-id"),
        Some("inst_1")
    );
    assert!(requests[1].starts_with("GET /events/event_1/matches?stageId=stage+1&limit=5 "));
}

#[tokio::test]
async fn reads_every_page() {
    let page = |ids: &str, cursor: &str| {
        let body = format!(
            r#"{{"data":[{ids}],"meta":{{"nextCursor":{cursor},"hasMore":{}}}}}"#,
            cursor != "null"
        );
        reply(200, "", &body)
    };
    let map = |id: &str| format!(r#"{{"id":"{id}","name":"{id}","slug":"{id}","imageUrl":""}}"#);
    let server = serve(vec![
        page(&format!("{},{}", map("a"), map("b")), r#""next""#),
        page(&map("c"), "null"),
    ]);
    let mut maps = server
        .client(sandbox())
        .reference()
        .list_maps()
        .limit(2)
        .all();
    let mut ids = Vec::new();
    while let Some(map) = maps.next().await.unwrap() {
        ids.push(map.id);
    }
    assert_eq!(ids, ["a", "b", "c"]);
    assert!(server.requests()[1].contains("?limit=2&cursor=next "));
}

#[tokio::test]
async fn never_sends_a_real_credential_to_the_sandbox() {
    let server = serve(vec![reply(200, "", HEALTH), reply(200, "", "{}")]);
    let client = server.client(sandbox().api_key("strave_sk_live"));
    let _ = client.health().check().await;
    let _ = client.sandbox().overview().await;
    for request in server.requests() {
        assert_eq!(
            value(&request, "authorization"),
            Some("Bearer strave_sandbox")
        );
        assert!(!request.starts_with("GET /sandbox"));
    }
}

#[tokio::test(start_paused = true)]
async fn waits_as_the_api_asks_and_repeats_the_same_command() {
    let server = serve(vec![
        failure(429, "rate_limited", "retry-after: 2\r\n"),
        failure(503, "service_unavailable", ""),
        None,
        reply(200, "", "{}"),
    ]);
    let start = Instant::now();
    let client = server.client(sandbox().max_retries(3));
    // The last answer has no data. The test is only about the requests.
    let error = client.events().publish("event_1", 1).await.unwrap_err();
    assert!(matches!(error, strave::Error::Json(_)), "{error:?}");
    // The timer of Tokio is exact to one millisecond.
    assert_eq!(start.elapsed().as_secs(), 5);
    let requests = server.requests();
    assert_eq!(requests.len(), 4);
    let keys = requests
        .iter()
        .map(|request| value(request, "idempotency-key").unwrap());
    assert_eq!(keys.collect::<std::collections::HashSet<_>>().len(), 1);
}

#[tokio::test]
async fn does_not_retry_what_a_wait_cannot_fix() {
    for (reply, code) in [
        (
            failure(429, "quota_exceeded", ""),
            ApiErrorCode::QuotaExceeded,
        ),
        (
            failure(429, "rate_limited", "retry-after: 3600\r\n"),
            ApiErrorCode::RateLimited,
        ),
        (
            failure(409, "new_code", ""),
            ApiErrorCode::Other("new_code".into()),
        ),
        (reply(502, "", "<html>"), ApiErrorCode::InternalError),
    ] {
        let server = serve(vec![reply]);
        let error = server.client(sandbox()).health().check().await.unwrap_err();
        assert_eq!(error.code(), Some(&code));
    }
    // A write that can have succeeded.
    let server = serve(vec![None]);
    let client = server.client(sandbox());
    let body = types::MatchBestOf { best_of: 3 };
    let result = client
        .matches()
        .set_best_of("event_1", "match_1", &body, 1)
        .await;
    assert!(matches!(result, Err(strave::Error::Http(_))));
    assert_eq!(server.requests().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn renews_the_token_before_it_expires() {
    let server = serve(vec![
        reply(200, "", r#"{"access_token":"first","expires_in":900}"#),
        reply(200, "", HEALTH),
        reply(200, "", HEALTH),
        reply(200, "", r#"{"access_token":"second"}"#),
        reply(200, "", HEALTH),
    ]);
    let client = server.client(live().client_credentials("app_1", "secret", &["event:read"]));
    for pause in [0, 860, 20] {
        advance(Duration::from_secs(pause)).await;
        client.health().check().await.unwrap();
    }
    let requests = server.requests();
    let tokens: Vec<_> = requests
        .iter()
        .map(|request| value(request, "authorization"))
        .collect();
    let [first, second] = [Some("Bearer first"), Some("Bearer second")];
    assert_eq!(tokens, [None, first, first, None, second]);
    assert!(requests[0].contains("scope=event%3Aread"));
}

#[tokio::test(start_paused = true)]
async fn a_stream_continues_from_the_last_event() {
    let frame = |id: &str, kind: &str| {
        let event = format!(
            r#"{{"id":"{id}","type":"{kind}","eventId":"event_1","occurredAt":"","revision":1,"data":{{}}}}"#
        );
        format!("id: {id}\r\nevent: {kind}\r\ndata: {event}\r\n\r\n")
    };
    let server = serve(vec![
        reply(
            200,
            "",
            &format!(
                "retry: 3000\n\n: heartbeat\n\n{}{}",
                frame("1", "snapshot"),
                frame("2", "reconnect")
            ),
        ),
        reply(200, "", &frame("3", "match.updated")),
    ]);
    let start = Instant::now();
    let mut changes = server.client(sandbox()).events().stream("event_1");
    let mut ids = Vec::new();
    while let Some(change) = changes.next().await.unwrap() {
        ids.push(change.id);
    }
    assert_eq!(ids, ["1", "3"]);
    assert_eq!(value(&server.requests()[1], "last-event-id"), Some("2"));
    assert_eq!(start.elapsed().as_secs(), 3);
}

#[test]
fn tells_an_absent_field_from_null() {
    for (description, json) in [
        (None, "{}"),
        (Some(None), r#"{"description":null}"#),
        (Some(Some("Text".to_owned())), r#"{"description":"Text"}"#),
    ] {
        let update = types::UpdateApplication {
            description,
            ..Default::default()
        };
        assert_eq!(serde_json::to_string(&update).unwrap(), json);
        assert_eq!(
            serde_json::from_str::<types::UpdateApplication>(json).unwrap(),
            update
        );
    }
}
