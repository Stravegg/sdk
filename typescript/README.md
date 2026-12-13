# @strave/sdk

The official TypeScript SDK for [Strave API v2](https://strave.gg/docs/api). It has no
dependencies and runs in Node.js 20 or later, Bun, Deno, browsers, and edge runtimes.

```sh
npm install @strave/sdk
```

```ts
import { createStraveClient, paginate } from "@strave/sdk";

// The Sandbox needs no account. Without options, the client reads STRAVE_SANDBOX and STRAVE_API_KEY.
const strave = createStraveClient({ sandbox: true });

const { data: event } = await strave.events.get("event_sbx_eml_s7");
for await (const match of paginate((cursor) => strave.events.listMatches(event.id, { cursor })))
	console.log(match.matchNumber, match.status, match.scoreA, match.scoreB);
```

## Change data

Writes need the revision that you read. If another person changed the resource, the API answers
with `revision_mismatch`.

```ts
import { StraveApiError } from "@strave/sdk";

const { data: playday } = await strave.playdays.get(eventId, playdayId);
try {
	await strave.playdays.activate(eventId, playdayId, { revision: playday.revision });
} catch (error) {
	if (error instanceof StraveApiError && error.code === "revision_mismatch") {
		// Read the playday again and decide.
	} else throw error;
}
```

## Follow a live event

```ts
for await (const change of strave.events.stream(event.id)) console.log(change.type, change.data);
```

## Receive webhooks

```ts
import { createWebhookHandler } from "@strave/sdk/webhooks";

export const POST = createWebhookHandler({
	secret: process.env.STRAVE_WEBHOOK_SECRET!,
	onEvent: async ({ deliveryId, event }) => console.log(deliveryId, event.type),
});
```

For servers without `Request` and `Response`, call `verifyWebhook` with the headers and the raw body.

## Sign in

```ts
createStraveClient({ apiKey: "strave_sk_..." });
createStraveClient({ accessToken: () => readToken() });
createStraveClient({ clientCredentials: { clientId, clientSecret, scopes: ["event:read"] } });
createStraveClient({ oidcWorkload: { clientId, getAssertion } });
```

## Effect v4

`@strave/sdk/effect` has the same operations as Effects, with tagged errors and `Stream`. Install
`effect` version 4.

```ts
import { Effect, Stream } from "effect";
import { paginate, StraveClient } from "@strave/sdk/effect";

const program = Effect.gen(function* () {
	const strave = yield* StraveClient;
	yield* paginate((cursor) => strave.events.listMatches("event_sbx_eml_s7", { cursor })).pipe(
		Stream.runForEach((match) => Effect.log(match.id)),
	);
}).pipe(
	Effect.catchTag("StraveRateLimitError", (error) => Effect.logWarning(error.message)),
	Effect.provide(StraveClient.sandboxLayer),
);
```

`StraveClient.layerConfig()` reads the same variables through the Effect `ConfigProvider`.
