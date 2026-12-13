use crate::{ApiError, ApiErrorCode, Error};
use reqwest::Url;
use serde::Deserialize;
use std::{env, fmt, future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};

/// The production base URL of Strave API v2.
pub const API_BASE_URL: &str = "https://strave.gg/api/v2";
/// The Sandbox has free, fixed test data and needs no account.
pub const SANDBOX_BASE_URL: &str = "https://strave.gg/api/v2/sandbox";
/// The public token that the Sandbox accepts. It is not a secret.
pub const SANDBOX_TOKEN: &str = "strave_sandbox";
const TOKEN_URL: &str = "https://strave.gg/api/auth/oauth2/token";

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type TokenFuture = Pin<Box<dyn Future<Output = Result<String, BoxError>> + Send>>;
type TokenSource = Box<dyn Fn() -> TokenFuture + Send + Sync>;

enum Credentials {
    None,
    ApiKey(String),
    AccessToken(TokenSource),
    Exchange(Exchange),
}

struct Exchange {
    client_id: String,
    proof: Proof,
    scope: String,
    /// The token and the time to renew it. The lock also makes callers share one exchange.
    token: Mutex<Option<(String, Instant)>>,
}

enum Proof {
    Secret(String),
    Workload(TokenSource),
}

/// A client for Strave API v2. A clone shares the connections and the access token.
#[derive(Clone)]
pub struct Strave(pub(crate) Arc<Inner>);

pub(crate) struct Inner {
    pub http: reqwest::Client,
    pub base_url: Url,
    pub sandbox: bool,
    pub installation_id: Option<String>,
    pub max_retries: u32,
    token_url: String,
    credentials: Credentials,
}

impl fmt::Debug for Strave {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Strave")
            .field("base_url", &self.0.base_url.as_str())
            .finish_non_exhaustive()
    }
}

impl Strave {
    /// Reads `STRAVE_API_KEY`, `STRAVE_SANDBOX`, `STRAVE_INSTALLATION_ID`,
    /// and `STRAVE_BASE_URL`.
    ///
    /// # Panics
    ///
    /// When `STRAVE_BASE_URL` is not a URL.
    pub fn from_env() -> Self {
        Self::builder().build()
    }

    pub fn builder() -> Builder {
        Builder::default()
    }

    pub fn is_sandbox(&self) -> bool {
        self.0.sandbox
    }

    pub(crate) async fn bearer(&self) -> Result<Option<String>, Error> {
        if self.0.sandbox {
            return Ok(Some(SANDBOX_TOKEN.into()));
        }
        Ok(match &self.0.credentials {
            Credentials::None => None,
            Credentials::ApiKey(key) => Some(key.clone()),
            Credentials::AccessToken(source) => Some(source().await.map_err(Error::Token)?),
            Credentials::Exchange(exchange) => Some(self.exchange(exchange).await?),
        })
    }

    async fn exchange(&self, exchange: &Exchange) -> Result<String, Error> {
        let mut current = exchange.token.lock().await;
        if let Some((token, renew_at)) = &*current
            && Instant::now() < *renew_at
        {
            return Ok(token.clone());
        }
        let mut form = vec![
            ("grant_type", "client_credentials".to_owned()),
            ("client_id", exchange.client_id.clone()),
            ("resource", API_BASE_URL.to_owned()),
        ];
        if !exchange.scope.is_empty() {
            form.push(("scope", exchange.scope.clone()));
        }
        match &exchange.proof {
            Proof::Secret(secret) => form.push(("client_secret", secret.clone())),
            Proof::Workload(assertion) => form.extend([
                (
                    "client_assertion_type",
                    "urn:ietf:params:oauth:client-assertion-type:jwt-bearer".to_owned(),
                ),
                ("client_assertion", assertion().await.map_err(Error::Token)?),
            ]),
        }
        let response = self
            .0
            .http
            .post(&self.0.token_url)
            .form(&form)
            .send()
            .await?;
        if !response.status().is_success() {
            let mut error = ApiError::read(response).await;
            error.code = ApiErrorCode::InvalidToken;
            error.message = "The token exchange failed.".into();
            return Err(error.into());
        }
        #[derive(Deserialize)]
        struct Answer {
            access_token: String,
            expires_in: Option<u64>,
        }
        let answer: Answer = serde_json::from_slice(&response.bytes().await?)?;
        let lifetime = answer.expires_in.unwrap_or(900).saturating_sub(30);
        *current = Some((
            answer.access_token.clone(),
            Instant::now() + Duration::from_secs(lifetime),
        ));
        Ok(answer.access_token)
    }
}

/// The settings of a client. A setting wins over its environment variable.
#[derive(Default)]
pub struct Builder {
    sandbox: Option<bool>,
    credentials: Option<Credentials>,
    installation_id: Option<String>,
    base_url: Option<String>,
    token_url: Option<String>,
    max_retries: Option<u32>,
    http: Option<reqwest::Client>,
}

fn source<F, R>(token: F) -> TokenSource
where
    F: Fn() -> R + Send + Sync + 'static,
    R: Future<Output = Result<String, BoxError>> + Send + 'static,
{
    Box::new(move || Box::pin(token()))
}

impl Builder {
    /// Turns the Sandbox on or off. In the Sandbox, the client sends only the
    /// public Sandbox token, never your credentials.
    pub fn sandbox(mut self, enabled: bool) -> Self {
        self.sandbox = Some(enabled);
        self
    }

    /// Uses a key that starts with `strave_sk_`.
    pub fn api_key(mut self, key: impl Into<String>) -> Self {
        self.credentials = Some(Credentials::ApiKey(key.into()));
        self
    }

    /// Gets an access token for each request.
    pub fn access_token<F, R>(mut self, token: F) -> Self
    where
        F: Fn() -> R + Send + Sync + 'static,
        R: Future<Output = Result<String, BoxError>> + Send + 'static,
    {
        self.credentials = Some(Credentials::AccessToken(source(token)));
        self
    }

    /// Gets and renews access tokens with an application secret.
    pub fn client_credentials(
        self,
        client_id: impl Into<String>,
        client_secret: impl Into<String>,
        scopes: &[&str],
    ) -> Self {
        self.exchange(
            client_id.into(),
            Proof::Secret(client_secret.into()),
            scopes,
        )
    }

    /// Exchanges the OIDC token of your platform, so you store no secret.
    pub fn oidc_workload<F, R>(
        self,
        client_id: impl Into<String>,
        assertion: F,
        scopes: &[&str],
    ) -> Self
    where
        F: Fn() -> R + Send + Sync + 'static,
        R: Future<Output = Result<String, BoxError>> + Send + 'static,
    {
        self.exchange(client_id.into(), Proof::Workload(source(assertion)), scopes)
    }

    fn exchange(mut self, client_id: String, proof: Proof, scopes: &[&str]) -> Self {
        self.credentials = Some(Credentials::Exchange(Exchange {
            client_id,
            proof,
            scope: scopes.join(" "),
            token: Mutex::default(),
        }));
        self
    }

    /// Sets the installation for esports and chat routes.
    pub fn installation_id(mut self, id: impl Into<String>) -> Self {
        self.installation_id = Some(id.into());
        self
    }

    /// Replaces the production or Sandbox URL, for example for a mock server.
    pub fn base_url(mut self, url: impl Into<String>) -> Self {
        self.base_url = Some(url.into());
        self
    }

    /// Replaces the URL of the token exchange, for example for a mock server.
    pub fn token_url(mut self, url: impl Into<String>) -> Self {
        self.token_url = Some(url.into());
        self
    }

    /// Sets the retries after `rate_limited`, 503, and network errors. The default is 2.
    pub fn max_retries(mut self, retries: u32) -> Self {
        self.max_retries = Some(retries);
        self
    }

    /// Uses your own HTTP client. Its total timeout also ends live streams.
    pub fn http_client(mut self, client: reqwest::Client) -> Self {
        self.http = Some(client);
        self
    }

    /// # Panics
    ///
    /// When the base URL is not a URL.
    pub fn build(self) -> Strave {
        let env = |name: &str| env::var(name).ok().filter(|value| !value.is_empty());
        let sandbox = self.sandbox.unwrap_or_else(|| {
            env("STRAVE_SANDBOX").is_some_and(|value| value == "1" || value == "true")
        });
        let default = if sandbox {
            SANDBOX_BASE_URL
        } else {
            API_BASE_URL
        };
        let base_url = self
            .base_url
            .or_else(|| env("STRAVE_BASE_URL"))
            .unwrap_or_else(|| default.into());
        let base_url = Url::parse(&base_url)
            .ok()
            .filter(|url| !url.cannot_be_a_base())
            .unwrap_or_else(|| panic!("`{base_url}` is not a base URL"));
        Strave(Arc::new(Inner {
            http: self.http.unwrap_or_default(),
            base_url,
            sandbox,
            installation_id: self
                .installation_id
                .or_else(|| env("STRAVE_INSTALLATION_ID")),
            max_retries: self.max_retries.unwrap_or(2),
            token_url: self.token_url.unwrap_or_else(|| TOKEN_URL.into()),
            credentials: self
                .credentials
                .or_else(|| env("STRAVE_API_KEY").map(Credentials::ApiKey))
                .unwrap_or(Credentials::None),
        }))
    }
}
