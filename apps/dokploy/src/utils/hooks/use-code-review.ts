import { useEffect, useState } from "react";
import { api } from "~/utils/api";

export interface ReviewProgress {
	label: string;
	percent?: number;
}

// Rows store JSON now; older rows may hold a plain label.
export const parseReviewProgress = (
	raw: string | null | undefined,
): ReviewProgress | null => {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as ReviewProgress;
		if (parsed && typeof parsed.label === "string") return parsed;
	} catch {
		return { label: raw };
	}
	return null;
};

const ACTIVE_STATUSES = new Set(["pending", "running"]);

/**
 * Shared source for the review state: one query, live polling while a review
 * runs, parsed progress and a ticking elapsed label. `running` is true only
 * while a review is actually executing — a merely pending row (created at
 * upload time) must never lock the deploy button.
 */
export const useCodeReview = (applicationId?: string | null) => {
	const query = api.application.getCodeReview.useQuery(
		{ applicationId: applicationId ?? "" },
		{
			enabled: !!applicationId,
			refetchInterval: (q) =>
				q.state.data?.status === "running" ? 3000 : false,
		},
	);
	const review = query.data ?? null;
	const running = review?.status === "running";
	const pending = review?.status === "pending";
	const progress = parseReviewProgress(review?.progress);

	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!running) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [running]);

	const elapsedSeconds =
		running && review?.createdAt
			? Math.max(0, Math.floor((now - Date.parse(review.createdAt)) / 1000))
			: 0;
	const elapsedLabel =
		elapsedSeconds >= 60
			? `${Math.floor(elapsedSeconds / 60)}m ${elapsedSeconds % 60}s`
			: `${elapsedSeconds}s`;

	return {
		review,
		running,
		pending,
		progress,
		elapsedLabel,
		refetch: query.refetch,
	};
};
