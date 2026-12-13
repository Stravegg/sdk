import { createOperations } from "./operations.ts";
import { streamEvent, type StreamOptions } from "./stream.ts";
import { createTransport, type Page, type StraveConfig } from "./transport.ts";

export type * from "./types.ts";
export type { StreamEvent, StreamOptions } from "./stream.ts";
export {
	apiBaseUrl,
	sandboxBaseUrl,
	sandboxToken,
	StraveApiError,
	type CommandOptions,
	type Item,
	type ListOptions,
	type Page,
	type RateLimit,
	type RequestOptions,
	type RevisionOptions,
	type StraveConfig,
} from "./transport.ts";

/**
 * Creates a client for Strave API v2.
 *
 * Without options, it reads `STRAVE_API_KEY`, `STRAVE_SANDBOX`,
 * `STRAVE_INSTALLATION_ID`, and `STRAVE_BASE_URL` from the environment.
 */
export function createStraveClient(config: StraveConfig = {}) {
	const { baseUrl, sandbox, send, call } = createTransport(config);
	const operations = createOperations(call);
	return {
		...operations,
		events: {
			...operations.events,
			/** Streams live changes of an event and reconnects by itself. Works in Sandbox. */
			stream: (eventId: string, options?: StreamOptions) => streamEvent(send, eventId, options),
		},
		baseUrl,
		/** Whether this client uses the Sandbox. */
		isSandbox: sandbox,
	};
}

export type StraveClient = ReturnType<typeof createStraveClient>;

/**
 * Reads every page of a list:
 * `for await (const match of paginate((cursor) => strave.events.listMatches(id, { cursor })))`.
 */
export async function* paginate<T>(list: (cursor?: string) => Promise<Page<T>>): AsyncGenerator<T> {
	let cursor: string | undefined;
	do {
		const page = await list(cursor);
		yield* page.data;
		cursor = (page.meta.hasMore && page.meta.nextCursor) || undefined;
	} while (cursor);
}
