import type { WebhookEvent } from "./types.ts";

export type { WebhookEvent, WebhookEventType } from "./types.ts";

export class StraveWebhookError extends Error {
	override readonly name = "StraveWebhookError";
	readonly code:
		| "missing_headers"
		| "timestamp_expired"
		| "invalid_signature"
		| "invalid_secret"
		| "payload_too_large";

	constructor(code: StraveWebhookError["code"], message: string) {
		super(message);
		this.code = code;
	}
}

type HeaderSource = Headers | Record<string, string | string[] | undefined>;

export type WebhookDelivery = {
	/** Stays the same when Strave sends the delivery again. Use it to ignore repeats. */
	deliveryId: string;
	event: WebhookEvent;
};

function readHeader(headers: HeaderSource, name: string): string | undefined {
	if (headers instanceof Headers) return headers.get(name) ?? undefined;
	const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
	return Array.isArray(value) ? value[0] : value;
}

const bytes = (text: string) => new TextEncoder().encode(text);

function fromBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
	try {
		return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
	} catch {
		return undefined;
	}
}

async function importKey(secret: string): Promise<CryptoKey> {
	const key = fromBase64(secret.replace(/^whsec_/, ""));
	if (!key?.length)
		throw new StraveWebhookError("invalid_secret", "The secret is not whsec_ and Base64.");
	return crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
		"verify",
	]);
}

/** Signs a body as Strave does (Standard Webhooks, `v1,<base64>`). Use it in tests. */
export async function signWebhook(input: {
	secret: string;
	id: string;
	timestamp: number;
	rawBody: string;
}): Promise<string> {
	const signature = await crypto.subtle.sign(
		"HMAC",
		await importKey(input.secret),
		bytes(`${input.id}.${input.timestamp}.${input.rawBody}`),
	);
	return `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
}

/** Checks the signature and the age of a delivery, then returns its event. */
export async function verifyWebhook(input: {
	secret: string;
	headers: HeaderSource;
	/** The body exactly as it arrived. Parsed and printed JSON fails the check. */
	rawBody: string;
	/** Largest accepted age in seconds. Default: 300. `0` accepts every age. */
	toleranceSeconds?: number;
	/** Unix time in seconds. Default: the current time. */
	now?: number;
}): Promise<WebhookDelivery> {
	const {
		secret,
		headers,
		rawBody,
		toleranceSeconds = 300,
		now = Math.floor(Date.now() / 1000),
	} = input;
	const deliveryId = readHeader(headers, "webhook-id");
	const timestamp = readHeader(headers, "webhook-timestamp");
	const signatures = readHeader(headers, "webhook-signature");
	if (!deliveryId || !timestamp || !signatures)
		throw new StraveWebhookError("missing_headers", "The request has no webhook headers.");
	// `!(x <= y)` also refuses a timestamp that is not a number.
	if (toleranceSeconds > 0 && !(Math.abs(now - Number(timestamp)) <= toleranceSeconds))
		throw new StraveWebhookError("timestamp_expired", "The delivery is too old.");
	const key = await importKey(secret);
	const signed = bytes(`${deliveryId}.${timestamp}.${rawBody}`);
	// During a secret rotation, the header has one signature for each secret.
	const checks = signatures.split(" ").map((signature) => {
		const value = signature.startsWith("v1,") && fromBase64(signature.slice(3));
		return value ? crypto.subtle.verify("HMAC", key, value, signed) : false;
	});
	if (!(await Promise.all(checks)).includes(true))
		throw new StraveWebhookError("invalid_signature", "The signature does not match the secret.");
	return { deliveryId, event: JSON.parse(rawBody) };
}

/** Reads a body as text, but stops at `limit`, because the sender is not yet verified. */
async function readText(request: Request, limit: number): Promise<string> {
	const decoder = new TextDecoder();
	const reader = request.body?.getReader();
	let text = "";
	let size = 0;
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel();
			throw new StraveWebhookError("payload_too_large", "The body is too large.");
		}
		text += decoder.decode(value, { stream: true });
	}
	return text + decoder.decode();
}

/**
 * Makes a `Request` to `Response` handler for Next.js, Hono, Bun, Cloudflare
 * Workers, and others. Strave sends a delivery again when `onEvent` throws.
 */
export function createWebhookHandler(options: {
	secret: string;
	toleranceSeconds?: number;
	/** Largest accepted body. Default: 1 MiB. */
	maxBodyBytes?: number;
	onEvent: (delivery: WebhookDelivery) => Promise<void> | void;
}): (request: Request) => Promise<Response> {
	return async (request) => {
		let delivery: WebhookDelivery;
		try {
			const unsigned = !request.headers.has("webhook-signature");
			delivery = await verifyWebhook({
				...options,
				headers: request.headers,
				rawBody: unsigned ? "" : await readText(request, options.maxBodyBytes ?? 1024 * 1024),
			});
		} catch (error) {
			// A wrong secret is a mistake in your settings, not in the request.
			if (!(error instanceof StraveWebhookError) || error.code === "invalid_secret") throw error;
			const { code, message } = error;
			return Response.json(
				{ error: { code, message } },
				{ status: code === "payload_too_large" ? 413 : 401 },
			);
		}
		await options.onEvent(delivery);
		return Response.json({ received: true });
	};
}
