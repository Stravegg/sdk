//! Checks that Strave sent a webhook request.

use crate::types::WebhookEvent;
use base64::{Engine, prelude::BASE64_STANDARD};
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The largest age that a delivery should have.
pub const DEFAULT_TOLERANCE: Duration = Duration::from_secs(300);

/// Answer these errors with status 401, except [`WebhookError::Secret`]. That one
/// means that your own secret is wrong.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum WebhookError {
    #[error("the request has no webhook headers")]
    Headers,
    #[error("the webhook delivery is too old")]
    Expired,
    #[error("the webhook signature does not match the secret")]
    Signature,
    #[error("the webhook secret is not whsec_ and Base64")]
    Secret,
    #[error("the webhook body is not a Strave event")]
    Body(#[from] serde_json::Error),
}

/// A delivery that Strave signed.
#[derive(Debug, Clone)]
pub struct VerifiedWebhook {
    /// Stays the same when Strave sends the delivery again. Use it to ignore repeats.
    pub delivery_id: String,
    pub event: WebhookEvent,
}

fn mac(secret: &str, id: &str, timestamp: &str, body: &[u8]) -> Result<Hmac<Sha256>, WebhookError> {
    let key = BASE64_STANDARD
        .decode(secret.strip_prefix("whsec_").unwrap_or(secret))
        .ok()
        .filter(|key| !key.is_empty())
        .ok_or(WebhookError::Secret)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).map_err(|_| WebhookError::Secret)?;
    mac.update(format!("{id}.{timestamp}.").as_bytes());
    mac.update(body);
    Ok(mac)
}

/// Signs a body as Strave does (Standard Webhooks, `v1,<base64>`). Use it in tests.
pub fn sign(secret: &str, id: &str, timestamp: u64, body: &[u8]) -> Result<String, WebhookError> {
    let mac = mac(secret, id, &timestamp.to_string(), body)?;
    let signature = BASE64_STANDARD.encode(mac.finalize().into_bytes());
    Ok(format!("v1,{signature}"))
}

/// Checks the signature and the age of a delivery. `body` must be the raw
/// request body. `header` returns a request header by its lowercase name:
///
/// ```
/// # fn check(secret: &str, headers: reqwest::header::HeaderMap, body: &[u8]) -> Result<(), strave::webhook::WebhookError> {
/// let delivery = strave::webhook::verify(secret, |name| headers.get(name)?.to_str().ok(), body)?;
/// # Ok(()) }
/// ```
pub fn verify<'a>(
    secret: &str,
    header: impl Fn(&str) -> Option<&'a str>,
    body: &[u8],
) -> Result<VerifiedWebhook, WebhookError> {
    verify_at(secret, header, body, SystemTime::now(), DEFAULT_TOLERANCE)
}

/// Like [`verify`], with your own clock and tolerance.
pub fn verify_at<'a>(
    secret: &str,
    header: impl Fn(&str) -> Option<&'a str>,
    body: &[u8],
    now: SystemTime,
    tolerance: Duration,
) -> Result<VerifiedWebhook, WebhookError> {
    let read = |name| header(name).ok_or(WebhookError::Headers);
    let delivery_id = read("webhook-id")?;
    let timestamp = read("webhook-timestamp")?;
    let signatures = read("webhook-signature")?;

    let now = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let sent = timestamp.parse().map_err(|_| WebhookError::Expired)?;
    if now.abs_diff(Duration::from_secs(sent)) > tolerance {
        return Err(WebhookError::Expired);
    }
    // During a secret rotation, the header has one signature for each secret.
    let expected = mac(secret, delivery_id, timestamp, body)?;
    let valid = signatures
        .split(' ')
        .filter_map(|entry| BASE64_STANDARD.decode(entry.strip_prefix("v1,")?).ok())
        .any(|signature| expected.clone().verify_slice(&signature).is_ok());
    if !valid {
        return Err(WebhookError::Signature);
    }
    Ok(VerifiedWebhook {
        delivery_id: delivery_id.into(),
        event: serde_json::from_slice(body)?,
    })
}
