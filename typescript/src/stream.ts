import { StraveApiError, wait, type createTransport, type RequestOptions } from "./transport.ts";

/** One change of a live event. `snapshot` comes first and holds the full state. */
export type StreamEvent = {
	id: string;
	type:
		| "snapshot"
		| "event.updated"
		| "match.updated"
		| "broadcast.updated"
		| "playday.updated"
		| "reconnect";
	eventId: string;
	occurredAt: string;
	revision: number;
	data: unknown;
};

export type StreamOptions = RequestOptions & {
	/** Continue after this event ID. */
	lastEventId?: string;
	/** Reconnections before the stream ends. Default: no limit. */
	maxReconnects?: number;
};

type Frame = { id: string | undefined; retry: string | undefined; data: string };

/** Reads Server-Sent Events. Comments are heartbeats, so they give empty frames. */
async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<Frame> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			buffer += decoder.decode(value, { stream: !done });
			// Keep a trailing CR: its LF can be in the next chunk.
			const frames = buffer.replace(/\r\n/g, "\n").split("\n\n");
			buffer = done ? "" : (frames.pop() ?? "");
			for (const frame of frames) {
				const fields = (name: string) =>
					frame
						.split("\n")
						.flatMap((line) =>
							line.startsWith(`${name}:`) ? [line.slice(name.length + 1).replace(/^ /, "")] : [],
						);
				yield {
					id: fields("id").at(-1),
					retry: fields("retry").at(-1),
					data: fields("data").join("\n"),
				};
			}
			if (done) return;
		}
	} finally {
		await reader.cancel().catch(() => undefined);
	}
}

/**
 * Streams the changes of one event. The API closes each connection after about
 * 55 seconds, and the SDK then continues from the last event.
 */
export async function* streamEvent(
	send: ReturnType<typeof createTransport>["send"],
	eventId: string,
	{ lastEventId, maxReconnects = Number.POSITIVE_INFINITY, ...options }: StreamOptions = {},
): AsyncGenerator<StreamEvent> {
	let delay = 1000;
	for (let reconnects = 0; ; reconnects++) {
		let moved = false;
		try {
			const response = await send(
				"GET",
				`/events/${encodeURIComponent(eventId)}/stream`,
				options,
				undefined,
				{
					accept: "text/event-stream",
					...(lastEventId && { "last-event-id": lastEventId }),
				},
			);
			if (!response.body) return;
			for await (const frame of readFrames(response.body)) {
				if (frame.retry) delay = Number(frame.retry);
				if (!frame.data) continue;
				lastEventId = frame.id ?? lastEventId;
				const event: StreamEvent = JSON.parse(frame.data);
				moved = event.type === "reconnect";
				if (!moved) yield event;
			}
			// Only a `reconnect` event asks for a new connection. Any other end is final.
			if (!moved) return;
		} catch (error) {
			if (error instanceof StraveApiError || options.signal?.aborted || reconnects >= maxReconnects)
				throw error;
		}
		if (reconnects >= maxReconnects) return;
		await wait(delay, options.signal);
	}
}
