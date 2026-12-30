import {
	assignResourceLimitProfile,
	createResourceLimitProfile,
	findApplicationById,
	findComposeById,
	findLibsqlById,
	findMariadbById,
	findMongoById,
	findMySqlById,
	findPostgresById,
	findRedisById,
	findResourceLimitProfiles,
	findResourceLimitServers,
	getResourceProfileForService,
	removeResourceLimitProfile,
	setResourceLimitsOverride,
	updateResourceLimitProfile,
} from "@dokploy/server";
import {
	apiAssignResourceLimitProfile,
	apiCreateResourceLimitProfile,
	apiRemoveResourceLimitProfile,
	apiResourceLimitService,
	apiSetResourceLimitsOverride,
	apiUpdateResourceLimitProfile,
	type ResourceLimitServiceType,
} from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import {
	adminProcedure,
	createTRPCRouter,
	protectedProcedure,
} from "@/server/api/trpc";

type ProfileServiceRow = Parameters<typeof getResourceProfileForService>[1];

const serviceLoaders: Record<
	ResourceLimitServiceType,
	(id: string) => Promise<ProfileServiceRow>
> = {
	application: (id) => findApplicationById(id),
	compose: (id) => findComposeById(id),
	postgres: (id) => findPostgresById(id),
	mysql: (id) => findMySqlById(id),
	mariadb: (id) => findMariadbById(id),
	mongo: (id) => findMongoById(id),
	redis: (id) => findRedisById(id),
	libsql: (id) => findLibsqlById(id),
};

const loadServiceInOrganization = async (
	type: ResourceLimitServiceType,
	id: string,
	organizationId: string,
) => {
	const service = await serviceLoaders[type](id);
	if (
		!service ||
		service.environment.project.organizationId !== organizationId
	) {
		throw new TRPCError({ code: "NOT_FOUND", message: "Service not found" });
	}
	return service;
};

export const resourceLimitProfileRouter = createTRPCRouter({
	all: adminProcedure.query(async ({ ctx }) =>
		findResourceLimitProfiles(ctx.session.activeOrganizationId),
	),
	servers: adminProcedure.query(async ({ ctx }) =>
		findResourceLimitServers(ctx.session.activeOrganizationId),
	),
	create: adminProcedure
		.input(apiCreateResourceLimitProfile)
		.mutation(async ({ ctx, input }) =>
			createResourceLimitProfile(ctx.session.activeOrganizationId, input),
		),
	update: adminProcedure
		.input(apiUpdateResourceLimitProfile)
		.mutation(async ({ ctx, input }) =>
			updateResourceLimitProfile(ctx.session.activeOrganizationId, input),
		),
	remove: adminProcedure
		.input(apiRemoveResourceLimitProfile)
		.mutation(async ({ ctx, input }) =>
			removeResourceLimitProfile(
				ctx.session.activeOrganizationId,
				input.resourceLimitProfileId,
			),
		),
	assign: adminProcedure
		.input(apiAssignResourceLimitProfile)
		.mutation(async ({ ctx, input }) =>
			assignResourceLimitProfile(ctx.session.activeOrganizationId, input),
		),
	forService: protectedProcedure
		.input(apiResourceLimitService)
		.query(async ({ ctx, input }) => {
			const service = await loadServiceInOrganization(
				input.type,
				input.id,
				ctx.session.activeOrganizationId,
			);
			return getResourceProfileForService(ctx, service, input.type);
		}),
	setOverride: protectedProcedure
		.input(apiSetResourceLimitsOverride)
		.mutation(async ({ ctx, input }) => {
			await loadServiceInOrganization(
				input.type,
				input.id,
				ctx.session.activeOrganizationId,
			);
			await setResourceLimitsOverride(ctx, input);
			return true;
		}),
});
