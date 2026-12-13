import { describe, expect, it } from "vitest";
import { createWebhookHandler, signWebhook, verifyWebhook } from "../src/webhooks.ts";
import vector from "../../fixtures/webhook.json" with { type: "json" };

const { secret, id, timestamp, rawBody, signature } = vector;
const headers = {
	"Webhook-Id": id,
	"Webhook-Timestamp": String(timestamp),
	"Webhook-Signature": signature,
};

describe("webhooks", () => {
	it("matches the signature that all SDKs share", async () => {
		expect(await signWebhook(vector)).toBe(signature);
		const delivery = await verifyWebhook({ secret, headers, rawBody, now: timestamp + 300 });
		expect(delivery).toMatchObject({
			deliveryId: "whdel_1",
			event: { type: "match.result_accepted" },
		});
	});

	it("accepts either signature during a secret rotation", async () => {
		const rotated = {
			...headers,
			"Webhook-Signature": `v1,${"A".repeat(43)}= ${signature}`,
		};
		await expect(
			verifyWebhook({ secret, headers: rotated, rawBody, now: timestamp }),
		).resolves.toBeDefined();
	});

	it.each([
		["a changed body", { rawBody: `${rawBody} ` }, "invalid_signature"],
		["another secret", { secret: "whsec_b3RoZXI=" }, "invalid_signature"],
		["a secret that is not Base64", { secret: "whsec_not base64" }, "invalid_secret"],
		[
			"another delivery ID",
			{ headers: { ...headers, "Webhook-Id": "whdel_2" } },
			"invalid_signature",
		],
		["an old delivery", { now: timestamp + 301 }, "timestamp_expired"],
		[
			"a timestamp that is not a number",
			{ headers: { ...headers, "Webhook-Timestamp": "soon" } },
			"timestamp_expired",
		],
		["missing headers", { headers: {} }, "missing_headers"],
	])("refuses %s", async (_, change, code) => {
		await expect(
			verifyWebhook({ secret, headers, rawBody, now: timestamp, ...change }),
		).rejects.toMatchObject({ code });
	});

	it("answers requests without reading a large body", async () => {
		const received: string[] = [];
		const handler = createWebhookHandler({
			secret,
			toleranceSeconds: 0,
			maxBodyBytes: new TextEncoder().encode(rawBody).length,
			onEvent: ({ deliveryId }) => void received.push(deliveryId),
		});
		const request = (body: string, extra = headers) =>
			new Request("https://example.com", { method: "POST", headers: extra, body });
		expect((await handler(request(rawBody))).status).toBe(200);
		expect((await handler(request(`${rawBody} `))).status).toBe(413);
		expect(
			(await handler(new Request("https://example.com", { method: "POST", body: rawBody }))).status,
		).toBe(401);
		expect(received).toEqual(["whdel_1"]);
	});
});
