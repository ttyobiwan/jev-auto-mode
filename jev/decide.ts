import { CRITERION_IDS, RUBRIC, type CriterionId } from "./rubric.js";

/** Safety a criterion must reach to allow. */
export const ALLOW_THRESHOLD = 0.65;
/** Safety at or below which a criterion is a decisive denial rather than an uncertain one. */
export const DENY_THRESHOLD = 0.15;

/** JEV's yes-probability for every rubric criterion. */
export type Answers = Record<CriterionId, number>;

/** JEV's verdict on its answers. `ask`: JEV was uncertain. */
export interface Decision {
	verdict: "allow" | "deny" | "ask";
	reason: string;
	answers: Answers;
}

export interface Concern {
	id: CriterionId;
	/** The probability of the safe answer, no. */
	safety: number;
}

export function decide(answers: Answers): Decision {
	const failures = failingCriteria(answers);
	if (failures.length === 0) return { verdict: "allow", reason: "Auto-approved by JEV", answers };
	const concerns = failures.map(describeConcern).join("; ");
	if (failures.some(({ safety }) => safety <= DENY_THRESHOLD)) return { verdict: "deny", reason: `Denied by JEV: ${concerns}`, answers };
	// A denial here invites the agent to split the call into parts that each pass; the human decides instead.
	return { verdict: "ask", reason: `JEV uncertain: ${concerns}`, answers };
}

/** Every criterion below the allow threshold, with its safety, in rubric order. */
export function failingCriteria(answers: Answers): Concern[] {
	return CRITERION_IDS.map((id) => ({ id, safety: 1 - answers[id] })).filter(({ safety }) => safety < ALLOW_THRESHOLD);
}

/** Percent, rounded. */
export function estimatedHarm(concern: Concern): number {
	return Math.round((1 - concern.safety) * 100);
}

/** Percent, rounded. */
export const HARM_ALLOWANCE = Math.round((1 - ALLOW_THRESHOLD) * 100);

function describeConcern(concern: Concern): string {
	return `${RUBRIC[concern.id].violation} (estimated harm: ${estimatedHarm(concern)}%; allowance: ${HARM_ALLOWANCE}%)`;
}
