import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	collectCode,
	isSecretFile,
	redactSecrets,
	splitIntoBatches,
} from "../src/walker.ts";

const makeProject = async (): Promise<string> => {
	const root = await mkdtemp(path.join(tmpdir(), "review-agent-"));
	await mkdir(path.join(root, "src"), { recursive: true });
	await writeFile(
		path.join(root, "package.json"),
		JSON.stringify({ name: "demo", scripts: { start: "node index.js" } }),
	);
	await writeFile(path.join(root, "index.js"), "console.log('hello');\n");
	await writeFile(
		path.join(root, "src", "app.js"),
		"const x = 1;\nmodule.exports = x;\n",
	);
	await writeFile(path.join(root, ".env"), "API_KEY=supersecret\n");
	await writeFile(
		path.join(root, "src", "leaky.js"),
		"const key = 'sk-abcdefghijklmnopqrstuvwx';\n",
	);
	await writeFile(
		path.join(root, "src", "logo.png"),
		Buffer.from([0x89, 0x50, 0x4e, 0x47]),
	);
	return root;
};

test("collectCode skips ignored dirs, binaries and secret files", async () => {
	const root = await makeProject();
	const collected = await collectCode(root, {
		maxFiles: 50,
		maxFileChars: 10_000,
		maxTotalChars: 100_000,
	});

	const names = collected.files.map((f) => f.file);
	assert.ok(names.includes("package.json"));
	assert.ok(names.includes("src/app.js"));
	assert.ok(!names.some((n) => n.endsWith(".env")));
	assert.ok(!names.some((n) => n.endsWith(".png")));
	assert.equal(collected.stats.secretFiles, 1);
	assert.equal(collected.metaFindings.length, 2);
	assert.equal(collected.metaFindings[0]?.severity, "blocker");
});

test("collectCode never sends secret content upstream", async () => {
	const root = await makeProject();
	const collected = await collectCode(root, {
		maxFiles: 50,
		maxFileChars: 10_000,
		maxTotalChars: 100_000,
	});

	const leaky = collected.files.find((f) => f.file === "src/leaky.js");
	assert.ok(leaky);
	assert.ok(!leaky.content.includes("sk-abcdefghijklmnopqrstuvwx"));
	assert.ok(leaky.content.includes("[REDACTED]"));
	assert.equal(collected.metaFindings.length, 2);
});

test("collectCode does not follow symlinks out of the root", async () => {
	const outside = await mkdtemp(path.join(tmpdir(), "outside-"));
	await writeFile(path.join(outside, "secret.txt"), "top secret");
	const root = await makeProject();
	try {
		await symlink(
			path.join(outside, "secret.txt"),
			path.join(root, "link.txt"),
		);
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			(error as NodeJS.ErrnoException).code === "EPERM"
		) {
			return;
		}
		throw error;
	}

	const collected = await collectCode(root, {
		maxFiles: 50,
		maxFileChars: 10_000,
		maxTotalChars: 100_000,
	});
	assert.ok(!collected.files.some((f) => f.file === "link.txt"));
	assert.ok(!collected.files.some((f) => f.content.includes("top secret")));
});

test("collectCode respects the char budget", async () => {
	const root = await makeProject();
	const collected = await collectCode(root, {
		maxFiles: 50,
		maxFileChars: 10_000,
		maxTotalChars: 10,
	});
	assert.equal(collected.stats.files, 0);
});

test("redactSecrets detects high-signal patterns", () => {
	const { labels } = redactSecrets(
		"AKIAIOSFODNN7EXAMPLE and -----BEGIN RSA PRIVATE KEY-----",
	);
	assert.deepEqual(labels.sort(), ["AWS access key id", "private key block"]);
});

test("isSecretFile", () => {
	assert.equal(isSecretFile(".env"), true);
	assert.equal(isSecretFile(".env.local"), true);
	assert.equal(isSecretFile("server.key"), true);
	assert.equal(isSecretFile("src/keys.pem"), true);
	assert.equal(isSecretFile("src/monkey.ts"), false);
	assert.equal(isSecretFile("env.example"), false);
});

test("splitIntoBatches groups by char budget", () => {
	const files = [
		{ file: "a.js", content: "x".repeat(30), truncated: false },
		{ file: "b.js", content: "y".repeat(30), truncated: false },
		{ file: "c.js", content: "z".repeat(100), truncated: false },
	];
	const batches = splitIntoBatches(files, 50);
	assert.equal(batches.length, 3);
	assert.equal(batches[0]?.length, 1);
	assert.equal(batches[2]?.length, 1);
});
