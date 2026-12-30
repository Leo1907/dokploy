import type { AgentConfig } from "./config.ts";
import { signPayload } from "./hmac.ts";
import { runReview } from "./reviewer.ts";
import type { ReviewJob, ReviewRequest, Verdict } from "./types.ts";
import { collectCode } from "./walker.ts";

export type Notify = (message: string) => void;

const nanoidish = (): string =>
	`rev_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

export class ReviewQueue {
	private jobs = new Map<string, ReviewJob>();
	private order: string[] = [];
	private active = 0;
	private readonly config: AgentConfig;
	private readonly log: Notify;

	constructor(
		config: AgentConfig,
		log: Notify = (message) => console.log(message),
	) {
		this.config = config;
		this.log = log;
	}

	submit(request: ReviewRequest): ReviewJob {
		const job: ReviewJob = {
			reviewId: nanoidish(),
			request,
			status: "queued",
			createdAt: new Date().toISOString(),
		};
		this.jobs.set(job.reviewId, job);
		this.order.push(job.reviewId);
		this.log(`[review ${job.reviewId}] queued appName=${request.appName}`);
		this.drive();
		return job;
	}

	get(reviewId: string): ReviewJob | undefined {
		return this.jobs.get(reviewId);
	}

	private drive() {
		while (this.active < this.config.concurrency && this.order.length > 0) {
			const reviewId = this.order.shift();
			if (!reviewId) break;
			const job = this.jobs.get(reviewId);
			if (!job) continue;
			this.active++;
			void this.run(job);
		}
	}

	private async run(job: ReviewJob) {
		const controller = new AbortController();
		const deadline = setTimeout(
			() => controller.abort(new Error("review timed out")),
			this.config.timeoutMs,
		);
		job.status = "running";
		job.startedAt = new Date().toISOString();
		job.progress = { phase: "collecting", batchesDone: 0, batchesTotal: 0 };
		try {
			const collected = await collectCode(job.request.codePath, {
				maxFiles: this.config.maxFiles,
				maxFileChars: this.config.maxFileChars,
				maxTotalChars: this.config.maxTotalChars,
			});
			job.stats = {
				files: collected.stats.files,
				chars: collected.stats.chars,
				batches: 0,
				secretFiles: collected.stats.secretFiles,
			};
			this.log(
				`[review ${job.reviewId}] collected files=${collected.stats.files} chars=${collected.stats.chars} secretFiles=${collected.stats.secretFiles}`,
			);

			const verdict = await runReview(this.config, {
				appName: job.request.appName,
				collected,
				signal: controller.signal,
				onProgress: (progress) => {
					job.progress = progress;
				},
			});

			job.result = verdict;
			job.status = "completed";
			job.finishedAt = new Date().toISOString();
			this.log(
				`[review ${job.reviewId}] completed verdict=${verdict.verdict} findings=${verdict.findings.length}`,
			);
			await this.notify(job, verdict);
		} catch (error) {
			job.status = "failed";
			job.error =
				error instanceof Error ? error.message : String(error ?? "unknown");
			job.finishedAt = new Date().toISOString();
			this.log(`[review ${job.reviewId}] failed: ${job.error}`);
		} finally {
			clearTimeout(deadline);
			this.active--;
			this.drive();
		}
	}

	private async notify(job: ReviewJob, verdict: Verdict) {
		const callback = job.request.callback;
		if (!callback?.url) return;
		try {
			const body = JSON.stringify({
				reviewId: job.reviewId,
				appName: job.request.appName,
				ref: job.request.ref,
				...verdict,
			});
			const response = await fetch(callback.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-agent-review-signature": signPayload(body, this.config.token),
					...(callback.headers ?? {}),
				},
				body,
			});
			if (!response.ok) {
				this.log(
					`[review ${job.reviewId}] callback failed: ${response.status}`,
				);
			}
		} catch (error) {
			this.log(
				`[review ${job.reviewId}] callback error: ${
					error instanceof Error ? error.message : error
				}`,
			);
		}
	}
}
