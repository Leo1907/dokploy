import { auth } from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { ssoProvider, ssoProviderBodySchema } from "@dokploy/server/db/schema";
import {
	getWebServerSettings,
	updateWebServerSettings,
} from "@dokploy/server/services/web-server-settings";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
	adminProcedure,
	createTRPCRouter,
	publicProcedure,
} from "@/server/api/trpc";

const parseOidcConfig = (raw: string | null) => {
	if (!raw) return null;
	try {
		return JSON.parse(raw) as {
			clientId?: string;
			scopes?: string[];
			discoveryEndpoint?: string;
		};
	} catch {
		return null;
	}
};

const providerView = (provider: typeof ssoProvider.$inferSelect) => {
	const config = parseOidcConfig(provider.oidcConfig);
	return {
		providerId: provider.providerId,
		issuer: provider.issuer,
		domain: provider.domain,
		domainVerified: provider.domainVerified,
		clientId: config?.clientId ?? null,
		scopes: config?.scopes ?? null,
		createdAt: provider.createdAt,
	};
};

const orgScopedProvider = async (
	providerId: string,
	organizationId: string,
) => {
	const provider = await db.query.ssoProvider.findFirst({
		where: eq(ssoProvider.providerId, providerId),
	});
	if (!provider || provider.organizationId !== organizationId) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "SSO provider not found",
		});
	}
	return provider;
};

export const ssoRouter = createTRPCRouter({
	showSignInWithSSO: publicProcedure.query(async () => {
		const provider = await db.query.ssoProvider.findFirst({
			columns: { id: true },
		});
		return !!provider;
	}),
	enforceSSO: publicProcedure.query(async () => {
		const settings = await getWebServerSettings();
		return settings?.enforceSSO ?? false;
	}),
	setEnforceSSO: adminProcedure
		.input(z.object({ enforceSSO: z.boolean() }))
		.mutation(async ({ input }) => {
			await updateWebServerSettings({ enforceSSO: input.enforceSSO });
			return true;
		}),
	listPublicProviders: publicProcedure.query(async () => {
		return db.query.ssoProvider.findMany({
			columns: { providerId: true, domain: true },
			orderBy: (t, { asc }) => [asc(t.createdAt)],
		});
	}),
	one: adminProcedure
		.input(z.object({ providerId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			const provider = await orgScopedProvider(
				input.providerId,
				ctx.session.activeOrganizationId,
			);
			return providerView(provider);
		}),
	list: adminProcedure.query(async ({ ctx }) => {
		const rows = await db.query.ssoProvider.findMany({
			where: eq(ssoProvider.organizationId, ctx.session.activeOrganizationId),
			orderBy: (t, { asc }) => [asc(t.createdAt)],
		});
		return rows.map(providerView);
	}),
	register: adminProcedure
		.input(ssoProviderBodySchema)
		.mutation(async ({ ctx, input }) => {
			await auth.registerSSOProvider({
				body: {
					providerId: input.providerId,
					issuer: input.issuer,
					domain: input.domains.join(","),
					oidcConfig: input.oidcConfig,
					samlConfig: input.samlConfig,
					organizationId: ctx.session.activeOrganizationId,
				},
				headers: new Headers(
					ctx.req.headers as unknown as Record<string, string>,
				),
			});
			return true;
		}),
	deleteProvider: adminProcedure
		.input(z.object({ providerId: z.string().min(1) }))
		.mutation(async ({ ctx, input }) => {
			const provider = await orgScopedProvider(
				input.providerId,
				ctx.session.activeOrganizationId,
			);
			await db.delete(ssoProvider).where(eq(ssoProvider.id, provider.id));
			return true;
		}),
});
