import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Stream } from "effect";
import { paginate, StraveClient } from "../src/effect.ts";

const failure = (status: number, code: string) =>
	Response.json({ error: { code, message: code, requestId: "req_1", details: {} } }, { status });

describe("Effect client", () => {
	it.effect("reads its configuration and every page", () =>
		Effect.gen(function* () {
			const strave = yield* StraveClient;
			expect(strave.isSandbox).toBe(true);
			const matches = yield* paginate((cursor) =>
				strave.events.listMatches("event_1", { ...(cursor && { cursor }) }),
			).pipe(Stream.runCollect);
			expect(Array.from(matches, ({ id }) => id)).toEqual(["first", "last"]);
		}).pipe(
			Effect.provide(
				StraveClient.layerConfig({
					fetch: async (input) => {
						const first = !new URL(input).searchParams.has("cursor");
						return Response.json({
							data: [{ id: first ? "first" : "last" }],
							meta: { hasMore: first, nextCursor: first ? "next" : null },
						});
					},
				}).pipe(
					Layer.provide(
						ConfigProvider.layer(ConfigProvider.fromUnknown({ STRAVE_SANDBOX: "true" })),
					),
				),
			),
		),
	);

	it.effect.each([
		[401, "invalid_token", "StraveAuthError"],
		[404, "not_found", "StraveApiError"],
		[412, "revision_mismatch", "StraveRevisionMismatchError"],
		[429, "quota_exceeded", "StraveRateLimitError"],
	] as const)("fails with a typed error for status %s", ([status, code, tag]) =>
		Effect.gen(function* () {
			const strave = yield* StraveClient;
			const error = yield* Effect.flip(strave.events.get("event_1"));
			expect(error).toMatchObject({ _tag: tag, code });
		}).pipe(
			Effect.provide(
				StraveClient.layer({ sandbox: true, fetch: async () => failure(status, code) }),
			),
		),
	);

	it.effect("closes the connection when the stream stops early", () =>
		Effect.gen(function* () {
			let closed = false;
			const body = new ReadableStream<Uint8Array>({
				start: (controller) =>
					controller.enqueue(
						new TextEncoder().encode('id: 1\ndata: {"id":"1","type":"snapshot"}\n\n'),
					),
				cancel: () => void (closed = true),
			});
			const layer = StraveClient.layer({ sandbox: true, fetch: async () => new Response(body) });
			const events = yield* StraveClient.pipe(
				Effect.flatMap((strave) =>
					strave.events.stream("event_1").pipe(Stream.take(1), Stream.runCollect),
				),
				Effect.provide(layer),
			);
			expect(Array.from(events, ({ type }) => type)).toEqual(["snapshot"]);
			expect(closed).toBe(true);
		}),
	);
});
