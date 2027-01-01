import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { AlertBlock } from "~/components/shared/alert-block";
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

const schema = z.object({
	dropMaxZipMb: z.coerce.number().int().min(1).max(16_384),
	dropMaxEntryMb: z.coerce.number().int().min(1).max(16_384),
	dropMaxFiles: z.coerce.number().int().min(1).max(200_000),
	dropMaxUploadsPerDay: z.coerce.number().int().min(1).max(100_000),
});

type Schema = z.infer<typeof schema>;

interface Props {
	children?: React.ReactNode;
}

export const UpdateDropLimits = ({ children }: Props) => {
	const [isOpen, setIsOpen] = useState(false);

	const { data, refetch } = api.settings.getWebServerSettings.useQuery();

	const { mutateAsync, isPending, error, isError } =
		api.settings.saveDropLimits.useMutation();

	const form = useForm({
		defaultValues: {
			dropMaxZipMb: data?.dropMaxZipMb ?? 100,
			dropMaxEntryMb: data?.dropMaxEntryMb ?? 100,
			dropMaxFiles: data?.dropMaxFiles ?? 20_000,
			dropMaxUploadsPerDay: data?.dropMaxUploadsPerDay ?? 10,
		},
		resolver: zodResolver(schema),
	});

	useEffect(() => {
		if (data && isOpen) {
			form.reset({
				dropMaxZipMb: data.dropMaxZipMb,
				dropMaxEntryMb: data.dropMaxEntryMb,
				dropMaxFiles: data.dropMaxFiles,
				dropMaxUploadsPerDay: data.dropMaxUploadsPerDay,
			});
		}
	}, [data, isOpen, form, form.reset]);

	const onSubmit = async (values: Schema) => {
		await mutateAsync(values)
			.then(() => {
				toast.success("Upload limits updated — applied immediately");
				refetch();
				setIsOpen(false);
			})
			.catch(() => {
				toast.error("Error saving the upload limits");
			});
	};

	return (
		<Dialog open={isOpen} onOpenChange={setIsOpen}>
			<DialogTrigger asChild>{children}</DialogTrigger>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>Code upload limits</DialogTitle>
					<DialogDescription>
						Caps for zip uploads through the code upload path. They apply to
						every new upload immediately — no restart needed.
					</DialogDescription>
				</DialogHeader>
				{isError && <AlertBlock type="error">{error?.message}</AlertBlock>}
				<Form {...form}>
					<form
						onSubmit={form.handleSubmit(onSubmit)}
						className="grid w-full gap-4"
					>
						<FormField
							control={form.control}
							name="dropMaxZipMb"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Max archive size (MB)</FormLabel>
									<FormControl>
										<Input
											type="number"
											placeholder="100"
											{...field}
											value={field.value as string}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="dropMaxEntryMb"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Max single file after extract (MB)</FormLabel>
									<FormControl>
										<Input
											type="number"
											placeholder="100"
											{...field}
											value={field.value as string}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="dropMaxFiles"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Max files per archive</FormLabel>
									<FormControl>
										<Input
											type="number"
											placeholder="20000"
											{...field}
											value={field.value as string}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="dropMaxUploadsPerDay"
							render={({ field }) => (
								<FormItem>
									<FormLabel>
										Uploads per member per day (owners and admins: unlimited)
									</FormLabel>
									<FormControl>
										<Input
											type="number"
											placeholder="10"
											{...field}
											value={field.value as string}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<p className="text-xs text-muted-foreground">
							Archives that decompress to far more than their compressed size
							are always rejected as zip bombs, regardless of these limits.
						</p>
						<DialogFooter>
							<Button isLoading={isPending} type="submit">
								Save
							</Button>
						</DialogFooter>
					</form>
				</Form>
			</DialogContent>
		</Dialog>
	);
};
