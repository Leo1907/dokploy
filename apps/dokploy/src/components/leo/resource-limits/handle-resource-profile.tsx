"use client";

import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { Button } from "~/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "~/components/ui/dialog";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
} from "~/components/ui/form";
import { Input } from "~/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { MB, NANO_CPU, UnitInput } from "~/components/ui/unit-input";
import { api } from "~/utils/api";

const SERVICE_TYPES = [
	{ value: "application", label: "App" },
	{ value: "compose", label: "Compose" },
	{ value: "postgres", label: "PostgreSQL" },
	{ value: "mysql", label: "MySQL" },
	{ value: "mariadb", label: "MariaDB" },
	{ value: "mongo", label: "Mongo" },
	{ value: "redis", label: "Redis" },
	{ value: "libsql", label: "LibSQL" },
] as const;

const emptyFields = {
	memoryLimit: "",
	memoryReservation: "",
	cpuLimit: "",
	cpuReservation: "",
};

const formSchema = z.object({
	name: z.string().min(1, "Name is required"),
	limits: z.record(
		z.string(),
		z.object({
			memoryLimit: z.string(),
			memoryReservation: z.string(),
			cpuLimit: z.string(),
			cpuReservation: z.string(),
		}),
	),
});

type FormValues = z.infer<typeof formSchema>;

export interface ResourceProfileDraft {
	resourceLimitProfileId?: string;
	name: string;
	limits: Record<
		string,
		Partial<
			Record<
				"memoryLimit" | "memoryReservation" | "cpuLimit" | "cpuReservation",
				string | null
			>
		>
	>;
}

interface HandleResourceProfileProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	profile: ResourceProfileDraft | null;
}

export const HandleResourceProfile = ({
	open,
	onOpenChange,
	profile,
}: HandleResourceProfileProps) => {
	const utils = api.useUtils();
	const { mutateAsync: createProfile, isPending: isCreating } =
		api.resourceLimitProfile.create.useMutation();
	const { mutateAsync: updateProfile, isPending: isUpdating } =
		api.resourceLimitProfile.update.useMutation();

	const form = useForm<FormValues>({
		defaultValues: {
			name: "",
			limits: Object.fromEntries(
				SERVICE_TYPES.map((type) => [type.value, { ...emptyFields }]),
			),
		},
		resolver: zodResolver(formSchema),
	});

	useEffect(() => {
		if (!open) return;
		form.reset({
			name: profile?.name ?? "",
			limits: Object.fromEntries(
				SERVICE_TYPES.map((type) => [
					type.value,
					{
						memoryLimit: profile?.limits?.[type.value]?.memoryLimit ?? "",
						memoryReservation:
							profile?.limits?.[type.value]?.memoryReservation ?? "",
						cpuLimit: profile?.limits?.[type.value]?.cpuLimit ?? "",
						cpuReservation: profile?.limits?.[type.value]?.cpuReservation ?? "",
					},
				]),
			),
		});
	}, [open, profile, form]);

	const isSaving = isCreating || isUpdating;

	const onSubmit = async (values: FormValues) => {
		const limits: Record<string, Record<string, string | null>> = {};
		for (const type of SERVICE_TYPES) {
			const fields = values.limits[type.value] ?? emptyFields;
			if (!Object.values(fields).some((value) => value !== "")) continue;
			limits[type.value] = {
				memoryLimit: fields.memoryLimit || null,
				memoryReservation: fields.memoryReservation || null,
				cpuLimit: fields.cpuLimit || null,
				cpuReservation: fields.cpuReservation || null,
			};
		}

		try {
			if (profile?.resourceLimitProfileId) {
				await updateProfile({
					resourceLimitProfileId: profile.resourceLimitProfileId,
					name: values.name,
					limits,
				});
				toast.success("Profile updated");
			} else {
				await createProfile({ name: values.name, limits });
				toast.success("Profile created");
			}
			await utils.resourceLimitProfile.all.invalidate();
			await utils.resourceLimitProfile.servers.invalidate();
			onOpenChange(false);
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : "Failed to save profile",
			);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>
						{profile?.resourceLimitProfileId
							? "Edit resource profile"
							: "New resource profile"}
					</DialogTitle>
					<DialogDescription>
						Caps per service type. Services may set lower limits; the profile
						caps anything above.
					</DialogDescription>
				</DialogHeader>

				<Form {...form}>
					<form
						id="handle-resource-profile"
						onSubmit={form.handleSubmit(onSubmit)}
						className="flex flex-col gap-4"
					>
						<FormField
							control={form.control}
							name="name"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Name</FormLabel>
									<FormControl>
										<Input
											placeholder="Production servers"
											{...field}
											value={field.value ?? ""}
										/>
									</FormControl>
								</FormItem>
							)}
						/>

						<Tabs defaultValue="application">
							<TabsList className="flex h-auto flex-wrap">
								{SERVICE_TYPES.map((type) => (
									<TabsTrigger key={type.value} value={type.value}>
										{type.label}
									</TabsTrigger>
								))}
							</TabsList>
							{SERVICE_TYPES.map((type) => (
								<TabsContent
									key={type.value}
									value={type.value}
									className="mt-4 grid grid-cols-2 gap-3"
								>
									<FormField
										control={form.control}
										name={`limits.${type.value}.memoryLimit`}
										render={({ field }) => (
											<FormItem>
												<FormLabel>Memory limit</FormLabel>
												<FormControl>
													<UnitInput
														value={field.value}
														onChange={field.onChange}
														unit="MB"
														factor={MB}
														step={256}
														placeholder="No limit"
													/>
												</FormControl>
											</FormItem>
										)}
									/>
									<FormField
										control={form.control}
										name={`limits.${type.value}.memoryReservation`}
										render={({ field }) => (
											<FormItem>
												<FormLabel>Memory reservation</FormLabel>
												<FormControl>
													<UnitInput
														value={field.value}
														onChange={field.onChange}
														unit="MB"
														factor={MB}
														step={256}
														placeholder="None"
													/>
												</FormControl>
											</FormItem>
										)}
									/>
									<FormField
										control={form.control}
										name={`limits.${type.value}.cpuLimit`}
										render={({ field }) => (
											<FormItem>
												<FormLabel>CPU limit</FormLabel>
												<FormControl>
													<UnitInput
														value={field.value}
														onChange={field.onChange}
														unit="CPU"
														factor={NANO_CPU}
														step={0.25}
														placeholder="No limit"
													/>
												</FormControl>
											</FormItem>
										)}
									/>
									<FormField
										control={form.control}
										name={`limits.${type.value}.cpuReservation`}
										render={({ field }) => (
											<FormItem>
												<FormLabel>CPU reservation</FormLabel>
												<FormControl>
													<UnitInput
														value={field.value}
														onChange={field.onChange}
														unit="CPU"
														factor={NANO_CPU}
														step={0.25}
														placeholder="None"
													/>
												</FormControl>
											</FormItem>
										)}
									/>
								</TabsContent>
							))}
						</Tabs>

						<DialogFooter>
							<Button isLoading={isSaving} type="submit" size="sm">
								Save
							</Button>
						</DialogFooter>
					</form>
				</Form>
			</DialogContent>
		</Dialog>
	);
};
