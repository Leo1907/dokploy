"use client";

import { Gauge } from "lucide-react";
import { api } from "~/utils/api";
import { formatCpu, formatMemory } from "./units";

export type ResourceLimitServiceType =
	| "application"
	| "compose"
	| "postgres"
	| "mysql"
	| "mariadb"
	| "mongo"
	| "redis"
	| "libsql";

export const useResourceProfile = (
	id: string,
	type: ResourceLimitServiceType,
) =>
	api.resourceLimitProfile.forService.useQuery({ id, type }, { enabled: !!id });

interface ResourceProfileNoticeProps {
	id: string;
	type: ResourceLimitServiceType;
}

export const ResourceProfileNotice = ({
	id,
	type,
}: ResourceProfileNoticeProps) => {
	const { data: profile } = useResourceProfile(id, type);
	if (!profile) return null;

	const source = profile.resourceLimitsOverride
		? "Limits set by an administrator"
		: profile.profileName
			? `Resource profile "${profile.profileName}"`
			: null;
	if (!source) return null;

	const caps = [
		profile.limits?.memoryLimit &&
			`Memory ${formatMemory(profile.limits.memoryLimit)}`,
		profile.limits?.cpuLimit && `CPU ${formatCpu(profile.limits.cpuLimit)}`,
	]
		.filter(Boolean)
		.join(" · ");

	return (
		<div className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
			<Gauge className="size-3.5 shrink-0" />
			<span>
				{caps ? `${source} — ${caps}` : source}
				{profile.resourceLimitsOverride && !profile.canOverride
					? " (locked)"
					: ""}
			</span>
		</div>
	);
};
