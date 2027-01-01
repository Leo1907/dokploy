import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import {
	createPendingCodeReview,
	DROP_ALLOWED_BUILD_TYPES,
	findApplicationById,
	getWebServerSettings,
	unzipDropFromBuffer,
	updateApplication,
} from "@dokploy/server";
import { isSafeBuildPath } from "@dokploy/server/db/schema/utils";
import {
	getDropUsageToday,
	incrementDropUsage,
} from "@dokploy/server/services/drop-usage";
import { checkServicePermissionAndAccess } from "@dokploy/server/services/permission";
import { nanoid } from "nanoid";
import { createTRPCContext } from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import { sendJson } from "../http";

// Receives the raw archive bytes (application/octet-stream) so the body can
// be streamed and capped at the configured limit mid-upload — no multipart
// parsing and no full-body buffering in memory.
export default async function handler(
	req: IncomingMessage,
	res: ServerResponse,
) {
	if (req.method !== "POST") {
		sendJson(res, 405, { message: "Method not allowed" });
		return;
	}

	try {
		const ctx = await createTRPCContext({ req, res } as never);
		if (!ctx.user) {
			sendJson(res, 401, { message: "Unauthorized" });
			return;
		}

		const url = new URL(req.url ?? "/", "http://localhost");
		const applicationId = url.searchParams.get("applicationId");
		const dropBuildPath = url.searchParams.get("dropBuildPath") ?? "";
		// The raw upload carries no multipart metadata, so the client passes the
		// file name in the query; sanitize it to a bare display name.
		const fileName =
			(url.searchParams.get("filename") ?? "")
				.split(/[\\/]/)
				.pop()
				?.replace(/[\u0000-\u001f]/g, "")
				.slice(0, 120) || "upload.zip";
		if (!applicationId) {
			sendJson(res, 400, { message: "applicationId is required" });
			return;
		}
		if (dropBuildPath && !isSafeBuildPath(dropBuildPath)) {
			sendJson(res, 400, { message: "Invalid build path" });
			return;
		}

		await checkServicePermissionAndAccess(
			{
				user: { id: ctx.user.id },
				session: {
					activeOrganizationId: ctx.session?.activeOrganizationId || "",
				},
			},
			applicationId,
			{ deployment: ["create"] },
		);

		const settings = await getWebServerSettings();
		const maxZipBytes = (settings?.dropMaxZipMb ?? 100) * 1024 * 1024;
		const maxUploadsPerDay = settings?.dropMaxUploadsPerDay ?? 10;
		const isMember = ctx.user.role === "member";
		if (isMember) {
			const usedToday = await getDropUsageToday(ctx.user.id);
			if (usedToday >= maxUploadsPerDay) {
				sendJson(res, 429, {
					message: `Daily upload limit reached (${maxUploadsPerDay} per day) — resets daily (UTC)`,
				});
				return;
			}
		}

		const app = await findApplicationById(applicationId);
		const nextBuildType = DROP_ALLOWED_BUILD_TYPES.includes(
			app.buildType as (typeof DROP_ALLOWED_BUILD_TYPES)[number],
		)
			? undefined
			: "dockerfile";
		await updateApplication(applicationId, {
			sourceType: "drop",
			dropBuildPath: dropBuildPath || "",
			...(nextBuildType ? { buildType: nextBuildType } : {}),
		});

		const tmpPath = path.join(os.tmpdir(), `drop-${nanoid()}.zip`);
		let rejected = false;
		let received = 0;
		try {
			const out = await fs.open(tmpPath, "w");
			try {
				await new Promise<void>((resolve, reject) => {
					const onData = (chunk: Buffer) => {
						if (rejected) return;
						if (received + chunk.length > maxZipBytes) {
							rejected = true;
							req.off("data", onData);
							reject(new Error("zip-too-large"));
							return;
						}
						received += chunk.length;
						out.write(chunk);
					};
					req.on("data", onData);
					req.on("end", resolve);
					req.on("error", reject);
				});
			} finally {
				await out.close();
			}
		} catch (error) {
			await fs.unlink(tmpPath).catch(() => {});
			if (rejected) {
				sendJson(res, 413, {
					message: `Zip exceeds the ${settings?.dropMaxZipMb ?? 100}MB upload limit — an admin can raise it in Settings`,
				});
				req.destroy();
				return;
			}
			throw error;
		}

		const buffer = await fs.readFile(tmpPath);
		await fs.unlink(tmpPath).catch(() => {});

		const extraction = await unzipDropFromBuffer(buffer, {
			...app,
			dropBuildPath: dropBuildPath || "",
		});

		const review = await createPendingCodeReview(
			applicationId,
			extraction.codeHash,
			{
				fileCount: extraction.fileCount,
				totalBytes: extraction.totalBytes,
			},
		);

		if (isMember) {
			await incrementDropUsage(ctx.user.id);
		}

		await audit(
			{
				user: ctx.user,
				session: {
					...ctx.session!,
					activeOrganizationId: ctx.session!.activeOrganizationId || "",
				},
			} as Parameters<typeof audit>[0],
			{
				action: "create",
				resourceType: "application",
				resourceId: app.applicationId,
				resourceName: `${app.appName} — ${fileName} (${(extraction.totalBytes / 1024 / 1024).toFixed(1)}MB, ${extraction.fileCount} files)`,
			},
		);

		sendJson(res, 200, {
			codeReviewId: review.codeReviewId,
			codeHash: extraction.codeHash,
			fileCount: extraction.fileCount,
			totalBytes: extraction.totalBytes,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		sendJson(res, 500, { message });
	}
}
