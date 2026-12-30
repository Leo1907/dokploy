import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path, { join } from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import { codeReviews } from "@dokploy/server/db/schema";
import type { AgentReviewFinding } from "@dokploy/server/db/schema/code-review";
import { and, desc, eq } from "drizzle-orm";

// The scanner reads attacker-controlled files, so cap the work per review.
const SCAN_MAX_FILES = 2000;
const SCAN_MAX_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	".next",
	"dist",
	"build",
	"vendor",
	".venv",
	"__pycache__",
]);
const EXECUTABLE_EXTENSIONS = new Set([
	".exe",
	".dll",
	".so",
	".dylib",
	".bat",
	".cmd",
	".msi",
	".scr",
]);

const SECRET_PATTERNS: Array<{ rule: string; re: RegExp }> = [
	{ rule: "secret-aws-access-key", re: /AKIA[0-9A-Z]{16}/ },
	{ rule: "secret-openai-key", re: /sk-[A-Za-z0-9]{20,}/ },
	{ rule: "secret-github-token", re: /gh[pousr]_[A-Za-z0-9]{36,}/ },
	{ rule: "secret-private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
	{ rule: "secret-slack-token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
	{
		rule: "secret-jwt",
		re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
	},
];

const DOCKERFILE_RULES: Array<{
	rule: string;
	severity: "critical" | "warning";
	re: RegExp;
	reason: string;
}> = [
	{
		rule: "run-remote-script",
		severity: "critical",
		re: /curl[^|]*\|\s*(ba)?sh|wget[^|]*\|\s*(ba)?sh/i,
		reason:
			"Downloads and pipes a remote script straight into a shell — arbitrary code execution at build time",
	},
	{
		rule: "reverse-shell",
		severity: "critical",
		re: /nc\s+-e\s|\/dev\/tcp\//,
		reason: "Pattern associated with opening a reverse shell",
	},
	{
		rule: "destructive-rm",
		severity: "critical",
		re: /rm\s+-rf\s+\/(?:\s|$)/,
		reason: "Recursively deletes the filesystem root",
	},
	{
		rule: "obfuscation",
		severity: "warning",
		re: /base64\s+(-d|--decode)|openssl\s+enc\s+-d/i,
		reason:
			"Decodes obfuscated content during the build — common malware packing",
	},
	{
		rule: "remote-fetch",
		severity: "warning",
		re: /^ADD\s+https?:\/\//im,
		reason:
			"ADD pulls a remote file into the image — prefer verified downloads in RUN with checksum checks",
	},
];

const MANIFEST_RULES: Array<{
	rule: string;
	severity: "critical" | "warning";
	re: RegExp;
	reason: string;
}> = [
	{
		rule: "lifecycle-script",
		severity: "warning",
		re: /"(pre|post)?install"\s*:\s*"(?!.*(tsc|build|prepare))/,
		reason:
			"Package manifest runs an install lifecycle script — scripts execute automatically during npm/yarn install",
	},
	{
		rule: "remote-install",
		severity: "critical",
		re: /"(pre|post)?install"\s*:\s*"[^"]*(curl|wget|http)/,
		reason: "Install lifecycle script downloads from the network",
	},
];

export interface AgentReviewResult {
	verdict: "approved" | "rejected";
	summary: string;
	findings: AgentReviewFinding[];
	engine: "heuristic" | "external";
}

export const getDropCodePath = (application: {
	appName: string;
	buildServerId?: string | null;
	serverId?: string | null;
}) => {
	const serverId = application.buildServerId || application.serverId;
	const { APPLICATIONS_PATH } = paths(!!serverId);
	return join(APPLICATIONS_PATH, application.appName, "code");
};

export const measureDropDirectory = async (application: {
	appName: string;
	buildServerId?: string | null;
	serverId?: string | null;
}): Promise<{ fileCount: number; totalBytes: number }> => {
	const dir = getDropCodePath(application);
	let fileCount = 0;
	let totalBytes = 0;
	const walk = async (current: string, depth: number) => {
		if (depth > 10) return;
		let entries;
		try {
			entries = await fs.readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				await walk(full, depth + 1);
			} else if (entry.isFile()) {
				try {
					const stats = await fs.stat(full);
					fileCount += 1;
					totalBytes += stats.size;
				} catch {
					// the file vanished mid-walk; skip it
				}
			}
		}
	};
	await walk(dir, 0);
	return { fileCount, totalBytes };
};

const looksBinary = (content: string) => content.includes("\0");

const findDockerfiles = async (dir: string): Promise<string[]> => {
	const out: string[] = [];
	const walk = async (current: string, depth: number) => {
		if (depth > 4) return;
		let entries;
		try {
			entries = await fs.readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) await walk(full, depth + 1);
			} else if (/^Dockerfile(\..+)?$/i.test(entry.name)) {
				out.push(full);
			}
		}
	};
	await walk(dir, 0);
	return out.slice(0, 20);
};

const scanManifest = (file: string, content: string): AgentReviewFinding[] => {
	const findings: AgentReviewFinding[] = [];
	for (const rule of MANIFEST_RULES) {
		if (rule.re.test(content)) {
			findings.push({
				file,
				severity: rule.severity,
				rule: rule.rule,
				reason: rule.reason,
			});
		}
	}
	return findings;
};

const scanDockerfile = (
	file: string,
	content: string,
): AgentReviewFinding[] => {
	const findings: AgentReviewFinding[] = [];
	for (const line of content.split("\n")) {
		for (const rule of DOCKERFILE_RULES) {
			if (rule.re.test(line)) {
				findings.push({
					file,
					severity: rule.severity,
					rule: rule.rule,
					reason: rule.reason,
				});
			}
		}
	}
	return findings;
};

const scanCodeDirectory = async (
	dir: string,
): Promise<AgentReviewFinding[]> => {
	const findings: AgentReviewFinding[] = [];
	let scanned = 0;

	const walk = async (current: string, rel: string, depth: number) => {
		if (depth > 6 || scanned >= SCAN_MAX_FILES) return;
		let entries;
		try {
			entries = await fs.readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (scanned >= SCAN_MAX_FILES) return;
			const full = join(current, entry.name);
			const relPath = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) await walk(full, relPath, depth + 1);
				continue;
			}
			scanned++;
			const ext = path.extname(entry.name).toLowerCase();
			if (EXECUTABLE_EXTENSIONS.has(ext)) {
				findings.push({
					file: relPath,
					severity: "critical",
					rule: "executable-binary",
					reason: "Native executable or library shipped in the source archive",
				});
				continue;
			}
			if (/\.pem$|\.key$|^\.env/i.test(entry.name)) {
				findings.push({
					file: relPath,
					severity: "critical",
					rule: "committed-secret-file",
					reason:
						"Credential or key material committed inside the uploaded code",
				});
			}
			let stat;
			try {
				stat = await fs.stat(full);
			} catch {
				continue;
			}
			if (stat.size > SCAN_MAX_FILE_BYTES) continue;
			let content: string;
			try {
				content = await fs.readFile(full, "utf8");
			} catch {
				continue;
			}
			if (looksBinary(content)) continue;
			if (/^Dockerfile(\..+)?$/i.test(entry.name)) {
				findings.push(...scanDockerfile(relPath, content));
			}
			if (entry.name === "package.json") {
				findings.push(...scanManifest(relPath, content));
			}
			for (const { rule, re } of SECRET_PATTERNS) {
				if (re.test(content)) {
					findings.push({
						file: relPath,
						severity: "critical",
						rule,
						reason: "Looks like a live credential committed in source",
					});
					break;
				}
			}
		}
	};

	await walk(dir, "", 0);
	return findings;
};

interface ExternalAgentFinding {
	file: string;
	line: number;
	severity: "blocker" | "should_fix" | "nit";
	category: string;
	message: string;
	smallestFix?: string;
}

const mapExternalFinding = (
	finding: ExternalAgentFinding,
): AgentReviewFinding => ({
	file: finding.file,
	severity:
		finding.severity === "blocker"
			? "critical"
			: finding.severity === "should_fix"
				? "warning"
				: "info",
	rule: finding.category || "external",
	reason: finding.smallestFix
		? `${finding.message} (smallest fix: ${finding.smallestFix})`
		: finding.message,
});

const agentReviewBaseUrl = () =>
	(process.env.AGENT_REVIEW_URL ?? "").replace(/\/+$/, "");

const agentReviewTimeoutMs = () =>
	Number(process.env.AGENT_REVIEW_TIMEOUT_MS || 120_000);

const externalFailModeResult = (message: string): AgentReviewResult => {
	const failMode = process.env.AGENT_REVIEW_FAIL_MODE || "open";
	if (failMode === "closed") {
		return {
			verdict: "rejected",
			summary: `External reviewer unavailable (${message}) and AGENT_REVIEW_FAIL_MODE=closed`,
			findings: [
				{
					file: "-",
					severity: "critical",
					rule: "reviewer-unreachable",
					reason: message,
				},
			],
			engine: "external",
		};
	}
	return {
		verdict: "approved",
		summary: `External reviewer unavailable (${message}); fail-open allowed the deploy`,
		findings: [
			{
				file: "-",
				severity: "warning",
				rule: "reviewer-unreachable",
				reason: message,
			},
		],
		engine: "external",
	};
};

// The agent queues the job and answers 202 immediately; the LLM review runs
// on the agent side and is picked up here by polling until it completes.
const submitExternalAgentReview = async (
	applicationName: string,
	codePath: string,
): Promise<string> => {
	const response = await fetch(`${agentReviewBaseUrl()}/api/reviews`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(process.env.AGENT_REVIEW_TOKEN
				? { authorization: `Bearer ${process.env.AGENT_REVIEW_TOKEN}` }
				: {}),
		},
		body: JSON.stringify({ appName: applicationName, codePath }),
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) throw new Error(`agent responded ${response.status}`);
	const body = (await response.json()) as { reviewId?: string };
	if (!body.reviewId) throw new Error("agent did not return a reviewId");
	return body.reviewId;
};

// Maps the agent's phase onto a stable percent scale so the UI can render a
// real progress bar: collecting 5, reviewing 10-90 across batches, merging 95.
const describeReviewProgress = (
	phase: string | undefined,
	batchesDone: number | undefined,
	batchesTotal: number | undefined,
): { label: string; percent: number } | null => {
	if (
		phase === "reviewing" &&
		batchesTotal &&
		typeof batchesDone === "number"
	) {
		return {
			label: `Reviewing batch ${batchesDone}/${batchesTotal}`,
			percent: 10 + Math.round((batchesDone / batchesTotal) * 80),
		};
	}
	if (phase === "reducing") return { label: "Merging findings", percent: 95 };
	if (phase === "collecting") {
		return { label: "Reading uploaded code", percent: 5 };
	}
	return null;
};

const pollExternalAgentReview = async (
	agentReviewId: string,
	onProgress?: (progress: string) => void | Promise<void>,
): Promise<AgentReviewResult> => {
	const deadline = Date.now() + agentReviewTimeoutMs();
	let lastProgress = "";
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 3000));
		const response = await fetch(
			`${agentReviewBaseUrl()}/api/reviews/${agentReviewId}`,
		);
		if (response.status === 404) {
			throw new Error("agent no longer knows this review (restarted?)");
		}
		if (!response.ok) throw new Error(`agent status poll ${response.status}`);
		const body = (await response.json()) as {
			status?: string;
			error?: string;
			progress?: {
				phase?: string;
				batchesDone?: number;
				batchesTotal?: number;
			};
			result?: {
				verdict?: string;
				summary?: string;
				findings?: ExternalAgentFinding[];
			};
		};
		const { phase, batchesDone, batchesTotal } = body.progress ?? {};
		const next = describeReviewProgress(phase, batchesDone, batchesTotal);
		if (next && next.label !== lastProgress) {
			lastProgress = next.label;
			await onProgress?.(JSON.stringify(next));
		}
		if (body.status === "failed") {
			throw new Error(body.error || "agent review failed");
		}
		if (body.status === "completed" && body.result) {
			return {
				verdict: body.result.verdict === "reject" ? "rejected" : "approved",
				summary: body.result.summary || "External AI review",
				findings: Array.isArray(body.result.findings)
					? body.result.findings.map(mapExternalFinding)
					: [],
				engine: "external",
			};
		}
	}
	throw new Error("external review timed out");
};

export const runAgentReview = async (
	application: {
		appName: string;
		name?: string;
	},
	opts?: { onProgress?: (progress: string) => void | Promise<void> },
): Promise<AgentReviewResult> => {
	const codeDir = getDropCodePath(application);
	const localFindings = await scanCodeDirectory(codeDir);
	const hasCritical = localFindings.some((f) => f.severity === "critical");

	// Two stages: the free heuristic scanner runs first and blocks obvious
	// threats without spending tokens; only a clean pass is escalated to the
	// external AI agent.
	if (process.env.AGENT_REVIEW_URL && !hasCritical) {
		try {
			const agentReviewId = await submitExternalAgentReview(
				application.name || application.appName,
				codeDir,
			);
			return await pollExternalAgentReview(agentReviewId, opts?.onProgress);
		} catch (error) {
			return externalFailModeResult(
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	const summary = hasCritical
		? `Rejected: ${localFindings.filter((f) => f.severity === "critical").length} critical finding(s)`
		: localFindings.length > 0
			? `Approved with ${localFindings.length} warning(s)`
			: "Approved: no suspicious patterns found";

	return {
		verdict: hasCritical ? "rejected" : "approved",
		summary,
		findings: localFindings,
		engine: "heuristic",
	};
};

// Mirrors the hash computed over the zip during extraction (sorted relative
// paths, path + NUL + content) so both sides agree byte-for-byte.
export const hashExtractedCode = async (dir: string): Promise<string> => {
	const files: Array<{ rel: string; full: string }> = [];
	const walk = async (current: string, rel: string, depth: number) => {
		if (depth > 10) return;
		let entries;
		try {
			entries = await fs.readdir(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(current, entry.name);
			const relPath = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				await walk(full, relPath, depth + 1);
			} else if (entry.isFile()) {
				files.push({ rel: relPath, full });
			}
		}
	};
	await walk(dir, "", 0);
	files.sort((a, b) => (a.rel < b.rel ? -1 : 1));

	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(`${file.rel}\0`);
		hash.update(await fs.readFile(file.full));
	}
	return hash.digest("hex");
};

export const computeApplicationCodeHash = async (application: {
	appName: string;
	buildServerId?: string | null;
	serverId?: string | null;
}) => hashExtractedCode(getDropCodePath(application));

export const createPendingCodeReview = async (
	applicationId: string,
	codeHash: string,
	stats: { fileCount: number; totalBytes: number },
) => {
	const rows = await db
		.insert(codeReviews)
		.values({
			applicationId,
			codeHash,
			status: "pending",
			summary: `Uploaded ${stats.fileCount} file(s), ${(stats.totalBytes / 1024 / 1024).toFixed(1)}MB — waiting for review`,
		})
		.returning();
	const row = rows[0];
	if (!row) {
		throw new Error("Failed to create the code review record");
	}
	return row;
};

export const updateCodeReviewResult = async (
	codeReviewId: string,
	result: AgentReviewResult,
	codeHash: string | null,
) => {
	await db
		.update(codeReviews)
		.set({
			status: result.verdict,
			engine: result.engine,
			summary: result.summary,
			findings: result.findings,
			codeHash,
			updatedAt: new Date().toISOString(),
		})
		.where(eq(codeReviews.codeReviewId, codeReviewId));
};

export const setCodeReviewRunning = async (codeReviewId: string) => {
	await db
		.update(codeReviews)
		.set({ status: "running", updatedAt: new Date().toISOString() })
		.where(eq(codeReviews.codeReviewId, codeReviewId));
};

export const updateCodeReviewProgress = async (
	codeReviewId: string,
	progress: string,
) => {
	await db
		.update(codeReviews)
		.set({ progress, updatedAt: new Date().toISOString() })
		.where(eq(codeReviews.codeReviewId, codeReviewId));
};

/**
 * A panel restart orphans reviews stuck in `running` — the background caller
 * that would have finished them is gone, and the row would block every future
 * deploy of the same code. Re-age them out with the fail-mode verdict so the
 * code can be reviewed again.
 */
export const reapStaleRunningReview = async (review: {
	codeReviewId: string;
	status: string;
	updatedAt: string | null;
}): Promise<boolean> => {
	if (review.status !== "running") return false;
	const updatedAt = review.updatedAt
		? Date.parse(review.updatedAt)
		: Number.NaN;
	if (!Number.isFinite(updatedAt)) return false;
	if (Date.now() - updatedAt < agentReviewTimeoutMs()) return false;
	const result = externalFailModeResult("review did not finish in time");
	await updateCodeReviewResult(review.codeReviewId, result, null);
	return true;
};

export const getLatestCodeReview = async (applicationId: string) => {
	return db.query.codeReviews.findFirst({
		where: eq(codeReviews.applicationId, applicationId),
		orderBy: desc(codeReviews.createdAt),
	});
};

export const getApprovedCodeReviewForHash = async (
	applicationId: string,
	codeHash: string,
) => {
	return db.query.codeReviews.findFirst({
		where: and(
			eq(codeReviews.applicationId, applicationId),
			eq(codeReviews.status, "approved"),
			eq(codeReviews.codeHash, codeHash),
		),
		orderBy: desc(codeReviews.createdAt),
	});
};

export type DeployGateResult =
	| { allowed: true; codeHash: string }
	| { allowed: false; codeHash: string; reason: string };

// The deploy gate: uploaded code may only be deployed when an approved review
// exists for the exact content currently on disk.
export const checkDeployGate = async (application: {
	sourceType: string;
	applicationId: string;
	appName: string;
	buildServerId?: string | null;
	serverId?: string | null;
}): Promise<DeployGateResult> => {
	if (application.sourceType !== "drop") {
		return { allowed: true, codeHash: "" };
	}
	const codeHash = await computeApplicationCodeHash(application);
	const review = await getApprovedCodeReviewForHash(
		application.applicationId,
		codeHash,
	);
	if (!review) {
		return {
			allowed: false,
			codeHash,
			reason:
				"This upload has no approved code review for its current content. Run the code review first.",
		};
	}
	return { allowed: true, codeHash };
};
