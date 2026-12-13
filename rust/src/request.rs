use crate::{ApiErrorCode, Strave};
use reqwest::{Method, Response, StatusCode, header::HeaderMap};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::{
    collections::VecDeque,
    future::{Future, IntoFuture},
    pin::Pin,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// A longer wait than this belongs to the caller, not to a hidden retry.
const LONGEST_RETRY: Duration = Duration::from_secs(30);

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    /// The API refused the request.
    #[error(transparent)]
    Api(Box<ApiError>),
    #[error("the request did not reach the Strave API")]
    Http(#[from] reqwest::Error),
    #[error("the JSON does not have the expected shape")]
    Json(#[from] serde_json::Error),
    /// Your own function for an access token or an assertion failed.
    #[error("no access token")]
    Token(#[source] Box<dyn std::error::Error + Send + Sync>),
}

impl Error {
    /// The stable code of an API error.
    pub fn code(&self) -> Option<&ApiErrorCode> {
        match self {
            Self::Api(error) => Some(&error.code),
            _ => None,
        }
    }
}

impl From<ApiError> for Error {
    fn from(error: ApiError) -> Self {
        Self::Api(Box::new(error))
    }
}

/// A request that the API refused. Compare `code`, because it is stable.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message} ({code:?}, status {status}, request {request_id})")]
pub struct ApiError {
    pub status: StatusCode,
    pub code: ApiErrorCode,
    pub message: String,
    pub request_id: String,
    pub details: Value,
    pub rate_limit: RateLimit,
}

impl ApiError {
    pub(crate) async fn read(response: Response) -> Self {
        #[derive(Deserialize)]
        struct Body {
            error: Detail,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Detail {
            code: ApiErrorCode,
            message: String,
            request_id: String,
            #[serde(default)]
            details: Value,
        }
        let status = response.status();
        let rate_limit = RateLimit::read(response.headers());
        let request_id = text(response.headers(), "x-request-id");
        let body = response.bytes().await.unwrap_or_default();
        // A proxy can answer with a body that is not JSON. The status then says enough.
        let detail = serde_json::from_slice(&body).map_or_else(
            |_| Detail {
                code: ApiErrorCode::InternalError,
                message: status.canonical_reason().unwrap_or_default().into(),
                request_id: request_id.unwrap_or_default(),
                details: Value::Null,
            },
            |body: Body| body.error,
        );
        Self {
            status,
            code: detail.code,
            message: detail.message,
            request_id: detail.request_id,
            details: detail.details,
            rate_limit,
        }
    }
}

/// The monthly budget of the meter that a request used. `None` means that the
/// API sent no value.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RateLimit {
    pub resource: Option<String>,
    pub limit: Option<u64>,
    pub remaining: Option<u64>,
    pub used: Option<u64>,
    /// The time when the month restarts.
    pub reset: Option<SystemTime>,
}

fn text(headers: &HeaderMap, name: &str) -> Option<String> {
    headers.get(name)?.to_str().ok().map(Into::into)
}

impl RateLimit {
    fn read(headers: &HeaderMap) -> Self {
        let number = |name: &str| text(headers, name)?.parse().ok();
        Self {
            resource: text(headers, "x-ratelimit-resource"),
            limit: number("x-ratelimit-limit"),
            remaining: number("x-ratelimit-remaining"),
            used: number("x-ratelimit-used"),
            reset: number("x-ratelimit-reset").map(|at| UNIX_EPOCH + Duration::from_secs(at)),
        }
    }
}

/// One resource, or the result of one command.
#[derive(Debug, Clone)]
pub struct Item<T> {
    pub data: T,
    pub request_id: Option<String>,
    pub rate_limit: RateLimit,
    /// The API answered with the stored result of an earlier command.
    pub replayed: bool,
}

/// One page of a list.
#[derive(Debug, Clone)]
pub struct Page<T> {
    pub data: Vec<T>,
    /// `None` on the last page.
    pub next_cursor: Option<String>,
    pub request_id: Option<String>,
    pub rate_limit: RateLimit,
}

type Read<T> = fn(&HeaderMap, &[u8]) -> Result<T, Error>;

/// A request that is not sent yet. `.await` sends it.
#[must_use = "a request does nothing until you `.await` it"]
#[derive(Debug)]
pub struct Request<T> {
    call: Call,
    read: Read<T>,
}

#[derive(Debug, Clone)]
pub(crate) struct Call {
    pub client: Strave,
    pub method: Method,
    pub path: Vec<String>,
    pub query: Vec<(String, String)>,
    pub headers: Vec<(&'static str, String)>,
    pub idempotency_key: Option<String>,
    pub body: Option<Vec<u8>>,
}

#[derive(Deserialize)]
struct Envelope<T> {
    data: T,
    meta: Option<Meta>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    next_cursor: Option<String>,
    has_more: bool,
}

impl<T: DeserializeOwned> Request<T> {
    pub(crate) fn plain(client: &Strave, method: Method, path: &[&str]) -> Self {
        let read: Read<T> = |_, body| Ok(serde_json::from_slice(body)?);
        Self {
            call: Call::new(client, method, path),
            read,
        }
    }
}

impl<T: DeserializeOwned> Request<Item<T>> {
    pub(crate) fn item(client: &Strave, method: Method, path: &[&str]) -> Self {
        let read: Read<Item<T>> = |headers, body| {
            Ok(Item {
                data: serde_json::from_slice::<Envelope<T>>(body)?.data,
                request_id: text(headers, "x-request-id"),
                rate_limit: RateLimit::read(headers),
                replayed: text(headers, "idempotency-replayed").as_deref() == Some("true"),
            })
        };
        Self {
            call: Call::new(client, method, path),
            read,
        }
    }
}

impl<T: DeserializeOwned> Request<Page<T>> {
    pub(crate) fn page(client: &Strave, method: Method, path: &[&str]) -> Self {
        let read: Read<Page<T>> = |headers, body| {
            let Envelope { data, meta } = serde_json::from_slice(body)?;
            Ok(Page {
                data,
                next_cursor: meta
                    .filter(|meta| meta.has_more)
                    .and_then(|meta| meta.next_cursor),
                request_id: text(headers, "x-request-id"),
                rate_limit: RateLimit::read(headers),
            })
        };
        Self {
            call: Call::new(client, method, path),
            read,
        }
    }

    /// Sets the number of items on one page.
    pub fn limit(mut self, limit: u32) -> Self {
        self.call.set_query("limit", limit.to_string());
        self
    }

    /// Continues after the page that gave this `next_cursor`.
    pub fn cursor(mut self, cursor: impl Into<String>) -> Self {
        self.call.set_query("cursor", cursor.into());
        self
    }

    /// Reads the items of this page and of every page after it.
    pub fn all(self) -> All<T> {
        All {
            request: Some(self),
            items: VecDeque::new(),
        }
    }
}

/// The items of every page of a list.
#[derive(Debug)]
pub struct All<T> {
    request: Option<Request<Page<T>>>,
    items: VecDeque<T>,
}

impl<T: DeserializeOwned> All<T> {
    /// Returns the next item, or `None` after the last one.
    pub async fn next(&mut self) -> Result<Option<T>, Error> {
        loop {
            if let Some(item) = self.items.pop_front() {
                return Ok(Some(item));
            }
            let Some(request) = self.request.take() else {
                return Ok(None);
            };
            let Request { call, read } = &request;
            let page = Request {
                call: call.clone(),
                read: *read,
            }
            .send()
            .await?;
            self.items = page.data.into();
            self.request = page.next_cursor.map(|cursor| request.cursor(cursor));
        }
    }
}

impl<T> Request<T> {
    /// Replaces the random key of a command. Store the key to repeat the
    /// command safely after a restart.
    pub fn idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.call.idempotency_key = Some(key.into());
        self
    }

    pub(crate) fn revision(mut self, revision: i64) -> Self {
        self.call
            .headers
            .push(("if-match", format!("\"{revision}\"")));
        self
    }

    pub(crate) fn body(mut self, body: &impl Serialize) -> Self {
        // The generated types have string keys and no custom code, so this cannot fail.
        self.call.body = serde_json::to_vec(body).ok();
        self
    }

    /// Adds the fields of an object that are not null.
    pub(crate) fn query(mut self, fields: Value) -> Self {
        if let Value::Object(fields) = fields {
            for (name, value) in fields {
                match value {
                    Value::Null => {}
                    Value::String(value) => self.call.set_query(&name, value),
                    value => self.call.set_query(&name, value.to_string()),
                }
            }
        }
        self
    }

    async fn send(self) -> Result<T, Error> {
        let response = self.call.send().await?;
        let headers = response.headers().clone();
        (self.read)(&headers, &response.bytes().await?)
    }
}

impl<T: 'static> IntoFuture for Request<T> {
    type Output = Result<T, Error>;
    type IntoFuture = Pin<Box<dyn Future<Output = Self::Output> + Send>>;

    fn into_future(self) -> Self::IntoFuture {
        Box::pin(self.send())
    }
}

impl Call {
    pub fn new(client: &Strave, method: Method, path: &[&str]) -> Self {
        Self {
            client: client.clone(),
            method,
            path: path.iter().map(ToString::to_string).collect(),
            query: Vec::new(),
            headers: Vec::new(),
            idempotency_key: None,
            body: None,
        }
    }

    fn set_query(&mut self, name: &str, value: String) {
        self.query.retain(|(existing, _)| existing != name);
        self.query.push((name.into(), value));
    }

    pub async fn send(self) -> Result<Response, Error> {
        let client = &self.client.0;
        let mut url = client.base_url.clone();
        // The Sandbox helper routes are already below the Sandbox base URL.
        let nested = client.sandbox && self.path.first().is_some_and(|part| part == "sandbox");
        if let Ok(mut segments) = url.path_segments_mut() {
            segments
                .pop_if_empty()
                .extend(&self.path[usize::from(nested)..]);
        }
        if !self.query.is_empty() {
            url.query_pairs_mut().extend_pairs(&self.query);
        }
        let key = self
            .idempotency_key
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        // A repeated PUT, PATCH, or DELETE fails with revision_mismatch when the first one succeeded.
        let repeatable = self.method == Method::GET || self.method == Method::POST;

        let mut attempt = 0;
        loop {
            let mut request = client
                .http
                .request(self.method.clone(), url.clone())
                .header("accept", "application/json");
            for (name, value) in &self.headers {
                request = request.header(*name, value);
            }
            if let Some(body) = &self.body {
                request = request
                    .header("content-type", "application/json")
                    .body(body.clone());
            }
            if let Some(id) = &client.installation_id {
                request = request.header("strave-installation-id", id);
            }
            if self.method == Method::POST || self.method == Method::DELETE {
                request = request.header("idempotency-key", &key);
            }
            if let Some(token) = self.client.bearer().await? {
                request = request.bearer_auth(token);
            }

            let mut delay = Duration::from_millis(500 << attempt.min(10));
            let (error, transient) = match request.send().await {
                Ok(response) if response.status().is_success() => return Ok(response),
                Ok(response) => {
                    let retry_after = text(response.headers(), "retry-after")
                        .and_then(|value| value.parse().ok());
                    delay = retry_after.map_or(delay, Duration::from_secs);
                    let error = ApiError::read(response).await;
                    let transient = error.code == ApiErrorCode::RateLimited
                        || (repeatable && error.status == StatusCode::SERVICE_UNAVAILABLE);
                    (Error::from(error), transient)
                }
                Err(error) => {
                    let transient = repeatable && !error.is_builder();
                    (error.into(), transient)
                }
            };
            if attempt >= client.max_retries || !transient || delay > LONGEST_RETRY {
                return Err(error);
            }
            tokio::time::sleep(delay).await;
            attempt += 1;
        }
    }
}
