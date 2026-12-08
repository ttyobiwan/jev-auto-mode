import type { Judge } from "./judge.js";

/** Consecutive failures that open a breaker. */
export const FAILURE_LIMIT = 3;
/** How long an open JEV breaker abstains without asking JEV. */
export const COOLDOWN_MS = 60_000;

export interface CircuitBreakerDeps {
	log(message: string): void;
	/** Clock; defaults to Date.now. */
	now?(): number;
}

export interface CircuitBreakerOptions {
	/** The service name in log lines. */
	service: string;
	/** What happens to requests while the breaker is open, for the log line. */
	whileOpen: string;
	cooldownMs: number;
}

/** Failure accounting for one remote service; the caller decides what counts as a failure. */
export interface CircuitBreaker {
	/** Epoch milliseconds until which requests are skipped; undefined when the breaker admits requests. */
	openUntil(): number | undefined;
	succeeded(): void;
	failed(): void;
}

export function createCircuitBreaker(options: CircuitBreakerOptions, deps: CircuitBreakerDeps): CircuitBreaker {
	const now = deps.now ?? Date.now;
	let failures = 0;
	let openUntil = 0;
	return {
		openUntil: () => (now() < openUntil ? openUntil : undefined),
		succeeded() {
			if (failures >= FAILURE_LIMIT) deps.log(`jev-auto-mode: ${options.service} answered; circuit closed`);
			failures = 0;
		},
		failed() {
			failures++;
			if (failures < FAILURE_LIMIT) return;
			openUntil = now() + options.cooldownMs;
			deps.log(`jev-auto-mode: ${failures} consecutive ${options.service} failures; circuit open for ${options.cooldownMs / 1000} s, ${options.whileOpen}`);
		},
	};
}

export function withCircuitBreaker(judge: Judge, deps: CircuitBreakerDeps): Judge {
	const breaker = createCircuitBreaker({ service: "JEV", whileOpen: "asks are left to the human", cooldownMs: COOLDOWN_MS }, deps);
	return {
		async judge(call, context, environment) {
			const openUntil = breaker.openUntil();
			if (openUntil !== undefined) {
				return { verdict: "abstain", reason: `JEV unavailable (circuit open until ${new Date(openUntil).toISOString()})` };
			}
			const judgment = await judge.judge(call, context, environment);
			if (judgment.verdict === "abstain") breaker.failed();
			else breaker.succeeded();
			return judgment;
		},
	};
}
