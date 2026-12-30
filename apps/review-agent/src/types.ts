export type Severity = "blocker" | "should_fix" | "nit";

export interface Finding {
	file: string;
	/** 1-based line, 0 when the finding spans the whole file. */
	line: number;
	severity: Severity;
	category: string;
	message: string;
	smallestFix: string;
}

export interface Verdict {
	verdict: "approve" | "reject";
	summary: string;
	findings: Finding[];
	checkedClean: string[];
}

export interface CallbackTarget {
	url: string;
	headers?: Record<string, string>;
}

export interface ReviewRequest {
	appName: string;
	codePath: string;
	/** Opaque caller reference, echoed back in the callback payload. */
	ref?: string;
	callback?: CallbackTarget;
}

export type ReviewStatus = "queued" | "running" | "completed" | "failed";

export type ReviewPhase = "collecting" | "reviewing" | "reducing";

export interface ReviewProgress {
	phase: ReviewPhase;
	batchesDone: number;
	batchesTotal: number;
}

export interface ReviewStats {
	files: number;
	chars: number;
	batches: number;
	secretFiles: number;
}

export interface ReviewJob {
	reviewId: string;
	request: ReviewRequest;
	status: ReviewStatus;
	createdAt: string;
	startedAt?: string;
	finishedAt?: string;
	stats?: ReviewStats;
	progress?: ReviewProgress;
	result?: Verdict;
	error?: string;
}
