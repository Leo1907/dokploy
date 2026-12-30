"use client";

import { KeyRound, Loader2, Plus, ShieldAlert, Trash2 } from "lucide-react";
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
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { api } from "~/utils/api";

const registerSchema = {
	providerId: (value: string) => value.trim().length > 0,
	issuer: (value: string) => value.trim().length > 0,
	clientId: (value: string) => value.trim().length > 0,
	clientSecret: (value: string) => value.trim().length > 0,
};

const WANEK_DEFAULTS = {
	issuer: "https://w1.wanek.com",
	scopes: "openid profile email",
	tokenAuth: "client_secret_post",
};

export function SSOSettings() {
	const utils = api.useUtils();
	const { data: providers, isPending } = api.sso.list.useQuery();
	const { data: enforceSSO } = api.sso.enforceSSO.useQuery();
	const { mutateAsync: registerProvider, isPending: isRegistering } =
		api.sso.register.useMutation();
	const { mutateAsync: deleteProvider, isPending: isDeleting } =
		api.sso.deleteProvider.useMutation();
	const { mutateAsync: setEnforceSSO, isPending: isTogglingEnforce } =
		api.sso.setEnforceSSO.useMutation();

	const [open, setOpen] = useState(false);
	const [providerId, setProviderId] = useState("wanek");
	const [issuer, setIssuer] = useState(WANEK_DEFAULTS.issuer);
	const [clientId, setClientId] = useState("");
	const [clientSecret, setClientSecret] = useState("");
	const [domains, setDomains] = useState("wanek.com");
	const [scopes, setScopes] = useState(WANEK_DEFAULTS.scopes);
	const [tokenAuth, setTokenAuth] = useState(WANEK_DEFAULTS.tokenAuth);
	const [deleting, setDeleting] = useState<string | null>(null);

	const invalidateAll = async () => {
		await utils.sso.list.invalidate();
		await utils.sso.listPublicProviders.invalidate();
		await utils.sso.showSignInWithSSO.invalidate();
	};

	const save = async () => {
		if (
			!registerSchema.providerId(providerId) ||
			!registerSchema.issuer(issuer) ||
			!registerSchema.clientId(clientId) ||
			!registerSchema.clientSecret(clientSecret)
		) {
			toast.error("Provider id, issuer, client id and secret are required");
			return;
		}
		const discoveryEndpoint = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
		await registerProvider({
			providerId: providerId.trim(),
			issuer: issuer.trim(),
			domains: domains
				.split(",")
				.map((domain) => domain.trim())
				.filter(Boolean),
			oidcConfig: {
				clientId: clientId.trim(),
				clientSecret: clientSecret.trim(),
				discoveryEndpoint,
				scopes: scopes
					.split(" ")
					.map((scope) => scope.trim())
					.filter(Boolean),
				pkce: true,
				tokenEndpointAuthentication: tokenAuth as
					| "client_secret_post"
					| "client_secret_basic",
			},
		})
			.then(async () => {
				toast.success("SSO provider registered");
				setOpen(false);
				setClientSecret("");
				await invalidateAll();
			})
			.catch((error) => {
				toast.error(
					error instanceof Error
						? error.message
						: "Failed to register provider",
				);
			});
	};

	const confirmDelete = async () => {
		if (!deleting) return;
		await deleteProvider({ providerId: deleting })
			.then(async () => {
				toast.success("SSO provider removed");
				setDeleting(null);
				await invalidateAll();
			})
			.catch((error) => {
				toast.error(
					error instanceof Error ? error.message : "Failed to remove provider",
				);
			});
	};

	return (
		<div className="flex flex-col gap-6">
			<Card className="bg-background">
				<CardHeader className="flex flex-row items-center justify-between">
					<div className="flex flex-col gap-1.5">
						<CardTitle className="text-xl">SSO providers</CardTitle>
						<CardDescription>
							OIDC identity providers for single sign-on. The first registration
							enables the SSO button on the login page.
						</CardDescription>
					</div>
					<Dialog open={open} onOpenChange={setOpen}>
						<DialogTrigger asChild>
							<Button size="sm">
								<Plus className="size-4" />
								Add provider
							</Button>
						</DialogTrigger>
						<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
							<DialogHeader>
								<DialogTitle>Register OIDC provider</DialogTitle>
								<DialogDescription>
									Discovery is fetched from the issuer, so endpoints and keys
									resolve automatically.
								</DialogDescription>
							</DialogHeader>
							<div className="flex flex-col gap-4">
								<div className="grid grid-cols-2 gap-3">
									<div className="flex flex-col gap-1.5">
										<Label>Provider id</Label>
										<Input
											value={providerId}
											onChange={(event) => setProviderId(event.target.value)}
											placeholder="wanek"
										/>
									</div>
									<div className="flex flex-col gap-1.5">
										<Label>Issuer</Label>
										<Input
											value={issuer}
											onChange={(event) => setIssuer(event.target.value)}
											placeholder="https://sso.example.com"
										/>
									</div>
								</div>
								<div className="flex flex-col gap-1.5">
									<Label>Client id</Label>
									<Input
										value={clientId}
										onChange={(event) => setClientId(event.target.value)}
										placeholder="dokploy"
									/>
								</div>
								<div className="flex flex-col gap-1.5">
									<Label>Client secret</Label>
									<Input
										type="password"
										value={clientSecret}
										onChange={(event) => setClientSecret(event.target.value)}
									/>
								</div>
								<div className="flex flex-col gap-1.5">
									<Label>Email domains</Label>
									<Input
										value={domains}
										onChange={(event) => setDomains(event.target.value)}
										placeholder="wanek.com"
									/>
									<p className="text-xs text-muted-foreground">
										Comma-separated. Users signing in from these domains are
										matched to this provider.
									</p>
								</div>
								<div className="grid grid-cols-2 gap-3">
									<div className="flex flex-col gap-1.5">
										<Label>Scopes</Label>
										<Input
											value={scopes}
											onChange={(event) => setScopes(event.target.value)}
										/>
									</div>
									<div className="flex flex-col gap-1.5">
										<Label>Token auth</Label>
										<Select value={tokenAuth} onValueChange={setTokenAuth}>
											<SelectTrigger>
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="client_secret_post">
													client_secret_post
												</SelectItem>
												<SelectItem value="client_secret_basic">
													client_secret_basic
												</SelectItem>
											</SelectContent>
										</Select>
									</div>
								</div>
							</div>
							<DialogFooter>
								<Button isLoading={isRegistering} onClick={save} size="sm">
									Register
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>
				</CardHeader>
				<CardContent className="flex flex-col gap-3">
					{isPending && (
						<div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
							<Loader2 className="size-4 animate-spin" />
							Loading providers…
						</div>
					)}
					{!isPending && (providers ?? []).length === 0 && (
						<div className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">
							No SSO provider configured yet.
						</div>
					)}
					{(providers ?? []).map((provider) => (
						<div
							key={provider.providerId}
							className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
						>
							<div className="flex min-w-0 flex-col gap-1">
								<div className="flex items-center gap-2">
									<KeyRound className="size-4 text-muted-foreground" />
									<span className="font-medium">{provider.providerId}</span>
									{provider.domainVerified && (
										<Badge variant="secondary">verified</Badge>
									)}
								</div>
								<span className="truncate text-xs text-muted-foreground">
									{provider.issuer} · {provider.clientId ?? "no client id"} ·{" "}
									{provider.domain}
								</span>
							</div>
							<Button
								variant="ghost"
								size="icon"
								className="text-destructive hover:text-destructive"
								onClick={() => setDeleting(provider.providerId)}
							>
								<Trash2 className="size-4" />
							</Button>
						</div>
					))}
				</CardContent>
			</Card>

			<Card className="bg-background">
				<CardHeader>
					<CardTitle className="text-xl">Enforce SSO</CardTitle>
					<CardDescription>
						Disable password, social and passkey sign-in for everyone. Make sure
						the provider above works first — otherwise the only way back in is
						fixing the database row directly.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<div className="flex items-center justify-between gap-4 rounded-lg border px-4 py-3">
						<div className="flex items-center gap-2">
							<ShieldAlert className="size-4 text-muted-foreground" />
							<span className="text-sm">Only allow sign-in through SSO</span>
						</div>
						<Switch
							checked={!!enforceSSO}
							disabled={isTogglingEnforce}
							onCheckedChange={(checked) => {
								void setEnforceSSO({ enforceSSO: checked })
									.then(async () => {
										toast.success(
											checked
												? "SSO enforcement enabled"
												: "SSO enforcement disabled",
										);
										await utils.sso.enforceSSO.invalidate();
									})
									.catch((error) => {
										toast.error(
											error instanceof Error
												? error.message
												: "Failed to update enforcement",
										);
									});
							}}
						/>
					</div>
				</CardContent>
			</Card>

			<AlertDialog
				open={deleting !== null}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							Remove SSO provider "{deleting}"?
						</AlertDialogTitle>
						<AlertDialogDescription>
							The SSO button disappears from the login page and users can no
							longer sign in through this provider.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction onClick={confirmDelete}>
							Remove
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
