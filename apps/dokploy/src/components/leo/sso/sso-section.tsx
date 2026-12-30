"use client";

import { SSOSettings } from "./sso-settings";

export function SsoSection() {
	return (
		<div className="flex flex-col gap-10">
			<SSOSettings />
		</div>
	);
}
