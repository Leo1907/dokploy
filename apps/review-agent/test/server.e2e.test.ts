import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createReviewAgentServer } from "../src/app.ts";
import type { AgentConfig } from "../src/config.ts";
import { verifyPayload } from "../src/hmac.ts";

process.env.AGENT_TOKEN = "test-token";
process.env.AGENT_ALLOWED_ROOT = tmpdir();
process.env.AZURE_OPENAI_ENDPOINT = "https://mock.openai.azure.com";
process.env.AZURE_OPENAI_API_KEY = "mock-key";
process.env.AZURE_OPENAI_DEPLOYMENT = "mock-deployment";
process.env.AGENT_MAX_CONCURRENCY = "1";
process.env.AGENT_TIMEOUT_MS = "15000";

const config: AgentConfig = {
	port: 0,
	token: "test-token",
	allowedRoot: tmpdir(),
	azureEndpoint: "https://mock.openai.azure.com",
	azureApiKey: "mock-key",
	azureDeployment: "mock-deployment",
	concurrency: 1,
	timeoutMs: 15000,
	maxFiles: 50,
	maxFileChars: 10_000,
	maxTotalChars: 100_000,
	batchChars: 30_000,
	batchConcurrency: 1,
	maxFindings: 10,
	retryAttempts: 1,
};

type AzureCall = { body: { input: Array<{ role: string; content: string }> } };

const respondWith = (verdict: unknown) => {
	const calls: AzureCall[] = [];
	const originalFetch = globalThis.fetch;
	const fetchMock = (async (url: unknown, init?: RequestInit) => {
		if (String(url).startsWith("http://127.0.0.1")) {
			return originalFetch(url as string, init);
		}
		calls.push({ body: JSON.parse(String(init?.body)) });
		return new Response(
			JSON.stringify({
				output: [
					{
						type: "message",
						content: [{ type: "output_text", text: JSON.stringify(verdict) }],
					},
				],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;
	return { calls, fetchMock };
};

const waitFor = async (
	get: () => { status: string },
	target: string,
): Promise<void> => {
	for (let i = 0; i < 200; i++) {
		if (get().status === target) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.fail(`job did not reach ${target}, last=${get().status}`);
};

const makeProject = async (): Promise<string> => {
	const root = await mkdtemp(path.join(tmpdir(), "e2e-"));
	await writeFile(
		path.join(root, "package.json"),
		'{"name":"demo","scripts":{"start":"node index.js"}}',
	);
	await writeFile(path.join(root, "index.js"), "console.log('hi');\n");
	await mkdir(path.join(root, "node_modules"), { recursive: true });
	await writeFile(path.join(root, "node_modules", "dep.js"), "ignore me\n");
	return root;
};

const listen = (server: ReturnType<typeof createReviewAgentServer>["server"]) =>
	new Promise<number>((resolve) => {
		server.listen(0, () => {
			const address = server.address();
			resolve(address && typeof address === "object" ? address.port : 0);
		});
	});

let agentPort = 0;
const callbacks: Array<{ headers: IncomingMessage["headers"]; body: string }> =
	[];
let callbackServer: ReturnType<typeof createServer> | null = null;

before(async () => {
	callbackServer = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
		req.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			callbacks.push({ headers: req.headers, body });
			res.writeHead(200).end();
		});
	});
	const port = await listen(callbackServer);
	agentPort = port;
});

after(() => {
	callbackServer?.close();
});

test("full HTTP flow: submit, review with mocked Azure, signed callback", async () => {
	const verdict = {
		verdict: "approve",
		summary: "Clean small project.",
		findings: [],
		checkedClean: ["package.json", "index.js"],
	};
	const { calls, fetchMock } = respondWith(verdict);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = fetchMock;

	const { server } = createReviewAgentServer(config);
	const port = await listen(server);
	try {
		const authFail = await fetch(`http://127.0.0.1:${port}/api/reviews`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ appName: "x", codePath: tmpdir() }),
		});
		assert.equal(authFail.status, 401);

		const project = await makeProject();
		const submit = await fetch(`http://127.0.0.1:${port}/api/reviews`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				appName: "demo-app",
				codePath: project,
				ref: "dep-123",
				callback: { url: `http://127.0.0.1:${agentPort}/cb` },
			}),
		});
		assert.equal(submit.status, 202);
		const { reviewId } = (await submit.json()) as { reviewId: string };

		const readStatus = async () => {
			const response = await fetch(
				`http://127.0.0.1:${port}/api/reviews/${reviewId}`,
			);
			return (await response.json()) as {
				status: string;
				result?: { verdict: string };
			};
		};
		let jobBody = await readStatus();
		while (jobBody.status === "queued" || jobBody.status === "running") {
			await new Promise((resolve) => setTimeout(resolve, 25));
			jobBody = await readStatus();
		}
		assert.equal(jobBody.status, "completed");
		assert.equal(jobBody.result?.verdict, "approve");

		const unknown = await fetch(
			`http://127.0.0.1:${port}/api/reviews/rev_nope`,
		);
		assert.equal(unknown.status, 404);

		assert.ok(calls.length >= 1);
		const azureBody = calls[0]?.body;
		assert.equal(azureBody?.input[0]?.role, "system");
		assert.ok(String(azureBody?.input[1]?.content).includes("package.json"));
	} finally {
		server.close();
		globalThis.fetch = originalFetch;
	}

	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(callbacks.length, 1);
	const callback = callbacks[0];
	assert.ok(callback);
	assert.ok(
		verifyPayload(
			callback.body,
			"test-token",
			callback.headers["x-agent-review-signature"] as string,
		),
	);
	const payload = JSON.parse(callback.body) as { ref?: string };
	assert.equal(payload.ref, "dep-123");
});

test("reject path surfaces blockers", async () => {
	const verdict = {
		verdict: "approve",
		summary: "Has issues.",
		findings: [
			{
				file: "index.js",
				line: 1,
				severity: "blocker",
				category: "security",
				message: "hardcoded secret",
				smallestFix: "move to env",
			},
		],
		checkedClean: [],
	};
	const { fetchMock } = respondWith(verdict);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = fetchMock;

	const { server, queue } = createReviewAgentServer(config);
	const port = await listen(server);
	const project = await makeProject();
	try {
		const submit = await fetch(`http://127.0.0.1:${port}/api/reviews`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer test-token",
			},
			body: JSON.stringify({ appName: "bad-app", codePath: project }),
		});
		const { reviewId } = (await submit.json()) as { reviewId: string };
		const job = queue.get(reviewId);
		assert.ok(job);
		await waitFor(() => job, "completed");
		assert.equal(job.result?.verdict, "reject");
	} finally {
		server.close();
		globalThis.fetch = originalFetch;
	}
});

test("codePath outside allowed root is rejected", async () => {
	const { server } = createReviewAgentServer(config);
	const port = await listen(server);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/reviews`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				appName: "x",
				codePath: path.join(tmpdir(), "..", "elsewhere"),
			}),
		});
		assert.equal(response.status, 403);
	} finally {
		server.close();
	}
});
