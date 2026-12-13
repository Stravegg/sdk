use crate::{Error, Strave, api::Events, request::Call};
use reqwest::{Method, Response};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

/// One change of a live event. The `snapshot` comes first and holds the full state.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamEvent {
    pub id: String,
    /// One of `snapshot`, `event.updated`, `match.updated`, `broadcast.updated`,
    /// and `playday.updated`.
    pub r#type: String,
    pub event_id: String,
    pub occurred_at: String,
    pub revision: i64,
    pub data: Value,
}

/// The live changes of one event. It reconnects by itself.
#[derive(Debug)]
pub struct EventStream {
    client: Strave,
    event_id: String,
    last_event_id: Option<String>,
    delay: Duration,
    state: State,
    buffer: Vec<u8>,
    data: String,
}

#[derive(Debug)]
enum State {
    New,
    Open(Response),
    /// The connection ended, and the stream goes on after a wait.
    Broken,
    Ended,
}

impl Events<'_> {
    /// Streams the live changes of one event. Works in Sandbox.
    pub fn stream(&self, event_id: &str) -> EventStream {
        EventStream {
            client: self.0.clone(),
            event_id: event_id.into(),
            last_event_id: None,
            delay: Duration::from_secs(1),
            state: State::New,
            buffer: Vec::new(),
            data: String::new(),
        }
    }
}

impl EventStream {
    /// Continues an earlier stream after the event with this ID.
    pub fn after(mut self, last_event_id: impl Into<String>) -> Self {
        self.last_event_id = Some(last_event_id.into());
        self
    }

    /// Waits for the next change. Returns `None` when the event has no more changes.
    pub async fn next(&mut self) -> Result<Option<StreamEvent>, Error> {
        loop {
            while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=end).collect();
                if let Some(event) = self.read_line(String::from_utf8_lossy(&line).trim_end())? {
                    if event.r#type != "reconnect" {
                        return Ok(Some(event));
                    }
                    self.state = State::Broken;
                }
            }
            match &mut self.state {
                State::New => self.connect().await?,
                State::Broken => {
                    tokio::time::sleep(self.delay).await;
                    self.connect().await?;
                }
                State::Open(response) => match response.chunk().await {
                    Ok(Some(chunk)) => self.buffer.extend_from_slice(&chunk),
                    // Only a reconnect event asks for a new connection. Any other end is final.
                    Ok(None) => self.state = State::Ended,
                    Err(_) => self.state = State::Broken,
                },
                State::Ended => return Ok(None),
            }
        }
    }

    async fn connect(&mut self) -> Result<(), Error> {
        self.buffer.clear();
        self.data.clear();
        let path = ["events", &self.event_id, "stream"];
        let mut call = Call::new(&self.client, Method::GET, &path);
        call.headers.push(("accept", "text/event-stream".into()));
        if let Some(id) = &self.last_event_id {
            call.headers.push(("last-event-id", id.clone()));
        }
        self.state = State::Open(call.send().await?);
        Ok(())
    }

    fn read_line(&mut self, line: &str) -> Result<Option<StreamEvent>, Error> {
        let (name, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match name {
            "id" => self.last_event_id = Some(value.into()),
            "data" => self.data.push_str(value),
            "retry" => {
                if let Ok(milliseconds) = value.parse() {
                    self.delay = Duration::from_millis(milliseconds);
                }
            }
            // A line that starts with a colon is a heartbeat.
            "" if line.is_empty() && !self.data.is_empty() => {
                return Ok(Some(serde_json::from_str(&std::mem::take(&mut self.data))?));
            }
            _ => {}
        }
        Ok(None)
    }
}
