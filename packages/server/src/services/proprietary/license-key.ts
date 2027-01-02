import { db } from "@dokploy/server/db";
import {
	organization,
	organizationRole,
	user,
} from "@dokploy/server/db/schema";
import { and, eq } from "drizzle-orm";
import { hasValidLicense as hasLeoLicense } from "../leo-license";
import { getOrganizationOwnerId } from "./sso";

// This fork gates enterprise features through LEO_LICENSE_REQUIRED /
// LEO_LICENSE_KEY (services/leo-license.ts) instead of the per-user
// enterprise flags — every proprietary gate routes through here, so the
// switch applies to all of them at once.
export const hasValidLicense = async (organizationId: string) => {
	return hasLeoLicense(organizationId);
};

export const resolveOrganizationDefaultRole = async (
	organizationId: string,
) => {
	const org = await db.query.organization.findFirst({
		where: eq(organization.id, organizationId),
		columns: { defaultRole: true },
	});
	const defaultRole = org?.defaultRole;

	if (!defaultRole || defaultRole === "owner") {
		return "member";
	}

	if (defaultRole === "admin" || defaultRole === "member") {
		return defaultRole;
	}

	const customRole = await db.query.organizationRole.findFirst({
		where: and(
			eq(organizationRole.organizationId, organizationId),
			eq(organizationRole.role, defaultRole),
		),
		columns: { id: true },
	});

	if (!customRole || !(await hasValidLicense(organizationId))) {
		return "member";
	}

	return defaultRole;
};
