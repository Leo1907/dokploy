import { stat } from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import path from "node:path";
import type { AgentConfig } from "./config.ts";
import { ReviewQueue } from "./queue.ts";
import type { ReviewRequest } from "./types.ts";

const MAX_BODY_BYTES = 1024 * 1024;

const sendJson = (
	res: ServerResponse,
	status: number,
	payload: unknown,
): void => {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(body),
	});
	res.end(body);
};

const readBody = async (req: IncomingMessage): Promise<string> => {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > MAX_BODY_BYTES) throw new Error("body too large");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
};

const parseReviewRequest = (raw: string): ReviewRequest => {
	const body = JSON.parse(raw) as Record<string, unknown>;
	const appName = typeof body.appName === "string" ? body.appName : "";
	const codePath = typeof body.codePath === "string" ? body.codePath : "";
	if (!appName || !codePath) {
		throw new Error("appName and codePath are required strings");
	}
	const callbackBody = body.callback;
	const callback =
		typeof callbackBody === "object" && callbackBody !== null
			? (() => {
					const record = callbackBody as Record<string, unknown>;
					if (typeof record.url !== "string") return undefined;
					const headers: Record<string, string> = {};
					if (typeof record.headers === "object" && record.headers !== null) {
						for (const [key, value] of Object.entries(
							record.headers as Record<string, unknown>,
						)) {
							if (typeof value === "string") headers[key] = value;
						}
					}
					return { url: record.url, headers };
				})()
			: undefined;
	return {
		appName,
		codePath,
		ref: typeof body.ref === "string" ? body.ref : undefined,
		callback,
	};
};

export const createReviewAgentServer = (config: AgentConfig) => {
	const log = (message: string) =>
		console.log(new Date().toISOString(), message);
	const queue = new ReviewQueue(config, log);

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const pathname = url.pathname;

		if (pathname === "/healthz") {
			sendJson(res, 200, {
				ok: true,
				concurrency: config.concurrency,
				timeoutMs: config.timeoutMs,
			});
			return;
		}

		if (pathname === "/api/reviews" && req.method === "POST") {
			const auth = req.headers.authorization ?? "";
			if (auth !== `Bearer ${config.token}`) {
				sendJson(res, 401, { error: "unauthorized" });
				return;
			}
			let body: string;
			try {
				body = await readBody(req);
			} catch {
				sendJson(res, 413, { error: "body too large" });
				return;
			}
			let request: ReviewRequest;
			try {
				request = parseReviewRequest(body);
			} catch (error) {
				sendJson(res, 400, {
					error: error instanceof Error ? error.message : "invalid body",
				});
				return;
			}
			const resolved = path.resolve(request.codePath);
			const root = path.resolve(config.allowedRoot);
			if (resolved !== root && !resolved.startsWith(root + path.sep)) {
				sendJson(res, 403, {
					error: `codePath must be inside AGENT_ALLOWED_ROOT (${config.allowedRoot})`,
				});
				return;
			}
			try {
				const info = await stat(resolved);
				if (!info.isDirectory()) throw new Error("not a directory");
			} catch (error) {
				sendJson(res, 400, {
					error: `codePath is not a readable directory: ${
						error instanceof Error ? error.message : error
					}`,
				});
				return;
			}
			const job = queue.submit(request);
			sendJson(res, 202, { reviewId: job.reviewId, status: job.status });
			return;
		}

		const reviewMatch = /^\/api\/reviews\/([\w-]+)$/.exec(pathname);
		if (reviewMatch && req.method === "GET") {
			const job = queue.get(reviewMatch[1] ?? "");
			if (!job) {
				sendJson(res, 404, { error: "unknown reviewId" });
				return;
			}
			sendJson(res, 200, {
				reviewId: job.reviewId,
				status: job.status,
				createdAt: job.createdAt,
				startedAt: job.startedAt,
				finishedAt: job.finishedAt,
				stats: job.stats,
				progress: job.progress,
				result: job.result,
				error: job.error,
			});
			return;
		}

		sendJson(res, 404, { error: "not found" });
	});

	return { server, queue, log };
};
