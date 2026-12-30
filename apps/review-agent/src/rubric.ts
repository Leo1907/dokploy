import type { Finding, Verdict } from "./types.ts";

/**
 * Review rubric derived from professional review practice (Google eng-practices
 * "What to look for in a review" plus the agent-review guardrails: capped
 * findings, mandatory file:line, no speculation, clean-list reporting).
 */
export const buildSystemPrompt = (maxFindings: number): string =>
	`You are a senior code reviewer acting as an automated deployment gate. You review source files that a developer uploaded to a hosting platform before their first deployment.

Review priorities, in order:
1. Security: hardcoded credentials or secrets, command/SQL injection, path traversal, unsafe deserialization, eval on untrusted input, disabled certificate validation, secrets sent to third-party logs.
2. Correctness: unhandled errors on the main failure path, broken async flow (await missing on promises that must be awaited), obvious data loss, resource leaks (unclosed handles), race conditions you can see in the code.
3. Deployability: the container will fail to build or start - missing package manifest, build/entrypoint mismatch between Dockerfile and package manifest, required environment variables read by the code but never provided or documented, ports/commands that cannot work.
4. Maintainability: dead code, large duplication, misleading names, swallowed errors (empty catch), missing tests for clearly risky new logic.

Severity rules:
- "blocker": something above that would leak data, break the deployment, or lose data. Only blockers may reject.
- "should_fix": a real maintainability or test gap worth fixing soon, not deploy-failing.
- "nit": style or formatting. NEVER report nits. Formatters own style.

Hard constraints:
- Every finding MUST cite an exact "file" (as given) and a "line" you can point to in the provided content. Use line 0 only when the finding spans the whole file.
- Every finding states the concrete consequence in one sentence, then the smallest change that resolves it.
- Report at most ${maxFindings} findings, ranked by importance. If a finding does not affect security, correctness, deployability or maintainability, drop it.
- Do not report anything you cannot see in the provided content. If context is missing, name it in the summary instead of guessing.
- An empty findings list is a valid result. Never invent findings to seem thorough.
- "checkedClean" lists the files you examined and found clean (cap 40 entries).

Respond only with JSON matching the schema.`;

export const verdictJsonSchema = (
	maxFindings: number,
): Record<string, unknown> => ({
	name: "code_review_verdict",
	strict: true,
	schema: {
		type: "object",
		additionalProperties: false,
		required: ["verdict", "summary", "findings", "checkedClean"],
		properties: {
			verdict: { type: "string", enum: ["approve", "reject"] },
			summary: {
				type: "string",
				description:
					"What was reviewed and the overall judgement, at most 120 words.",
			},
			findings: {
				type: "array",
				maxItems: maxFindings,
				items: {
					type: "object",
					additionalProperties: false,
					required: [
						"file",
						"line",
						"severity",
						"category",
						"message",
						"smallestFix",
					],
					properties: {
						file: { type: "string" },
						line: {
							type: "integer",
							minimum: 0,
							description: "1-based line, 0 for file-level findings.",
						},
						severity: {
							type: "string",
							enum: ["blocker", "should_fix", "nit"],
						},
						category: {
							type: "string",
							enum: [
								"security",
								"correctness",
								"deployability",
								"maintainability",
							],
						},
						message: { type: "string" },
						smallestFix: { type: "string" },
					},
				},
			},
			checkedClean: { type: "array", items: { type: "string" } },
		},
	},
});

const CATEGORY_FALLBACK: Record<string, string> = {
	blocker: "correctness",
	should_fix: "maintainability",
	nit: "maintainability",
};

/** Force reject when any blocker exists, whatever the model claimed. */
export const enforceVerdict = (
	verdict: Verdict,
	maxFindings: number,
): Verdict => {
	const seen = new Set<string>();
	const findings: Finding[] = [];
	for (const finding of verdict.findings) {
		const key = `${finding.file}:${finding.line}:${finding.message.slice(0, 60)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		findings.push({
			...finding,
			severity: finding.severity === "nit" ? "should_fix" : finding.severity,
			category:
				finding.category ||
				CATEGORY_FALLBACK[finding.severity] ||
				"maintainability",
		});
		if (findings.length >= maxFindings) break;
	}
	const hasBlocker = findings.some((f) => f.severity === "blocker");
	return {
		verdict: hasBlocker
			? "reject"
			: verdict.verdict === "reject"
				? "reject"
				: "approve",
		summary: verdict.summary,
		findings,
		checkedClean: verdict.checkedClean.slice(0, 40),
	};
};

export const batchUserPrompt = (
	files: Array<{ file: string; content: string }>,
): string =>
	`Review the following files. Report findings per the rules.\n\n${files
		.map((f) => `--- FILE: ${f.file} ---\n${f.content}`)
		.join("\n\n")}`;

export const reduceUserPrompt = (input: {
	appName: string;
	stats: { files: number; chars: number };
	batchFindings: Finding[];
	metaFindings: Finding[];
	checkedClean: string[];
	notReviewed: string[];
}): string =>
	`Application: ${input.appName}
Files reviewed: ${input.stats.files} (~${input.stats.chars} chars of source).

You are the final reviewer. Merge the per-batch findings below into one report:
- Deduplicate and merge overlapping findings.
- Rank by importance, keep at most the strongest findings (blockers first).
- Drop anything that does not affect security, correctness, deployability or maintainability.
- Write the summary yourself: what was reviewed, what the codebase looks like, and the verdict rationale (max 120 words).
- checkedClean: files examined and found clean.

Findings from batch reviews:
${JSON.stringify(input.batchFindings, null, 2)}

Collection-stage findings (produced by the scanner, already verified):
${JSON.stringify(input.metaFindings, null, 2)}

Files examined and clean so far:
${JSON.stringify(input.checkedClean)}

Files seen but not reviewed (too many or too large), mention in summary if relevant:
${JSON.stringify(input.notReviewed)}`;
