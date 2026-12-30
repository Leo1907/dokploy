import { type Dirent, promises as fs } from "node:fs";
import path from "node:path";
import type { Finding } from "./types.ts";

export interface SourceFile {
	/** Path relative to the reviewed folder, always forward slashes. */
	file: string;
	content: string;
	truncated: boolean;
}

export interface CollectedCode {
	files: SourceFile[];
	/** Findings produced by collection itself (secret files, redactions). */
	metaFindings: Finding[];
	/** Names of collected files, for the model's inventory. */
	inventory: string[];
	stats: { files: number; chars: number; secretFiles: number };
}

const IGNORED_DIRS = new Set([
	"node_modules",
	".git",
	".hg",
	".svn",
	".next",
	".nuxt",
	".output",
	".svelte-kit",
	".turbo",
	".cache",
	".parcel-cache",
	".terraform",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	"dist",
	"build",
	"out",
	"coverage",
	"vendor",
	"target",
	".gradle",
	".idea",
	".vscode",
]);

const IGNORED_FILES = new Set([
	".DS_Store",
	"Thumbs.db",
	"package-lock.json",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lockb",
	"bun.lock",
	"composer.lock",
	"poetry.lock",
	"Pipfile.lock",
	"Cargo.lock",
	"Gemfile.lock",
	"gradle.lockfile",
]);

const BINARY_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".ico",
	".webp",
	".avif",
	".bmp",
	".pdf",
	".zip",
	".gz",
	".bz2",
	".7z",
	".rar",
	".tar",
	".jar",
	".war",
	".woff",
	".woff2",
	".ttf",
	".eot",
	".otf",
	".mp3",
	".mp4",
	".mov",
	".webm",
	".avi",
	".wasm",
	".exe",
	".dll",
	".so",
	".dylib",
	".class",
	".pyc",
	".pyo",
	".o",
	".a",
	".node",
	".bin",
	".dat",
	".db",
	".sqlite",
	".sqlite3",
	".ipa",
	".apk",
]);

/** Files whose content must never be sent to the model. */
const SECRET_FILE_PATTERN =
	/^(?:\.env(?:\..+)?$|.*\.(?:pem|key|p12|pfx|jks|keystore)$)/i;

const SECRET_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
	{
		pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
		label: "private key block",
	},
	{ pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, label: "OpenAI-style API key" },
	{ pattern: /\bAKIA[0-9A-Z]{16}\b/g, label: "AWS access key id" },
	{ pattern: /\bghp_[A-Za-z0-9]{30,}\b/g, label: "GitHub personal token" },
	{ pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, label: "Slack token" },
	{
		pattern: /\b(?:sk|rk|pk)_live_[A-Za-z0-9]{20,}\b/g,
		label: "Stripe live key",
	},
	{
		pattern: /AccountKey=[A-Za-z0-9+/=]{40,}/g,
		label: "Azure storage account key",
	},
];

const FILE_LIMIT_MARK = "\n... [file truncated for review] ...\n";

export const isSecretFile = (relativePath: string): boolean =>
	SECRET_FILE_PATTERN.test(relativePath);

export const redactSecrets = (
	content: string,
): { content: string; labels: string[] } => {
	const labels: string[] = [];
	let redacted = content;
	for (const { pattern, label } of SECRET_PATTERNS) {
		const global = new RegExp(pattern.source, pattern.flags);
		if (global.test(redacted)) {
			labels.push(label);
			redacted = redacted.replace(
				new RegExp(pattern.source, pattern.flags),
				"[REDACTED]",
			);
		}
	}
	return { content: redacted, labels };
};

const shouldSkipFile = (name: string, ext: string): boolean =>
	IGNORED_FILES.has(name) || BINARY_EXTENSIONS.has(ext);

const isUnderRoot = (resolved: string, root: string): boolean =>
	resolved === root || resolved.startsWith(root + path.sep);

/**
 * Walk the folder and collect reviewable text files.
 *
 * The folder comes from user-uploaded code, so it is treated as hostile:
 * symlinks are never followed, traversal outside `root` aborts, secret files
 * are never read and their content is never sent to the model.
 */
export const collectCode = async (
	root: string,
	options: {
		maxFiles: number;
		maxFileChars: number;
		maxTotalChars: string | number;
	},
): Promise<CollectedCode> => {
	const maxFiles = options.maxFiles;
	const maxFileChars = options.maxFileChars;
	const maxTotalChars = Number(options.maxTotalChars);
	const resolvedRoot = path.resolve(root);

	const out: SourceFile[] = [];
	const metaFindings: Finding[] = [];
	const inventory: string[] = [];
	let totalChars = 0;
	let secretFiles = 0;
	let budgetReached = false;

	const stack: string[] = [resolvedRoot];
	let depthGuard = 0;

	while (stack.length > 0) {
		if (depthGuard++ > 10_000) break;
		const current = stack.pop();
		if (!current) break;
		if (!isUnderRoot(path.resolve(current), resolvedRoot)) continue;

		let entries: Dirent[];
		try {
			entries = await fs.readdir(current, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const entry of entries) {
			if (budgetReached) break;
			const full = path.join(current, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (!isUnderRoot(path.resolve(full), resolvedRoot)) continue;

			if (entry.isDirectory()) {
				if (!IGNORED_DIRS.has(entry.name)) stack.push(full);
				continue;
			}
			if (!entry.isFile()) continue;

			const relative = path
				.relative(resolvedRoot, full)
				.split(path.sep)
				.join("/");

			if (isSecretFile(relative)) {
				secretFiles++;
				inventory.push(relative);
				metaFindings.push({
					file: relative,
					line: 0,
					severity: "blocker",
					category: "security",
					message:
						"A secret-bearing file (.env, key or certificate) is committed in the code folder. Secrets must be provided by the runtime environment, not shipped with the source.",
					smallestFix: `Remove ${relative} from the code folder and load the values from the deployment environment.`,
				});
				continue;
			}

			if (out.length >= maxFiles) {
				budgetReached = true;
				break;
			}

			const ext = path.extname(entry.name).toLowerCase();
			if (shouldSkipFile(entry.name, ext)) continue;

			let content: string;
			try {
				const stat = await fs.stat(full);
				if (stat.size > maxFileChars * 8) continue;
				content = await fs.readFile(full, "utf8");
			} catch {
				continue;
			}

			if (content.includes("\u0000")) continue;

			const { content: clean, labels } = redactSecrets(content);
			if (labels.length > 0) {
				metaFindings.push({
					file: relative,
					line: 0,
					severity: "blocker",
					category: "security",
					message: `Possible hardcoded secret (${labels.join(", ")}) was found and redacted before review.`,
					smallestFix: `Move the secret out of ${relative} into environment variables or a secret manager.`,
				});
			}

			let truncated = false;
			if (clean.length > maxFileChars) {
				content = clean.slice(0, maxFileChars) + FILE_LIMIT_MARK;
				truncated = true;
			} else {
				content = clean;
			}

			if (totalChars + content.length > maxTotalChars) {
				budgetReached = true;
				break;
			}
			totalChars += content.length;
			out.push({ file: relative, content, truncated });
			inventory.push(relative);
		}
	}

	out.sort((a, b) => rank(a.file) - rank(b.file));
	inventory.sort((a, b) => rank(a) - rank(b));

	return {
		files: out,
		metaFindings,
		inventory,
		stats: {
			files: out.length,
			chars: totalChars,
			secretFiles,
		},
	};
};

const rank = (relativePath: string): number => {
	const base = path.posix.basename(relativePath).toLowerCase();
	if (
		relativePath.includes("/") === false &&
		(base === "package.json" ||
			base === "dockerfile" ||
			base.startsWith("dockerfile.") ||
			base === "docker-compose.yml" ||
			base === "docker-compose.yaml" ||
			base === "readme.md" ||
			base === "makefile" ||
			base.endsWith(".env.example"))
	) {
		return 0;
	}
	if (/\.config\.[a-z]+$/.test(base) || base.endsWith(".json")) return 1;
	if (base.startsWith(".")) return 3;
	return 2;
};

export const splitIntoBatches = (
	files: SourceFile[],
	batchChars: number,
): SourceFile[][] => {
	const batches: SourceFile[][] = [];
	let current: SourceFile[] = [];
	let size = 0;
	for (const file of files) {
		if (file.content.length > batchChars) {
			if (current.length > 0) {
				batches.push(current);
				current = [];
				size = 0;
			}
			batches.push([file]);
			continue;
		}
		if (size + file.content.length > batchChars && current.length > 0) {
			batches.push(current);
			current = [];
			size = 0;
		}
		current.push(file);
		size += file.content.length;
	}
	if (current.length > 0) batches.push(current);
	return batches;
};
