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

const callExternalReviewer = async (
	payload: Record<string, unknown>,
): Promise<AgentReviewResult | null> => {
	const url = process.env.AGENT_REVIEW_URL;
	if (!url) return null;
	const timeoutMs = Number(process.env.AGENT_REVIEW_TIMEOUT_MS || 120_000);
	try {
		const response = await fetch(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(process.env.AGENT_REVIEW_TOKEN
					? { authorization: `Bearer ${process.env.AGENT_REVIEW_TOKEN}` }
					: {}),
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) throw new Error(`status ${response.status}`);
		const body = (await response.json()) as {
			verdict?: string;
			summary?: string;
			findings?: AgentReviewFinding[];
		};
		if (body.verdict !== "approved" && body.verdict !== "rejected") {
			throw new Error(`invalid verdict: ${String(body.verdict)}`);
		}
		return {
			verdict: body.verdict,
			summary: body.summary || "External reviewer verdict",
			findings: Array.isArray(body.findings) ? body.findings : [],
			engine: "external",
		};
	} catch (error) {
		const failMode = process.env.AGENT_REVIEW_FAIL_MODE || "open";
		const message = error instanceof Error ? error.message : String(error);
		if (failMode === "closed") {
			return {
				verdict: "rejected",
				summary: `External reviewer unreachable (${message}) and AGENT_REVIEW_FAIL_MODE=closed`,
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
			summary: `External reviewer unreachable (${message}); fail-open allowed the deploy`,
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
	}
};

export const runAgentReview = async (application: {
	appName: string;
	name?: string;
}): Promise<AgentReviewResult> => {
	const codeDir = getDropCodePath(application);
	const localFindings = await scanCodeDirectory(codeDir);

	const external = await callExternalReviewer({
		applicationName: application.name || application.appName,
		findings: localFindings,
	});
	if (external) return external;

	const hasCritical = localFindings.some((f) => f.severity === "critical");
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
