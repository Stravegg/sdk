import { Config, Context, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import { createOperations, type Operations } from "./operations.ts";
import { streamEvent, type StreamEvent, type StreamOptions } from "./stream.ts";
import {
	createTransport,
	StraveApiError as ApiFailure,
	type Call,
	type Page,
	type RequestOptions,
	type StraveConfig,
} from "./transport.ts";
import {
	StraveWebhookError as WebhookFailure,
	verifyWebhook as verify,
	type WebhookDelivery,
} from "./webhooks.ts";

const fields = {
	status: Schema.Number,
	code: Schema.String,
	message: Schema.String,
	requestId: Schema.NullOr(Schema.String),
};

export class StraveApiError extends Schema.TaggedError<StraveApiError>()(
	"StraveApiError",
	fields,
) {}
/** The credential is missing, invalid, or has no permission (`401`, `403`). */
export class StraveAuthError extends Schema.TaggedError<StraveAuthError>()(
	"StraveAuthError",
	fields,
) {}
/** The resource changed after you read it. Read it again, then retry (`412`, `428`). */
export class StraveRevisionMismatchError extends Schema.TaggedError<StraveRevisionMismatchError>()(
	"StraveRevisionMismatchError",
	fields,
) {}
/** A short burst limit or the monthly quota (`429`). `code` tells which one. */
export class StraveRateLimitError extends Schema.TaggedError<StraveRateLimitError>()(
	"StraveRateLimitError",
	{
		...fields,
		reset: Schema.NullOr(Schema.Number),
	},
) {}
export class StraveNetworkError extends Schema.TaggedError<StraveNetworkError>()(
	"StraveNetworkError",
	{
		message: Schema.String,
	},
) {}
export class StraveWebhookError extends Schema.TaggedError<StraveWebhookError>()(
	"StraveWebhookError",
	{
		code: Schema.String,
		message: Schema.String,
	},
) {}

export type StraveError =
	| StraveApiError
	| StraveAuthError
	| StraveRevisionMismatchError
	| StraveRateLimitError
	| StraveNetworkError;

function toStraveError(cause: unknown): StraveError {
	if (!(cause instanceof ApiFailure))
		return new StraveNetworkError({
			message: cause instanceof Error ? cause.message : "The request to Strave failed.",
		});
	const { status, code, message, requestId, rateLimit } = cause;
	const failure = { status, code, message, requestId };
	if (status === 401 || status === 403) return new StraveAuthError(failure);
	if (status === 412 || status === 428) return new StraveRevisionMismatchError(failure);
	if (status === 429) return new StraveRateLimitError({ ...failure, reset: rateLimit.reset });
	return new StraveApiError(failure);
}

/** The Promise operations with each `Promise` as an `Effect`. */
type Effectful<T> = {
	[Key in keyof T]: T[Key] extends (...args: infer Args) => Promise<infer Success>
		? (...args: Args) => Effect.Effect<Success, StraveError>
		: Effectful<T[Key]>;
};

type Service = Omit<Effectful<Operations>, "events"> & {
	readonly events: Effectful<Operations["events"]> & {
		/** Streams live changes of an event and reconnects by itself. Works in Sandbox. */
		readonly stream: (
			eventId: string,
			options?: StreamOptions,
		) => Stream.Stream<StreamEvent, StraveError>;
	};
	readonly baseUrl: string;
	readonly isSandbox: boolean;
};

const anySignal = (signal: AbortSignal, other: AbortSignal | undefined) =>
	other ? AbortSignal.any([signal, other]) : signal;

function makeService(config: StraveConfig): Service {
	const { baseUrl, sandbox, send, call } = createTransport(config);
	const lift =
		(kind: keyof Call) => (http: string, path: string, options?: RequestOptions, body?: unknown) =>
			Effect.tryPromise({
				try: (signal) =>
					call[kind](http, path, { ...options, signal: anySignal(signal, options?.signal) }, body),
				catch: toStraveError,
			});
	// The operations only pass on what the transport returns, so an Effect goes through as it is.
	const effects = {
		item: lift("item"),
		page: lift("page"),
		plain: lift("plain"),
	} as unknown as Call;
	const operations = createOperations(effects) as unknown as Effectful<Operations>;
	const stream: Service["events"]["stream"] = (eventId, options) =>
		Stream.suspend(() => {
			const controller = new AbortController();
			const events = streamEvent(send, eventId, {
				...options,
				signal: anySignal(controller.signal, options?.signal),
			});
			return Stream.fromAsyncIterable<StreamEvent, StraveError>(
				{
					[Symbol.asyncIterator]: () => ({
						next: () => events.next(),
						// Without the abort, an interrupted stream waits for the next heartbeat.
						return: () => {
							controller.abort();
							return events.return(undefined);
						},
					}),
				},
				toStraveError,
			);
		});
	return { ...operations, events: { ...operations.events, stream }, baseUrl, isSandbox: sandbox };
}

export class StraveClient extends Context.Service<StraveClient, Service>()(
	"@strave/sdk/StraveClient",
) {
	/** Without options, it reads the same environment variables as `createStraveClient`. */
	static layer(config: StraveConfig = {}): Layer.Layer<StraveClient> {
		return Layer.sync(StraveClient, () => StraveClient.of(makeService(config)));
	}

	/** The Sandbox: free, fixed test data, and no account. */
	static readonly sandboxLayer: Layer.Layer<StraveClient> = StraveClient.layer({ sandbox: true });

	/**
	 * Reads `STRAVE_API_KEY`, `STRAVE_SANDBOX`, `STRAVE_INSTALLATION_ID`, and
	 * `STRAVE_BASE_URL` through the Effect `ConfigProvider`.
	 */
	static layerConfig(overrides: StraveConfig = {}) {
		const text = (name: string) =>
			Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined));
		return Layer.effect(
			StraveClient,
			Effect.gen(function* () {
				const apiKey = yield* Config.option(Config.Redacted("STRAVE_API_KEY"));
				const sandbox = yield* Config.Boolean("STRAVE_SANDBOX").pipe(Config.withDefault(false));
				const installationId = yield* text("STRAVE_INSTALLATION_ID");
				const baseUrl = yield* text("STRAVE_BASE_URL");
				return StraveClient.of(
					makeService({
						sandbox,
						...(Option.isSome(apiKey) && { apiKey: Redacted.value(apiKey.value) }),
						...(installationId && { installationId }),
						...(baseUrl && { baseUrl }),
						...overrides,
					}),
				);
			}),
		);
	}
}

/** Reads every page of a list as a `Stream`. */
export const paginate = <T, E, R>(
	list: (cursor?: string) => Effect.Effect<Page<T>, E, R>,
): Stream.Stream<T, E, R> =>
	Stream.paginate(Option.none<string>(), (cursor) =>
		Effect.map(list(Option.getOrUndefined(cursor)), (page) => [
			page.data,
			page.meta.hasMore && page.meta.nextCursor
				? Option.some(Option.some(page.meta.nextCursor))
				: Option.none(),
		]),
	);

/** Checks the signature and the age of a webhook delivery. */
export const verifyWebhook = (
	input: Parameters<typeof verify>[0],
): Effect.Effect<WebhookDelivery, StraveWebhookError> =>
	Effect.tryPromise({
		try: () => verify(input),
		catch: (cause) =>
			cause instanceof WebhookFailure
				? new StraveWebhookError({ code: cause.code, message: cause.message })
				: new StraveWebhookError({
						code: "invalid_payload",
						message: "The body is not valid JSON.",
					}),
	});
