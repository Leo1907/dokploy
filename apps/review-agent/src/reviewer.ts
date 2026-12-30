import { callResponses, parseVerdictJson } from "./azure.ts";
import type { AgentConfig } from "./config.ts";
import {
	batchUserPrompt,
	buildSystemPrompt,
	enforceVerdict,
	reduceUserPrompt,
	verdictJsonSchema,
} from "./rubric.ts";
import type { Finding, Verdict } from "./types.ts";
import type { CollectedCode } from "./walker.ts";
import { splitIntoBatches } from "./walker.ts";

const isFinding = (value: unknown): value is Finding => {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.file === "string" &&
		typeof record.line === "number" &&
		(record.severity === "blocker" ||
			record.severity === "should_fix" ||
			record.severity === "nit") &&
		typeof record.message === "string"
	);
};

const toFindings = (value: unknown): Finding[] => {
	if (!Array.isArray(value)) return [];
	return value.filter(isFinding);
};

const extractFindings = (
	payload: unknown,
): { findings: Finding[]; checkedClean: string[] } => {
	if (typeof payload !== "object" || payload === null) {
		return { findings: [], checkedClean: [] };
	}
	const record = payload as Record<string, unknown>;
	const checkedClean = Array.isArray(record.checkedClean)
		? record.checkedClean.filter(
				(entry): entry is string => typeof entry === "string",
			)
		: [];
	return { findings: toFindings(record.findings), checkedClean };
};

export interface RunReviewInput {
	appName: string;
	collected: CollectedCode;
	signal: AbortSignal;
	onProgress?: (progress: {
		phase: "reviewing" | "reducing";
		batchesDone: number;
		batchesTotal: number;
	}) => void;
}

export const runReview = async (
	config: AgentConfig,
	input: RunReviewInput,
): Promise<Verdict> => {
	const system = buildSystemPrompt(config.maxFindings);
	const schema = verdictJsonSchema(config.maxFindings);
	const batches = splitIntoBatches(input.collected.files, config.batchChars);
	console.log(
		`[review ${input.appName}] reviewing ${batches.length} batch(es)`,
	);
	input.onProgress?.({
		phase: "reviewing",
		batchesDone: 0,
		batchesTotal: batches.length,
	});

	const batchFindings: Finding[] = [...input.collected.metaFindings];
	const checkedClean = new Set<string>();

	// Batches are independent, so they run concurrently. A batch whose model
	// output keeps failing to parse degrades to a warning finding instead of
	// killing the whole review.
	const reviewOneBatch = async (index: number) => {
		const batch = batches[index];
		if (!batch) return;
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				const text = await callResponses(config, {
					system,
					user: batchUserPrompt(batch),
					schema,
					maxOutputTokens: 4000,
					signal: input.signal,
				});
				const { findings, checkedClean: clean } = extractFindings(
					parseVerdictJson(text),
				);
				batchFindings.push(...findings);
				for (const entry of clean) checkedClean.add(entry);
				console.log(
					`[review ${input.appName}] batch ${index + 1}/${batches.length} reviewed`,
				);
				return;
			} catch (error) {
				if (input.signal.aborted) throw error;
				console.warn(
					`[review ${input.appName}] batch ${index + 1} attempt ${attempt} failed:`,
					error instanceof Error ? error.message : error,
				);
			}
		}
		batchFindings.push({
			file: "-",
			line: 0,
			severity: "nit",
			category: "review-incomplete",
			message: `Batch ${index + 1} could not be reviewed after 3 attempts; its files were not checked.`,
			smallestFix: "",
		});
	};

	let cursor = 0;
	let completed = 0;
	const workerCount = Math.max(
		1,
		Math.min(config.batchConcurrency, batches.length),
	);
	const workers = Array.from({ length: workerCount }, async () => {
		while (cursor < batches.length) {
			const index = cursor;
			cursor += 1;
			await reviewOneBatch(index);
			completed += 1;
			input.onProgress?.({
				phase: "reviewing",
				batchesDone: completed,
				batchesTotal: batches.length,
			});
		}
	});
	await Promise.all(workers);

	const reviewed = new Set(input.collected.files.map((f) => f.file));
	const notReviewed = input.collected.inventory.filter(
		(entry) => !reviewed.has(entry),
	);

	input.onProgress?.({
		phase: "reducing",
		batchesDone: batches.length,
		batchesTotal: batches.length,
	});
	const verdict = await reduceFindings(config, {
		system,
		schema,
		appName: input.appName,
		stats: {
			files: input.collected.stats.files,
			chars: input.collected.stats.chars,
		},
		batchFindings,
		checkedClean: [...checkedClean],
		notReviewed,
		signal: input.signal,
	});

	return enforceVerdict(verdict, config.maxFindings);
};

const reduceFindings = async (
	config: AgentConfig,
	input: {
		system: string;
		schema: Record<string, unknown>;
		appName: string;
		stats: { files: number; chars: number };
		batchFindings: Finding[];
		checkedClean: string[];
		notReviewed: string[];
		signal: AbortSignal;
	},
): Promise<Verdict> => {
	try {
		const text = await callResponses(config, {
			system: input.system,
			user: reduceUserPrompt({
				appName: input.appName,
				stats: input.stats,
				batchFindings: input.batchFindings,
				metaFindings: [],
				checkedClean: input.checkedClean,
				notReviewed: input.notReviewed,
			}),
			schema: input.schema,
			maxOutputTokens: 2000,
			signal: input.signal,
		});
		const payload = parseVerdictJson(text) as Record<string, unknown>;
		return {
			verdict: payload.verdict === "reject" ? "reject" : "approve",
			summary: typeof payload.summary === "string" ? payload.summary : "",
			findings: toFindings(payload.findings),
			checkedClean: Array.isArray(payload.checkedClean)
				? payload.checkedClean.filter(
						(entry): entry is string => typeof entry === "string",
					)
				: [],
		};
	} catch (error) {
		if (input.signal.aborted) throw error;
		console.warn(
			"[review] reduce call failed, falling back to deterministic merge:",
			error instanceof Error ? error.message : error,
		);
		return deterministicMerge(input.batchFindings, input.checkedClean);
	}
};

const deterministicMerge = (
	findings: Finding[],
	checkedClean: string[],
): Verdict => {
	const seen = new Set<string>();
	const merged: Finding[] = [];
	for (const finding of findings) {
		const key = `${finding.file}:${finding.message.slice(0, 80)}`;
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(finding);
	}
	merged.sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
	const hasBlocker = merged.some((f) => f.severity === "blocker");
	return {
		verdict: hasBlocker ? "reject" : "approve",
		summary: hasBlocker
			? `Deterministic merge (reducer call failed): ${merged.length} finding(s), blocker present.`
			: `Deterministic merge (reducer call failed): ${merged.length} finding(s), no blocker.`,
		findings: merged,
		checkedClean: checkedClean.slice(0, 40),
	};
};

const severityRank = (severity: Finding["severity"]): number =>
	severity === "blocker" ? 0 : severity === "should_fix" ? 1 : 2;
