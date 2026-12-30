import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-agent-review-signature";

export const signPayload = (body: string, token: string): string =>
	`sha256=${createHmac("sha256", token).update(body, "utf8").digest("hex")}`;

export const verifyPayload = (
	body: string,
	token: string,
	header: string | undefined,
): boolean => {
	if (!header?.startsWith("sha256=")) return false;
	const provided = Buffer.from(header.slice("sha256=".length), "utf8");
	const expected = Buffer.from(
		createHmac("sha256", token).update(body, "utf8").digest("hex"),
		"utf8",
	);
	if (provided.length !== expected.length) return false;
	return timingSafeEqual(provided, expected);
};
