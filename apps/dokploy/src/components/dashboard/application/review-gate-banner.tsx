import { Loader2, ShieldAlert } from "lucide-react";
import { Progress } from "~/components/ui/progress";
import { useCodeReview } from "~/utils/hooks/use-code-review";

// Rendered on every tab of the application panel so a running review is
// visible without opening the Upload section.
export const ReviewGateBanner = ({
	applicationId,
}: {
	applicationId?: string | null;
}) => {
	const { review, running, pending, progress, elapsedLabel } = useCodeReview(
		applicationId ?? null,
	);
	if (!review) return null;

	if (running) {
		return (
			<div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/5 px-4 py-3">
				<div className="flex items-center gap-2 text-sm font-medium">
					<Loader2 className="size-4 animate-spin text-amber-500" />
					Code review in progress
					{progress?.percent !== undefined && (
						<span className="tabular-nums text-muted-foreground">
							{progress.percent}%
						</span>
					)}
				</div>
				<Progress value={progress?.percent ?? 3} className="h-1.5" />
				<p className="text-xs text-muted-foreground">
					{progress?.label ?? "Starting the review agent…"} · {elapsedLabel}{" "}
					elapsed — the deploy starts automatically when the review approves.
				</p>
			</div>
		);
	}

	if (pending) {
		return (
			<div className="rounded-lg border border-border bg-muted/30 px-4 py-3">
				<p className="text-sm text-muted-foreground">
					Uploaded code is ready — pressing Deploy starts the code review, locks
					the buttons, and deploys automatically when the review approves.
				</p>
			</div>
		);
	}

	if (review.status === "rejected") {
		const findings = Array.isArray(review.findings) ? review.findings : [];
		return (
			<div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-4 py-3">
				<ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
				<p className="text-sm">
					Code review rejected
					{findings.length > 0 ? ` — ${findings.length} finding(s)` : ""}. Fix
					the issues listed in the Upload tab, then upload a new zip.
				</p>
			</div>
		);
	}

	return null;
};
