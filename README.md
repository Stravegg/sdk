# Strave SDKs

The official SDKs for [Strave API v2](https://strave.gg/docs/api): Rainbow Six Siege
tournaments, live matches, statistics, and webhooks. Each SDK has every operation of the API.

| Language                                         | Install                             | Needs              |
| ------------------------------------------------ | ----------------------------------- | ------------------ |
| [TypeScript](typescript) (Promises or Effect v4) | `npm install @strave/sdk`           | Nothing            |
| [Python](python) (sync or async)                 | `pip install strave-sdk`            | `httpx`            |
| [Go](go)                                         | `go get github.com/Stravegg/sdk/go` | Standard library   |
| [Rust](rust) (async)                             | `cargo add strave`                  | `tokio`, `reqwest` |

## Start without an account

The Sandbox has fixed test data and is free. Set one variable, and every SDK uses it:

```sh
export STRAVE_SANDBOX=true
```

You can also turn it on in code (`sandbox: true`, `sandbox=True`, `WithSandbox(true)`,
`.sandbox(true)`). In the Sandbox, an SDK never sends your credentials.

The Sandbox does not have every route yet. The documentation of a method says
`Works in Sandbox.` when it does. Other methods answer with the error `not_found`.

To go live, remove `STRAVE_SANDBOX` and set `STRAVE_API_KEY`. You get a key in the
[developer portal](https://strave.gg/developers/applications).

| Variable                 | Use                                                           |
| ------------------------ | ------------------------------------------------------------- |
| `STRAVE_API_KEY`         | Your key (`strave_sk_...`).                                   |
| `STRAVE_SANDBOX`         | `true` or `1` selects the Sandbox.                            |
| `STRAVE_INSTALLATION_ID` | The installation for esports and chat routes.                 |
| `STRAVE_BASE_URL`        | Another base URL, for example `strave mock` on your computer. |

## What every SDK does

- **Pages.** One call reads every page of a list.
- **Safe commands.** Each command sends an idempotency key or a revision, so it cannot run twice.
- **Retries.** Two retries after `rate_limited`, status 503, and network errors, with the
  wait that the API asks for. `quota_exceeded` is never sent again.
- **Live streams.** A stream reconnects by itself and continues after the last event.
- **Tokens.** Client credentials and OIDC workloads, with renewal before a token expires.
- **Webhooks.** Checks the [Standard Webhooks](https://www.standardwebhooks.com) signature and
  the age of a delivery.

## Work on the SDKs

`openapi.json` describes the API. `codegen/` writes the types and the methods of each language
from it. The transport, streams, and webhooks are written by hand.

```sh
bun install
bun run sync      # Download the latest API description and write all generated files.
bun run generate  # Write the generated files from the current description.
```

When the API has a new operation, the generator asks you for its name. Add it to
[`codegen/names.ts`](codegen/names.ts). Every language uses the same names.

| Language   | Check                                                 |
| ---------- | ----------------------------------------------------- |
| TypeScript | `cd typescript && bun run typecheck && bun run test`  |
| Python     | `cd python && uv run mypy && uv run pytest`           |
| Go         | `cd go && go vet ./... && go test ./...`              |
| Rust       | `cd rust && cargo clippy --all-targets && cargo test` |

Set `STRAVE_LIVE_TESTS=1` to also test against the real Sandbox. For Rust, run
`cargo test -- --ignored`.

## License

MIT
