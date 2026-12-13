import type { ApiError } from "./types.ts";

/** Production base URL of Strave API v2. */
export const apiBaseUrl = "https://strave.gg/api/v2";
/** Sandbox base URL: free, fixed test data, and no account. */
export const sandboxBaseUrl = `${apiBaseUrl}/sandbox`;
/** Public token that the Sandbox accepts. It is not a secret. */
export const sandboxToken = "strave_sandbox";
/** OAuth token endpoint for client credentials and trusted workloads. */
export const tokenUrl = "https://strave.gg/api/auth/oauth2/token";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export type StraveConfig = {
	/**
	 * Use the Sandbox. The client then sends only the public Sandbox token, never
	 * your credentials. Default: the `STRAVE_SANDBOX` environment variable.
	 */
	sandbox?: boolean | undefined;
	/** API key (`strave_sk_...`). Default: `STRAVE_API_KEY`. */
	apiKey?: string | undefined;
	/** Access token, or a function that returns a current one. */
	accessToken?: string | (() => Promise<string> | string) | undefined;
	/** Application ID and secret. The client gets and renews access tokens. */
	clientCredentials?:
		| { clientId: string; clientSecret: string; scopes?: readonly string[] }
		| undefined;
	/** Trusted workload: exchanges the OIDC token of your platform, so you store no secret. */
	oidcWorkload?: {
		clientId: string;
		getAssertion: () => Promise<string> | string;
		scopes?: readonly string[];
	};
	/** Installation for esports and chat routes. Default: `STRAVE_INSTALLATION_ID`. */
	installationId?: string | undefined;
	/** Default: `STRAVE_BASE_URL`, then the production or Sandbox URL. */
	baseUrl?: string | undefined;
	/** Retries after `rate_limited`, `503`, and network errors. Default: 2. */
	maxRetries?: number | undefined;
	fetch?: Fetch | undefined;
};

export type RequestOptions = {
	signal?: AbortSignal | undefined;
	installationId?: string | undefined;
};
export type ListOptions = RequestOptions & {
	cursor?: string | undefined;
	limit?: number | undefined;
};
/** `revision` comes from the resource that you read. A stale one fails with `revision_mismatch`. */
export type RevisionOptions = RequestOptions & { revision: number };
/** The client makes a key for each call. Set one to repeat a command safely after a restart. */
export type CommandOptions = RequestOptions & { idempotencyKey?: string | undefined };

/** Monthly budget of the meter that the request used. `null` when the API sent no value. */
export type RateLimit = {
	resource: string | null;
	limit: number | null;
	remaining: number | null;
	used: number | null;
	/** Unix time in seconds when the month restarts. */
	reset: number | null;
};

type Meta = { requestId: string | null; rateLimit: RateLimit };
export type Item<T> = Meta & { data: T; replayed: boolean };
export type Page<T> = Meta & { data: T[]; meta: { nextCursor: string | null; hasMore: boolean } };

export type Call = {
	item: <T>(
		...request: [http: string, path: string, options?: RequestOptions, body?: unknown]
	) => Promise<Item<T>>;
	page: <T>(
		...request: [http: string, path: string, options?: RequestOptions, body?: unknown]
	) => Promise<Page<T>>;
	plain: <T>(
		...request: [http: string, path: string, options?: RequestOptions, body?: unknown]
	) => Promise<T>;
};

/** A request that the API refused. `code` is stable, so compare it and not `message`. */
export class StraveApiError extends Error {
	override readonly name = "StraveApiError";
	readonly status: number;
	readonly code: ApiError["error"]["code"] | (string & {});
	readonly requestId: string | null;
	readonly details: Record<string, unknown>;
	readonly rateLimit: RateLimit;

	constructor(response: Response, error: Partial<ApiError["error"]> = {}) {
		super(error.message ?? `Strave answered with status ${response.status}.`);
		this.status = response.status;
		this.code = error.code ?? "internal_error";
		this.requestId = error.requestId ?? response.headers.get("x-request-id");
		this.details = error.details ?? {};
		this.rateLimit = rateLimitOf(response.headers);
	}
}

function rateLimitOf(headers: Headers): RateLimit {
	const number = (name: string) => {
		const value = headers.get(`x-ratelimit-${name}`);
		return value === null ? null : Number(value);
	};
	return {
		resource: headers.get("x-ratelimit-resource"),
		limit: number("limit"),
		remaining: number("remaining"),
		used: number("used"),
		reset: number("reset"),
	};
}

async function errorOf(response: Response): Promise<StraveApiError> {
	const body: Partial<ApiError> | null = await response.json().catch(() => null);
	return new StraveApiError(response, body?.error);
}

function environment(name: string): string | undefined {
	// Browsers and some edge runtimes have no `process`.
	return (
		(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[
			name
		] || undefined
	);
}

export function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		const stop = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop);
			resolve();
		}, ms);
		if (signal?.aborted) stop();
		else signal?.addEventListener("abort", stop, { once: true });
	});
}

/** A longer wait than this belongs to the caller, not to a hidden retry. */
const longestRetryMs = 30_000;

function retryDelay(attempt: number, response?: Response): number {
	const seconds = Number(response?.headers.get("retry-after") ?? Number.NaN);
	return Number.isNaN(seconds) ? 500 * 2 ** attempt : seconds * 1000;
}

/** The authenticated connection that all operations share. */
export function createTransport(config: StraveConfig) {
	const doFetch: Fetch = config.fetch ?? ((input, init) => fetch(input, init));
	const sandbox =
		config.sandbox ?? ["1", "true"].includes(environment("STRAVE_SANDBOX")?.toLowerCase() ?? "");
	const baseUrl = (
		config.baseUrl ??
		environment("STRAVE_BASE_URL") ??
		(sandbox ? sandboxBaseUrl : apiBaseUrl)
	).replace(/\/$/, "");
	const defaultInstallation = config.installationId ?? environment("STRAVE_INSTALLATION_ID");
	const maxRetries = config.maxRetries ?? 2;
	let exchanged: { token: Promise<string>; expiresAt: number } | null = null;

	async function exchange(): Promise<string> {
		const { clientCredentials, oidcWorkload } = config;
		const form = new URLSearchParams({ grant_type: "client_credentials", resource: apiBaseUrl });
		const scopes = (oidcWorkload ?? clientCredentials)?.scopes;
		if (scopes?.length) form.set("scope", scopes.join(" "));
		if (oidcWorkload) {
			form.set("client_id", oidcWorkload.clientId);
			form.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
			form.set("client_assertion", await oidcWorkload.getAssertion());
		} else if (clientCredentials) {
			form.set("client_id", clientCredentials.clientId);
			form.set("client_secret", clientCredentials.clientSecret);
		}
		const response = await doFetch(tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: form.toString(),
		});
		if (!response.ok)
			throw new StraveApiError(response, {
				code: "invalid_token",
				message: `The token exchange failed with status ${response.status}.`,
			});
		const body: { access_token: string; expires_in?: number } = await response.json();
		// Renew early, so a token cannot expire while a request is on its way.
		exchanged = {
			token: Promise.resolve(body.access_token),
			expiresAt: Date.now() + ((body.expires_in ?? 900) - 30) * 1000,
		};
		return body.access_token;
	}

	async function token(): Promise<string | undefined> {
		if (sandbox) return sandboxToken;
		if (config.oidcWorkload || config.clientCredentials) {
			if (!exchanged || exchanged.expiresAt <= Date.now()) {
				// Calls that start together share one exchange.
				const pending = { token: exchange(), expiresAt: Number.POSITIVE_INFINITY };
				exchanged = pending;
				pending.token.catch(() => {
					if (exchanged === pending) exchanged = null;
				});
			}
			return exchanged.token;
		}
		if (config.accessToken)
			return typeof config.accessToken === "string" ? config.accessToken : config.accessToken();
		return config.apiKey ?? environment("STRAVE_API_KEY");
	}

	async function send(
		http: string,
		path: string,
		options: RequestOptions & Partial<RevisionOptions & CommandOptions> = {},
		body?: unknown,
		extraHeaders: Record<string, string> = {},
	): Promise<Response> {
		const {
			signal,
			installationId = defaultInstallation,
			revision,
			idempotencyKey,
			...query
		} = options;
		// The Sandbox helper routes are already below the Sandbox base URL.
		const url = new URL(baseUrl + (sandbox ? path.replace(/^\/sandbox/, "") : path));
		for (const [name, value] of Object.entries(query))
			if (value !== undefined) url.searchParams.set(name, String(value));

		const command = http === "POST" || http === "DELETE";
		const headers: Record<string, string> = { accept: "application/json", ...extraHeaders };
		if (installationId) headers["strave-installation-id"] = installationId;
		if (revision !== undefined) headers["if-match"] = `"${revision}"`;
		if (command) headers["idempotency-key"] = idempotencyKey ?? crypto.randomUUID();
		if (body !== undefined) headers["content-type"] = "application/json";

		for (let attempt = 0; ; attempt++) {
			const bearer = await token();
			if (bearer) headers.authorization = `Bearer ${bearer}`;
			const last = attempt >= maxRetries;
			// A repeated PUT, PATCH, or DELETE fails with `revision_mismatch` when the first one succeeded.
			const repeatable = http === "GET" || http === "POST";
			let response: Response;
			try {
				response = await doFetch(url.toString(), {
					method: http,
					headers,
					...(body !== undefined && { body: JSON.stringify(body) }),
					...(signal && { signal }),
				});
			} catch (cause) {
				if (last || !repeatable || signal?.aborted) throw cause;
				await wait(retryDelay(attempt), signal);
				continue;
			}
			if (response.ok) return response;
			const error = await errorOf(response);
			const delay = retryDelay(attempt, response);
			const transient = error.code === "rate_limited" || (response.status === 503 && repeatable);
			if (last || !transient || delay > longestRetryMs) throw error;
			await wait(delay, signal);
		}
	}

	const meta = (response: Response): Meta => ({
		requestId: response.headers.get("x-request-id"),
		rateLimit: rateLimitOf(response.headers),
	});

	const call: Call = {
		item: async (...request) => {
			const response = await send(...request);
			return {
				...(await response.json()),
				...meta(response),
				replayed: response.headers.get("idempotency-replayed") === "true",
			};
		},
		page: async (...request) => {
			const response = await send(...request);
			return { ...(await response.json()), ...meta(response) };
		},
		plain: async (...request) => (await send(...request)).json(),
	};
	return { baseUrl, sandbox, send, call };
}
