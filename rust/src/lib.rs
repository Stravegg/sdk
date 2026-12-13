#![doc = include_str!("../README.md")]

pub mod api;
mod client;
mod request;
mod stream;
pub mod types;
pub mod webhook;

pub use client::{API_BASE_URL, Builder, SANDBOX_BASE_URL, SANDBOX_TOKEN, Strave};
pub use request::{All, ApiError, Error, Item, Page, RateLimit, Request};
pub use stream::{EventStream, StreamEvent};
pub use types::ApiErrorCode;

/// Tells a field that is null (`Some(None)`) from an absent field (`None`).
fn present<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    T::deserialize(deserializer).map(Some)
}
