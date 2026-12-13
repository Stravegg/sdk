# Changelog

All SDKs share one version.

## 0.3.0

The first release from this repository, with new SDKs for Python, Go, and Rust.

All SDKs have every operation of Strave API v2, the `STRAVE_SANDBOX` variable, and webhook
checks in the Standard Webhooks format.

### Changes for `@strave/sdk` users

- Types come from the API description. `StraveMap` is now `GameMap`.
- Each resource has its own group:
  - `events.getSettings`: `settings.get`
  - `events.listStages`: `stages.list`
  - `events.getBracket`: `bracket.get`
  - `events.listParticipants`: `participants.list`
  - `statistics.listEventPlayers`: `statistics.listPlayers`
- `esports.search(q)` is now `esports.search({ q })`.
- `requestItem` and `requestPage` are gone, because every operation has a method.
- Webhooks: `verifyWebhookSignature` is now `verifyWebhook`, and `signWebhookPayload` is now
  `signWebhook`. Both use the `webhook-id`, `webhook-timestamp`, and `webhook-signature` headers.
- Effect: `layerFromEnv` is now `layerConfig`, `streamEvent` is now `events.stream`, and
  `verifyWebhookSignatureEffect` is now `verifyWebhook`.
