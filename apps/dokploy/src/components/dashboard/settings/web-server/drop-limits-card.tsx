import { ArchiveIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "~/components/ui/card";
import { api } from "~/utils/api";
import { UpdateDropLimits } from "./update-drop-limits";

export const DropLimitsCard = () => {
	const { data: settings } = api.settings.getWebServerSettings.useQuery();

	return (
		<Card className="h-full bg-sidebar p-1.5 sm:p-2.5 rounded-xl max-w-5xl mx-auto">
			<div className="rounded-xl bg-background shadow-md">
				<CardHeader>
					<CardTitle className="text-xl flex flex-row gap-2">
						<ArchiveIcon className="size-6 text-muted-foreground self-center" />
						Code upload limits
					</CardTitle>
					<CardDescription>
						Caps for zip uploads — applied to every new upload immediately, no
						restart needed.
					</CardDescription>
				</CardHeader>
				<CardContent className="px-3 sm:px-6 space-y-4 py-6 border-t">
					<div className="grid overflow-hidden rounded-lg border sm:grid-cols-2 lg:grid-cols-4">
						<div className="flex flex-col gap-1.5 border-b p-4 sm:border-r sm:border-b-0 lg:border-b-0">
							<span className="app-label">Max archive size</span>
							<span className="text-sm text-foreground">
								{settings?.dropMaxZipMb ?? 100} MB
							</span>
						</div>
						<div className="flex flex-col gap-1.5 border-b p-4 sm:border-r sm:border-b-0 lg:border-b-0 lg:border-r">
							<span className="app-label">Max single file</span>
							<span className="text-sm text-foreground">
								{settings?.dropMaxEntryMb ?? 100} MB
							</span>
						</div>
						<div className="flex flex-col gap-1.5 border-b p-4 sm:border-b-0 lg:border-b-0 lg:border-r">
							<span className="app-label">Max files</span>
							<span className="text-sm text-foreground">
								{(settings?.dropMaxFiles ?? 20_000).toLocaleString()}
							</span>
						</div>
						<div className="flex flex-col gap-1.5 p-4">
							<span className="app-label">Uploads / member / day</span>
							<span className="text-sm text-foreground">
								{settings?.dropMaxUploadsPerDay ?? 10}
							</span>
						</div>
					</div>
					<div className="flex justify-end">
						<UpdateDropLimits>
							<Button variant="outline" size="sm">
								Edit limits
							</Button>
						</UpdateDropLimits>
					</div>
				</CardContent>
			</div>
		</Card>
	);
};
