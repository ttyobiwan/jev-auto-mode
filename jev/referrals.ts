import { BoundedMap } from "../bounded-map.js";
import { CRITERION_IDS, type CriterionId } from "./rubric.js";
import type { Referrals } from "./task-context.js";

/** Tool calls retained; each entry holds two IDs and at most four criterion names, so the log stays under about 100 KB. */
export const REFERRAL_LIMIT = 500;

/** The tool calls the plugin left to the human, in memory only; a restart loses them. */
export interface ReferralLog {
	record(sessionID: string, toolCallId: string, criteria: readonly CriterionId[]): void;
	forSession(sessionID: string): Referrals;
}

export function createReferralLog(limit = REFERRAL_LIMIT): ReferralLog {
	const referrals = new BoundedMap<string, { sessionID: string; criteria: readonly CriterionId[] }>(limit);
	return {
		/** A call with several asks left to the human keeps the criteria of all of them; its outcome covers every ask. */
		record(sessionID, toolCallId, criteria) {
			const earlier = referrals.get(toolCallId)?.criteria ?? [];
			referrals.set(toolCallId, { sessionID, criteria: CRITERION_IDS.filter((id) => earlier.includes(id) || criteria.includes(id)) });
		},
		forSession(sessionID) {
			const session = new Map<string, readonly CriterionId[]>();
			for (const [toolCallId, referral] of referrals.entries()) {
				if (referral.sessionID === sessionID) session.set(toolCallId, referral.criteria);
			}
			return session;
		},
	};
}
