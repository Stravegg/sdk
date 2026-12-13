import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStraveClient, paginate, type StraveConfig } from "../src/index.ts";

type Sent = { url: URL; method: string; headers: Headers; body: string };

/** Answers each request with the next response and records what the client sent. */
function fakeApi(...responses: (Response | Error)[]) {
	const sent: Sent[] = [];
	const fetch: NonNullable<StraveConfig["fetch"]> = async (input, init = {}) => {
		sent.push({
			url: new URL(input),
			method: init.method ?? "GET",
			headers: new Headers(init.headers),
			body: String(init.body ?? ""),
		});
		const response = responses.shift();
		if (!response) throw new Error(`Unexpected request to ${input}`);
		if (response instanceof Error) throw response;
		return response;
	};
	return { sent, fetch };
}

const ok = (data: unknown, headers: Record<string, string> = {}) =>
	Response.json({ data }, { headers });
const page = (ids: string[], nextCursor: string | null) =>
	Response.json({
		data: ids.map((id) => ({ id })),
		meta: { nextCursor, hasMore: nextCursor !== null },
	});
const failure = (status: number, code: string, headers: Record<string, string> = {}) =>
	Response.json(
		{ error: { code, message: code, requestId: "req_1", details: {} } },
		{ status, headers },
	);

beforeEach(() => {
	vi.useFakeTimers();
	for (const name of ["API_KEY", "SANDBOX", "BASE_URL", "INSTALLATION_ID"])
		vi.stubEnv(`STRAVE_${name}`, "");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("requests", () => {
	it("sends the revision, a command key, and the query", async () => {
		const { sent, fetch } = fakeApi(
			ok({ revision: 8 }, { "x-ratelimit-remaining": "9988", "idempotency-replayed": "true" }),
			page([], null),
		);
		const strave = createStraveClient({ apiKey: "strave_sk_1", fetch });
		const result = await strave.playdays.activate("event/1", "playday_1", { revision: 7 });
		expect(result).toMatchObject({
			data: { revision: 8 },
			replayed: true,
			rateLimit: { remaining: 9988, limit: null },
		});
		expect(sent[0]?.url.pathname).toBe("/api/v2/events/event%2F1/playdays/playday_1/activate");
		expect(sent[0]?.headers.get("authorization")).toBe("Bearer strave_sk_1");
		expect(sent[0]?.headers.get("if-match")).toBe('"7"');
		expect(sent[0]?.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
		expect(sent[0]?.body).toBe("{}");

		await strave.events.listMatches("event_1", {
			status: "completed",
			limit: 5,
			installationId: "inst_1",
		});
		expect(sent[1]?.url.search).toBe("?status=completed&limit=5");
		expect(sent[1]?.headers.get("strave-installation-id")).toBe("inst_1");
	});

	it("reads every page", async () => {
		const { fetch } = fakeApi(page(["a", "b"], "next"), page(["c"], null));
		const strave = createStraveClient({ sandbox: true, fetch });
		const ids = await Array.fromAsync(
			paginate((cursor) => strave.events.listMatches("event_1", { ...(cursor && { cursor }) })),
			({ id }) => id,
		);
		expect(ids).toEqual(["a", "b", "c"]);
	});

	it("keeps the API error code", async () => {
		const { fetch } = fakeApi(failure(412, "revision_mismatch"));
		const strave = createStraveClient({ sandbox: true, fetch });
		await expect(strave.events.publish("event_1", { revision: 1 })).rejects.toMatchObject({
			status: 412,
			code: "revision_mismatch",
			requestId: "req_1",
		});
	});
});

describe("Sandbox", () => {
	it("never sends a real credential to the Sandbox", async () => {
		vi.stubEnv("STRAVE_SANDBOX", "true");
		vi.stubEnv("STRAVE_API_KEY", "strave_sk_live");
		const { sent, fetch } = fakeApi(ok({}), ok({}));
		const strave = createStraveClient({ accessToken: "live", fetch });
		expect(strave.isSandbox).toBe(true);
		await strave.events.get("event_1");
		await strave.sandbox.sampleWebhook({});
		expect(sent.map(({ url }) => url.pathname)).toEqual([
			"/api/v2/sandbox/events/event_1",
			"/api/v2/sandbox/webhooks/sample",
		]);
		expect(sent[0]?.headers.get("authorization")).toBe("Bearer strave_sandbox");
	});

	it("lets the option win over the environment", () => {
		vi.stubEnv("STRAVE_SANDBOX", "true");
		expect(createStraveClient({ sandbox: false }).baseUrl).toBe("https://strave.gg/api/v2");
	});
});

describe("retries", () => {
	it("waits as the API asks and repeats the command with the same key", async () => {
		const { sent, fetch } = fakeApi(
			failure(429, "rate_limited", { "retry-after": "2" }),
			new TypeError("network"),
			ok({}),
		);
		const strave = createStraveClient({ sandbox: true, fetch });
		const result = strave.events.publish("event_1", { revision: 1 });
		await vi.advanceTimersByTimeAsync(1999);
		expect(sent).toHaveLength(1);
		await vi.runAllTimersAsync();
		await result;
		expect(sent).toHaveLength(3);
		expect(new Set(sent.map(({ headers }) => headers.get("idempotency-key"))).size).toBe(1);
	});

	it("does not retry an empty quota, or a write that can have succeeded", async () => {
		const quota = fakeApi(failure(429, "quota_exceeded"));
		await expect(
			createStraveClient({ sandbox: true, fetch: quota.fetch }).events.get("event_1"),
		).rejects.toMatchObject({ code: "quota_exceeded" });
		const network = fakeApi(new TypeError("network"));
		await expect(
			createStraveClient({ sandbox: true, fetch: network.fetch }).matches.setBestOf(
				"event_1",
				"match_1",
				{ bestOf: 3 },
				{ revision: 1 },
			),
		).rejects.toThrow("network");
		expect(network.sent).toHaveLength(1);
	});
});

describe("access tokens", () => {
	it("shares one exchange and renews the token before it expires", async () => {
		const token = (access_token: string) => Response.json({ access_token, expires_in: 900 });
		const { sent, fetch } = fakeApi(token("first"), ok({}), ok({}), token("second"), ok({}));
		const strave = createStraveClient({
			oidcWorkload: { clientId: "app_1", getAssertion: () => "jwt", scopes: ["event:read"] },
			fetch,
		});
		await Promise.all([strave.events.get("a"), strave.events.get("b")]);
		vi.advanceTimersByTime(880_000);
		await strave.events.get("c");
		expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
			null,
			"Bearer first",
			"Bearer first",
			null,
			"Bearer second",
		]);
		expect(Object.fromEntries(new URLSearchParams(sent[0]?.body))).toMatchObject({
			grant_type: "client_credentials",
			client_id: "app_1",
			client_assertion: "jwt",
			scope: "event:read",
		});
	});
});

describe("live stream", () => {
	const frame = (id: string, type: string) =>
		`id: ${id}\r\nevent: ${type}\r\ndata: ${JSON.stringify({ id, type })}\r\n\r\n`;
	/** Splits the text into single bytes, so that each boundary is tested. */
	const stream = (text: string) =>
		new Response(
			new ReadableStream({
				start(controller) {
					for (const byte of new TextEncoder().encode(text))
						controller.enqueue(Uint8Array.of(byte));
					controller.close();
				},
			}),
		);

	it("continues from the last event after a reconnect", async () => {
		const { sent, fetch } = fakeApi(
			stream(`retry: 3000\n\n: heartbeat\n\n${frame("1", "snapshot")}${frame("2", "reconnect")}`),
			stream(frame("3", "match.updated")),
		);
		const strave = createStraveClient({ sandbox: true, fetch });
		const events = Array.fromAsync(strave.events.stream("event_1"), ({ id }) => id);
		await vi.runAllTimersAsync();
		expect(await events).toEqual(["1", "3"]);
		expect(sent.map(({ headers }) => headers.get("last-event-id"))).toEqual([null, "2"]);
	});
});
