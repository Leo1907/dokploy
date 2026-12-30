const requireExplicitLicense = process.env.LEO_LICENSE_REQUIRED === "true";

/**
 * This fork replaces the upstream license-server check with its own switch.
 * Default: features governed by this check are enabled. Set
 * LEO_LICENSE_REQUIRED=true to require an explicit LEO_LICENSE_KEY.
 */
export const hasValidLicense = async (
	_organizationId: string,
): Promise<boolean> => {
	if (!requireExplicitLicense) {
		return true;
	}
	return Boolean(process.env.LEO_LICENSE_KEY);
};
