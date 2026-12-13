import { describe, expect, it } from "vitest";
import { createStraveClient } from "../src/index.ts";
import { verifyWebhook } from "../src/webhooks.ts";

/** Runs against the real Sandbox: `STRAVE_LIVE_TESTS=1 bun run test`. */
describe.runIf(process.env.STRAVE_LIVE_TESTS)("real Sandbox", () => {
	const strave = createStraveClient({ sandbox: true });

	it("reads, writes, streams, and signs", async () => {
		const { data: overview } = await strave.sandbox.overview();
		const { eventId, matchId, playdayId } = overview.ids;
		expect((await strave.events.get(eventId)).data.id).toBe(eventId);
		expect((await strave.events.getMatch(eventId, matchId)).data.id).toBe(matchId);

		const { data: playday } = await strave.playdays.get(eventId, playdayId);
		const { data: write } = await strave.playdays.updateOverlayScore(
			eventId,
			playdayId,
			{ scoreA: 1, scoreB: 0 },
			{ revision: playday.revision },
		);
		expect(write.updated).toBe(true);

		for await (const event of strave.events.stream(eventId)) {
			expect(event.type).toBe("snapshot");
			break;
		}

		const { data: sample } = await strave.sandbox.sampleWebhook({ secret: "whsec_c2FtcGxl" });
		const delivery = await verifyWebhook({
			secret: "whsec_c2FtcGxl",
			headers: sample.headers,
			rawBody: sample.rawBody,
			toleranceSeconds: 0,
		});
		expect(delivery.event.id).toBe(sample.payload.id);
	});
});
