"use client";

import { Gauge, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "~/components/ui/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "~/components/ui/select";
import { api } from "~/utils/api";
import {
	HandleResourceProfile,
	type ResourceProfileDraft,
} from "./handle-resource-profile";
import { formatCpu, formatMemory } from "./units";

const SERVICE_LABELS: Record<string, string> = {
	application: "Apps",
	compose: "Compose",
	postgres: "PostgreSQL",
	mysql: "MySQL",
	mariadb: "MariaDB",
	mongo: "Mongo",
	redis: "Redis",
	libsql: "LibSQL",
};

type ProfileLimits = Record<
	string,
	Partial<Record<string, string | null>> | undefined
>;

const summarize = (limits: ProfileLimits) => {
	const parts = Object.entries(limits ?? {})
		.filter(([, fields]) =>
			Object.values(fields ?? {}).some((value) => !!value),
		)
		.map(([type, fields]) => {
			const caps = [
				fields?.memoryLimit && `Mem ${formatMemory(fields.memoryLimit)}`,
				fields?.cpuLimit && `CPU ${formatCpu(fields.cpuLimit)}`,
			]
				.filter(Boolean)
				.join(" · ");
			return `${SERVICE_LABELS[type] ?? type}: ${caps}`;
		});
	return parts.length > 0 ? parts.join("  ·  ") : "No limits configured";
};

export const ResourceLimitsSection = () => {
	const utils = api.useUtils();
	const { data: profiles, isPending } = api.resourceLimitProfile.all.useQuery();
	const { data: serversData } = api.resourceLimitProfile.servers.useQuery();
	const { mutateAsync: removeProfile } =
		api.resourceLimitProfile.remove.useMutation();
	const { mutateAsync: assignProfile } =
		api.resourceLimitProfile.assign.useMutation();

	const [editing, setEditing] = useState<ResourceProfileDraft | "new" | null>(
		null,
	);
	const [deleting, setDeleting] = useState<{
		resourceLimitProfileId: string;
		name: string;
	} | null>(null);

	const confirmDelete = async () => {
		if (!deleting) return;
		await removeProfile({
			resourceLimitProfileId: deleting.resourceLimitProfileId,
		})
			.then(async () => {
				toast.success("Profile removed");
				setDeleting(null);
				await utils.resourceLimitProfile.all.invalidate();
				await utils.resourceLimitProfile.servers.invalidate();
			})
			.catch((error) => {
				toast.error(error?.message || "Failed to remove profile");
			});
	};

	const assign = async (serverId: string | null, profileId: string) => {
		await assignProfile({
			serverId,
			resourceLimitProfileId: profileId === "none" ? null : profileId,
		})
			.then(async () => {
				toast.success("Profile assigned");
				await utils.resourceLimitProfile.all.invalidate();
				await utils.resourceLimitProfile.servers.invalidate();
			})
			.catch((error) => {
				toast.error(error?.message || "Failed to assign profile");
			});
	};

	const profileOptions = (current: string | null) => (
		<SelectContent>
			<SelectItem value="none">No profile</SelectItem>
			{(profiles ?? []).map((profile) => (
				<SelectItem
					key={profile.resourceLimitProfileId}
					value={profile.resourceLimitProfileId}
				>
					{profile.name}
				</SelectItem>
			))}
			{current &&
				!(profiles ?? []).some(
					(profile) => profile.resourceLimitProfileId === current,
				) && <SelectItem value={current}>{current.slice(0, 8)}…</SelectItem>}
		</SelectContent>
	);

	return (
		<div className="flex flex-col gap-6">
			<Card className="bg-background">
				<CardHeader className="flex flex-row items-center justify-between">
					<div className="flex flex-col gap-1.5">
						<CardTitle className="text-xl">Resource profiles</CardTitle>
						<CardDescription>
							Cap CPU and memory for services running on the servers the profile
							is assigned to.
						</CardDescription>
					</div>
					<Button size="sm" onClick={() => setEditing("new")}>
						<Plus className="size-4" />
						Create profile
					</Button>
				</CardHeader>
				<CardContent className="flex flex-col gap-3">
					{isPending && (
						<div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
							<Loader2 className="size-4 animate-spin" />
							Loading profiles…
						</div>
					)}
					{!isPending && (profiles ?? []).length === 0 && (
						<div className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">
							No profiles yet. Create one to cap resources per server.
						</div>
					)}
					{(profiles ?? []).map((profile) => (
						<div
							key={profile.resourceLimitProfileId}
							className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
						>
							<div className="flex min-w-0 flex-col gap-1">
								<div className="flex items-center gap-2">
									<Gauge className="size-4 text-muted-foreground" />
									<span className="font-medium">{profile.name}</span>
									<Badge variant="secondary">
										{profile.serverCount}{" "}
										{profile.serverCount === 1 ? "server" : "servers"}
									</Badge>
								</div>
								<span className="truncate text-xs text-muted-foreground">
									{summarize(profile.limits as ProfileLimits)}
								</span>
							</div>
							<div className="flex items-center gap-1">
								<Button
									variant="ghost"
									size="icon"
									onClick={() =>
										setEditing({
											resourceLimitProfileId: profile.resourceLimitProfileId,
											name: profile.name,
											limits: (profile.limits ??
												{}) as ResourceProfileDraft["limits"],
										})
									}
								>
									<Pencil className="size-4" />
								</Button>
								<Button
									variant="ghost"
									size="icon"
									className="text-destructive hover:text-destructive"
									onClick={() =>
										setDeleting({
											resourceLimitProfileId: profile.resourceLimitProfileId,
											name: profile.name,
										})
									}
								>
									<Trash2 className="size-4" />
								</Button>
							</div>
						</div>
					))}
				</CardContent>
			</Card>

			<Card className="bg-background">
				<CardHeader>
					<CardTitle className="text-xl">Assignments</CardTitle>
					<CardDescription>
						Choose which profile applies to each server.
					</CardDescription>
				</CardHeader>
				<CardContent className="flex flex-col gap-3">
					{(serversData?.showLocalServer ?? true) && (
						<div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3">
							<span className="text-sm font-medium">Local server</span>
							<Select
								value={serversData?.localResourceLimitProfileId ?? "none"}
								onValueChange={(value) => assign(null, value)}
							>
								<SelectTrigger className="w-56">
									<SelectValue placeholder="Select profile" />
								</SelectTrigger>
								{profileOptions(
									serversData?.localResourceLimitProfileId ?? null,
								)}
							</Select>
						</div>
					)}
					{(serversData?.servers ?? []).map((server) => (
						<div
							key={server.serverId}
							className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
						>
							<div className="flex flex-col">
								<span className="text-sm font-medium">{server.name}</span>
								<span className="text-xs text-muted-foreground">
									{server.ipAddress}
								</span>
							</div>
							<Select
								value={server.resourceLimitProfileId ?? "none"}
								onValueChange={(value) => assign(server.serverId, value)}
							>
								<SelectTrigger className="w-56">
									<SelectValue placeholder="Select profile" />
								</SelectTrigger>
								{profileOptions(server.resourceLimitProfileId ?? null)}
							</Select>
						</div>
					))}
					{serversData && serversData.servers.length === 0 && (
						<p className="text-xs text-muted-foreground">
							No remote servers connected.
						</p>
					)}
				</CardContent>
			</Card>

			<HandleResourceProfile
				open={editing !== null}
				onOpenChange={(open) => {
					if (!open) setEditing(null);
				}}
				profile={editing === "new" ? null : editing}
			/>

			<AlertDialog
				open={deleting !== null}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							Delete profile "{deleting?.name}"?
						</AlertDialogTitle>
						<AlertDialogDescription>
							Services keep their current limits, but the profile stops capping
							new deployments on its servers.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={confirmDelete}>
							Delete
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
};
