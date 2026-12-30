"use client";

import { Loader2, LogIn } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "~/components/ui/card";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import { authClient } from "~/lib/auth-client";
import { api } from "~/utils/api";

interface SignInWithSSOProps {
	enforce?: boolean;
	children?: (openSSO: () => void) => React.ReactNode;
}

export function SignInWithSSO({ enforce, children }: SignInWithSSOProps) {
	const { data: providers, isPending } = api.sso.listPublicProviders.useQuery();

	const signInWith = (providerId: string) => {
		void authClient.signIn
			.sso({ providerId, callbackURL: "/" })
			.then(({ error }) => {
				if (error) {
					toast.error(error.message || "SSO sign-in failed");
				}
			});
	};

	const openSSO = () => {
		const provider = providers?.[0];
		if (!provider) {
			toast.error("No SSO provider is configured");
			return;
		}
		signInWith(provider.providerId);
	};

	const button = (
		<Button
			variant="outline"
			className="w-full"
			type="button"
			onClick={openSSO}
		>
			<LogIn className="size-[18px]" />
			Sign in with SSO
		</Button>
	);

	if (enforce) {
		return (
			<div className="flex min-h-[60vh] items-center justify-center">
				<Card className="w-full max-w-sm">
					<CardHeader className="text-center">
						<CardTitle>Single sign-on required</CardTitle>
						<CardDescription>
							This instance only accepts sign-in through your organization's
							identity provider.
						</CardDescription>
					</CardHeader>
					<CardContent>
						{isPending ? (
							<div className="flex justify-center">
								<Loader2 className="size-5 animate-spin text-muted-foreground" />
							</div>
						) : providers && providers.length > 1 ? (
							<div className="flex flex-col gap-2">
								{providers.map((provider) => (
									<Button
										key={provider.providerId}
										variant="outline"
										className="w-full"
										type="button"
										onClick={() => signInWith(provider.providerId)}
									>
										<LogIn className="size-4" />
										{provider.domain || provider.providerId}
									</Button>
								))}
							</div>
						) : (
							button
						)}
					</CardContent>
				</Card>
			</div>
		);
	}

	if (isPending || !providers || providers.length === 0) {
		return null;
	}

	if (providers.length > 1) {
		return (
			<Dialog>
				<DialogTrigger asChild>{button}</DialogTrigger>
				<DialogContent className="sm:max-w-sm">
					<DialogHeader>
						<DialogTitle>Choose an identity provider</DialogTitle>
					</DialogHeader>
					<div className="flex flex-col gap-2">
						{providers.map((provider) => (
							<Button
								key={provider.providerId}
								variant="outline"
								className="w-full"
								type="button"
								onClick={() => signInWith(provider.providerId)}
							>
								<LogIn className="size-4" />
								{provider.domain || provider.providerId}
							</Button>
						))}
					</div>
				</DialogContent>
			</Dialog>
		);
	}

	return <>{children?.(openSSO)}</>;
}
