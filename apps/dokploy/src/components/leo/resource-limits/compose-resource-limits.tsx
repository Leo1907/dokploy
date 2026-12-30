"use client";

import { Gauge } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import { Label } from "~/components/ui/label";
import { Switch } from "~/components/ui/switch";
import { MB, NANO_CPU, UnitInput } from "~/components/ui/unit-input";
import { api } from "~/utils/api";
import { formatCpu, formatMemory } from "./units";

interface ComposeResourceLimitsProps {
	composeId: string;
}

export const ComposeResourceLimits = ({
	composeId,
}: ComposeResourceLimitsProps) => {
	const [open, setOpen] = useState(false);
	const { data: profile, isPending } =
		api.resourceLimitProfile.forService.useQuery(
			{ id: composeId, type: "compose" },
			{ enabled: !!composeId },
		);
	const utils = api.useUtils();
	const { mutateAsync: setOverride, isPending: isSaving } =
		api.resourceLimitProfile.setOverride.useMutation();

	const [enabled, setEnabled] = useState(false);
	const [memoryLimit, setMemoryLimit] = useState("");
	const [cpuLimit, setCpuLimit] = useState("");

	useEffect(() => {
		if (profile) {
			setEnabled(profile.resourceLimitsOverride);
			setMemoryLimit(profile.overrideMemoryLimit ?? "");
			setCpuLimit(profile.overrideCpuLimit ?? "");
		}
	}, [profile]);

	const currentSource = profile?.resourceLimitsOverride
		? "Administrator override"
		: profile?.profileName
			? `Profile "${profile.profileName}"`
			: "No limits";

	const currentCaps = [
		profile?.limits?.memoryLimit &&
			`Memory ${formatMemory(profile.limits.memoryLimit)}`,
		profile?.limits?.cpuLimit && `CPU ${formatCpu(profile.limits.cpuLimit)}`,
	]
		.filter(Boolean)
		.join(" · ");

	const save = async () => {
		await setOverride({
			id: composeId,
			type: "compose",
			enabled,
			memoryLimit: memoryLimit || null,
			cpuLimit: cpuLimit || null,
		})
			.then(async () => {
				toast.success("Resource limits updated");
				setOpen(false);
				await utils.resourceLimitProfile.forService.invalidate({
					id: composeId,
					type: "compose",
				});
			})
			.catch((error) => {
				toast.error(error?.message || "Failed to update resource limits");
			});
	};

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger asChild>
				<Button variant="outline" size="sm">
					<Gauge className="size-4" />
					Resource limits
				</Button>
			</DialogTrigger>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>Compose resource limits</DialogTitle>
					<DialogDescription>
						{currentCaps ? `${currentSource} — ${currentCaps}` : currentSource}
					</DialogDescription>
				</DialogHeader>

				{isPending ? (
					<div className="py-6 text-center text-sm text-muted-foreground">
						Loading…
					</div>
				) : (
					<div className="flex flex-col gap-4">
						<div className="flex items-center justify-between gap-4">
							<div className="flex flex-col gap-1">
								<Label htmlFor="override-enabled">
									Override profile limits
								</Label>
								<p className="text-xs text-muted-foreground">
									Apply limits directly to this compose, ignoring the server's
									resource profile. Custom compose commands are blocked while
									limits apply.
								</p>
							</div>
							<Switch
								id="override-enabled"
								checked={enabled}
								onCheckedChange={setEnabled}
							/>
						</div>

						{enabled && (
							<div className="grid grid-cols-2 gap-3">
								<div className="flex flex-col gap-1.5">
									<Label>Memory limit</Label>
									<UnitInput
										value={memoryLimit}
										onChange={setMemoryLimit}
										unit="MB"
										factor={MB}
										step={256}
										placeholder="No limit"
									/>
								</div>
								<div className="flex flex-col gap-1.5">
									<Label>CPU limit</Label>
									<UnitInput
										value={cpuLimit}
										onChange={setCpuLimit}
										unit="CPU"
										factor={NANO_CPU}
										step={0.25}
										placeholder="No limit"
									/>
								</div>
							</div>
						)}
					</div>
				)}

				<DialogFooter>
					<Button
						isLoading={isSaving}
						onClick={save}
						size="sm"
						disabled={isPending}
					>
						Save
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
};
