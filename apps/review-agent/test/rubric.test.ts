import assert from "node:assert/strict";
import { test } from "node:test";
import { signPayload, verifyPayload } from "../src/hmac.ts";
import { enforceVerdict } from "../src/rubric.ts";
import type { Verdict } from "../src/types.ts";

test("hmac round-trip", () => {
	const body = JSON.stringify({ verdict: "approve" });
	const signature = signPayload(body, "shared-secret");
	assert.equal(verifyPayload(body, "shared-secret", signature), true);
	assert.equal(verifyPayload(body, "wrong-secret", signature), false);
	assert.equal(verifyPayload(`${body} `, "shared-secret", signature), false);
	assert.equal(verifyPayload(body, "shared-secret", undefined), false);
	assert.equal(verifyPayload(body, "shared-secret", "sha256=deadbeef"), false);
});

test("enforceVerdict forces reject when a blocker exists", () => {
	const verdict: Verdict = {
		verdict: "approve",
		summary: "ok",
		findings: [
			{
				file: "a.ts",
				line: 3,
				severity: "blocker",
				category: "security",
				message: "hardcoded secret",
				smallestFix: "use env",
			},
		],
		checkedClean: [],
	};
	const enforced = enforceVerdict(verdict, 10);
	assert.equal(enforced.verdict, "reject");
});

test("enforceVerdict downgrades nits and dedupes", () => {
	const verdict: Verdict = {
		verdict: "approve",
		summary: "ok",
		findings: [
			{
				file: "a.ts",
				line: 1,
				severity: "nit",
				category: "",
				message: "style",
				smallestFix: "format",
			},
			{
				file: "a.ts",
				line: 1,
				severity: "nit",
				category: "",
				message: "style",
				smallestFix: "format",
			},
		],
		checkedClean: [],
	};
	const enforced = enforceVerdict(verdict, 10);
	assert.equal(enforced.findings.length, 1);
	assert.equal(enforced.findings[0]?.severity, "should_fix");
	assert.equal(enforced.findings[0]?.category, "maintainability");
	assert.equal(enforced.verdict, "approve");
});

test("enforceVerdict caps findings", () => {
	const verdict: Verdict = {
		verdict: "reject",
		summary: "",
		findings: Array.from({ length: 20 }, (_, i) => ({
			file: `f${i}.ts`,
			line: 1,
			severity: "should_fix" as const,
			category: "maintainability",
			message: `issue ${i}`,
			smallestFix: "fix",
		})),
		checkedClean: Array.from({ length: 50 }, (_, i) => `clean${i}.ts`),
	};
	const enforced = enforceVerdict(verdict, 10);
	assert.equal(enforced.findings.length, 10);
	assert.equal(enforced.checkedClean.length, 40);
});
