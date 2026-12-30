import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import {
	FileArchive,
	Loader2,
	ShieldAlert,
	ShieldCheck,
	ShieldQuestion,
	TrashIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Dropzone } from "~/components/ui/dropzone";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "~/components/ui/form";
import { Input } from "~/components/ui/input";
import { api } from "~/utils/api";
import { type UploadFile, uploadFileSchema } from "~/utils/schema";

interface Props {
	applicationId: string;
}

const StatusBadge = ({ status }: { status: string | null | undefined }) => {
	if (status === "approved") {
		return (
			<span className="flex items-center gap-1.5 text-sm font-medium text-emerald-600">
				<ShieldCheck className="size-4" /> Approved
			</span>
		);
	}
	if (status === "rejected") {
		return (
			<span className="flex items-center gap-1.5 text-sm font-medium text-red-500">
				<ShieldAlert className="size-4" /> Rejected
			</span>
		);
	}
	if (status === "running") {
		return (
			<span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
				<ShieldQuestion className="size-4 animate-pulse" /> Reviewing…
			</span>
		);
	}
	return (
		<span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
			<ShieldQuestion className="size-4" /> Pending review
		</span>
	);
};

export const SaveDragNDrop = ({ applicationId }: Props) => {
	const { data, refetch } = api.application.one.useQuery({ applicationId });

	const { mutateAsync, isPending } =
		api.application.dropDeployment.useMutation();

	const reviewQuery = api.application.getCodeReview.useQuery(
		{ applicationId },
		{
			refetchInterval: (query) =>
				query.state.data?.status === "running" ||
				query.state.data?.status === "pending"
					? 3000
					: false,
		},
	);

	const form = useForm({
		defaultValues: { dropBuildPath: "" },
		resolver: zodResolver(uploadFileSchema),
	});

	useEffect(() => {
		if (data) {
			form.reset({
				dropBuildPath: data.dropBuildPath || "",
			});
		}
	}, [data, form, form.reset, form.formState.isSubmitSuccessful]);
	const zip = form.watch("zip");

	const onSubmit = async (values: UploadFile) => {
		const formData = new FormData();

		formData.append("zip", values.zip);
		formData.append("applicationId", applicationId);
		if (values.dropBuildPath) {
			formData.append("dropBuildPath", values.dropBuildPath);
		}

		await mutateAsync(formData)
			.then(async () => {
				toast.success(
					"Code uploaded — deploying will review and start automatically",
				);
				await refetch();
				await reviewQuery.refetch();
			})
			.catch(() => {
				toast.error("Error uploading the code");
			});
	};

	const review = reviewQuery.data;
	const findings = Array.isArray(review?.findings) ? review.findings : [];
	const reviewActive =
		review?.status === "pending" || review?.status === "running";

	// Ticks once per second while a review runs so the elapsed time stays live.
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!reviewActive) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [reviewActive]);

	const elapsedSeconds =
		reviewActive && review?.createdAt
			? Math.max(0, Math.floor((now - Date.parse(review.createdAt)) / 1000))
			: 0;
	const elapsedLabel =
		elapsedSeconds >= 60
			? `${Math.floor(elapsedSeconds / 60)}m ${elapsedSeconds % 60}s`
			: `${elapsedSeconds}s`;

	return (
		<Form {...form}>
			<form
				onSubmit={form.handleSubmit(onSubmit)}
				className="flex flex-col gap-4"
			>
				<div className="grid md:grid-cols-2 gap-4 ">
					<div className="md:col-span-2 space-y-4">
						<FormField
							control={form.control}
							name="dropBuildPath"
							render={({ field }) => (
								<FormItem className="w-full ">
									<FormLabel>Build path</FormLabel>
									<FormControl>
										<Input {...field} placeholder="/" />
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="zip"
							render={({ field }) => (
								<FormItem className="w-full ">
									<FormLabel>Zip file</FormLabel>
									<FormControl>
										<Dropzone
											ref={field.ref}
											name={field.name}
											onBlur={field.onBlur}
											dropMessage="Drop a .zip or click to browse"
											hint="The archive is extracted, reviewed, then built like a repository"
											accept=".zip"
											onChange={(e) => {
												if (e instanceof FileList) {
													field.onChange(e[0]);
												} else {
													field.onChange(e);
												}
											}}
										/>
									</FormControl>
									<FormMessage />
									{zip instanceof File && (
										<div className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
											<FileArchive className="size-4 shrink-0 text-muted-foreground" />
											<span className="min-w-0 flex-1 truncate text-sm">
												{zip.name}
											</span>
											<span className="text-xs text-muted-foreground tabular-nums">
												{(zip.size / 1024 / 1024).toFixed(1)} MB
											</span>
											<Button
												type="button"
												variant="ghost"
												size="icon-sm"
												className="text-muted-foreground"
												aria-label="Remove file"
												onClick={() => field.onChange(null)}
											>
												<TrashIcon className="size-3.5" />
											</Button>
										</div>
									)}
								</FormItem>
							)}
						/>
					</div>
				</div>

				<div className="flex flex-row justify-end">
					<Button
						type="submit"
						className="w-fit"
						isLoading={isPending}
						disabled={!zip || isPending || reviewActive}
						title={
							reviewActive
								? "Upload is locked while the code review runs"
								: undefined
						}
					>
						Upload
					</Button>
				</div>
				{reviewActive && (
					<p className="text-xs text-muted-foreground">
						Upload is locked while the review runs — it unlocks on its own when
						the review finishes.
					</p>
				)}

				<div className="rounded-lg border p-4 space-y-3">
					<StatusBadge status={review?.status} />

					{review?.status === "running" && (
						<p className="flex items-center gap-2 text-sm">
							<Loader2 className="size-4 animate-spin text-muted-foreground" />
							<span>{review.progress || "Review agent is starting…"}</span>
							<span className="text-xs text-muted-foreground tabular-nums">
								· {elapsedLabel} elapsed
							</span>
						</p>
					)}

					<p className="text-xs text-muted-foreground">
						Build tool:{" "}
						{data?.buildType === "static"
							? "Static — no build step"
							: data?.buildType === "dockerfile"
								? "Dockerfile (docker build)"
								: `${data?.buildType} — switches to Dockerfile automatically on upload`}
					</p>

					<p className="text-xs text-muted-foreground">
						Deploying runs the code review automatically — when it approves, the
						deploy starts by itself.
					</p>

					{review?.summary && (
						<p className="text-sm text-muted-foreground">{review.summary}</p>
					)}

					{review?.status === "approved" && (
						<p className="text-sm text-emerald-600">
							Approved — the deploy was queued automatically and shows up in the
							Deployments tab.
						</p>
					)}

					{review?.status === "rejected" && (
						<p className="text-sm text-red-500">
							Fix the findings below and upload a new zip — deploy unlocks
							automatically.
						</p>
					)}

					{review?.status === "error" && (
						<p className="text-sm text-amber-500">
							The review failed — upload and deploy are unlocked, try again.
						</p>
					)}

					{review?.status === "rejected" && findings.length > 0 && (
						<ul className="space-y-1.5">
							{findings.map((finding, index) => (
								<li
									key={`${finding.file}-${finding.rule}-${index}`}
									className="text-sm leading-5"
								>
									<span
										className={
											finding.severity === "critical"
												? "font-medium text-red-500"
												: "font-medium text-amber-500"
										}
									>
										{finding.severity}
									</span>{" "}
									<span className="font-mono text-xs">{finding.file}</span> —{" "}
									{finding.reason}
								</li>
							))}
						</ul>
					)}
				</div>
			</form>
		</Form>
	);
};
