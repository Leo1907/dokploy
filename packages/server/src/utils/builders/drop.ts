import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path, { join } from "node:path";
import { paths } from "@dokploy/server/constants";
import type { Application } from "@dokploy/server/services/application";
import { findServerById } from "@dokploy/server/services/server";
import { getWebServerSettings } from "@dokploy/server/services/web-server-settings";
import { readValidDirectory } from "@dokploy/server/wss/utils";
import AdmZip from "adm-zip";
import { Client, type SFTPWrapper } from "ssh2";
import {
	recreateDirectory,
	recreateDirectoryRemote,
} from "../filesystem/directory";
import { execAsyncRemote } from "../process/execAsync";

// Uploaded archives are attacker-controlled input: the limits keep a hostile
// zip from exhausting memory/disk (zip bomb) before any review can look at
// them. Caps come from the admin Settings and apply live; these constants are
// only the fallbacks when no settings row exists yet.
export const DROP_MAX_FILES_FALLBACK = 20_000;
export const DROP_MAX_ZIP_MB_FALLBACK = 100;
export const DROP_MAX_ENTRY_MB_FALLBACK = 100;

// Legit archives decompress to a few times their compressed size; anything
// above this multiple is a bomb signature no matter how the caps are set.
const MAX_DECOMPRESSION_RATIO = 20;

export interface DropExtractionResult {
	codeHash: string;
	fileCount: number;
	totalBytes: number;
}

export const unzipDrop = async (
	zipFile: File,
	application: Application,
): Promise<DropExtractionResult> => {
	const buffer = Buffer.from(await zipFile.arrayBuffer());
	return unzipDropFromBuffer(buffer, application);
};

export const unzipDropFromBuffer = async (
	buffer: Buffer,
	application: Application,
): Promise<DropExtractionResult> => {
	let sftp: SFTPWrapper | null = null;

	try {
		const { appName } = application;
		// Use buildServerId if set, otherwise fall back to serverId
		// This ensures the code is extracted to the server where the build will run
		const targetServerId = application.buildServerId || application.serverId;
		const { APPLICATIONS_PATH } = paths(!!targetServerId);
		const outputPath = join(APPLICATIONS_PATH, appName, "code");
		if (targetServerId) {
			await recreateDirectoryRemote(outputPath, targetServerId);
		} else {
			await recreateDirectory(outputPath);
		}

		// Limits come from the admin Settings and apply on every upload without
		// a restart; the constants above only cover a missing settings row.
		const settings = await getWebServerSettings();
		const maxFiles = settings?.dropMaxFiles ?? DROP_MAX_FILES_FALLBACK;
		const maxEntryBytes =
			(settings?.dropMaxEntryMb ?? DROP_MAX_ENTRY_MB_FALLBACK) * 1024 * 1024;
		const maxZipBytes =
			(settings?.dropMaxZipMb ?? DROP_MAX_ZIP_MB_FALLBACK) * 1024 * 1024;

		if (buffer.byteLength > maxZipBytes) {
			throw new Error(
				`Zip is ${(buffer.byteLength / 1024 / 1024).toFixed(0)}MB which exceeds the ${settings?.dropMaxZipMb ?? DROP_MAX_ZIP_MB_FALLBACK}MB upload limit — an admin can raise it in Settings`,
			);
		}

		const zip = new AdmZip(buffer);
		const zipEntries = zip
			.getEntries()
			.filter((entry) => !entry.entryName.startsWith("__MACOSX"));

		if (zipEntries.length > maxFiles) {
			throw new Error(
				`Zip contains ${zipEntries.length} entries which exceeds the limit of ${maxFiles}`,
			);
		}

		const totalBytes = zipEntries.reduce(
			(sum, entry) => sum + Number(entry.header.size),
			0,
		);
		if (totalBytes > buffer.byteLength * MAX_DECOMPRESSION_RATIO) {
			throw new Error(
				`Zip decompresses to ${(totalBytes / 1024 / 1024).toFixed(0)}MB, ${Math.round(totalBytes / buffer.byteLength)}x its compressed size — refused as a possible zip bomb`,
			);
		}

		const rootEntries = zipEntries.filter(
			(entry) =>
				entry.entryName.split("/").length === 1 ||
				(entry.entryName.split("/").length === 2 &&
					entry.entryName.endsWith("/")),
		);

		const hasSingleRootFolder = !!(
			rootEntries.length === 1 && rootEntries[0]?.isDirectory
		);
		const rootFolderName = hasSingleRootFolder
			? rootEntries[0]?.entryName.split("/")[0]
			: "";

		if (targetServerId) {
			sftp = await getSFTPConnection(targetServerId);
		}

		// Hash over the extracted layout (after root-folder stripping) so the
		// review gate can detect any change to what would actually be built.
		// Entries are hashed in sorted path order so the hash matches
		// hashExtractedCode() walking the same tree from disk.
		const strippedEntries = zipEntries.flatMap((entry) => {
			if (entry.isDirectory) return [];
			let filePath = entry.entryName;

			if (
				hasSingleRootFolder &&
				rootFolderName &&
				filePath.startsWith(`${rootFolderName}/`)
			) {
				filePath = filePath.slice(rootFolderName?.length + 1);
			}
			if (!filePath) return [];
			return [{ entry, filePath }];
		});
		strippedEntries.sort((a, b) => (a.filePath < b.filePath ? -1 : 1));

		const hash = createHash("sha256");
		let fileCount = 0;

		for (const { entry, filePath } of strippedEntries) {
			const fullPath = path.join(outputPath, filePath).replace(/\\/g, "/");
			const resolvedOutput = path.resolve(outputPath);
			const resolvedFull = path.resolve(fullPath);
			const withinOutput =
				resolvedFull === resolvedOutput ||
				resolvedFull.startsWith(resolvedOutput + path.sep);
			if (!withinOutput || !readValidDirectory(fullPath, targetServerId)) {
				throw new Error(
					`Path traversal detected: resolved path escapes output directory: ${filePath}`,
				);
			}

			if (isDangerousNode(entry)) {
				throw new Error(
					`Dangerous node entries are not allowed: ${entry.entryName}`,
				);
			}

			if (Number(entry.header.size) > maxEntryBytes) {
				throw new Error(
					`Zip entry ${filePath} is ${(Number(entry.header.size) / 1024 / 1024).toFixed(0)}MB which exceeds the per-file limit of ${(maxEntryBytes / 1024 / 1024).toFixed(0)}MB — an admin can raise it in Settings`,
				);
			}

			const data = entry.getData();
			fileCount++;
			hash.update(`${filePath}\0`);
			hash.update(data);

			if (targetServerId) {
				if (sftp === null) throw new Error("No SFTP connection available");
				try {
					const dirPath = path.dirname(fullPath);
					await execAsyncRemote(targetServerId, `mkdir -p "${dirPath}"`);
					await uploadFileToServer(sftp, data, fullPath);
				} catch (err) {
					console.error(`Error uploading file ${fullPath}:`, err);
					throw err;
				}
			} else {
				await fs.mkdir(path.dirname(fullPath), { recursive: true });
				await fs.writeFile(fullPath, data);
			}
		}

		return {
			codeHash: hash.digest("hex"),
			fileCount,
			totalBytes,
		};
	} catch (error) {
		console.error("Error processing ZIP file:", error);
		throw error;
	} finally {
		sftp?.end();
	}
};

const getSFTPConnection = async (serverId: string): Promise<SFTPWrapper> => {
	const server = await findServerById(serverId);
	if (!server.sshKeyId) throw new Error("No SSH key available for this server");

	return new Promise((resolve, reject) => {
		const conn = new Client();
		conn
			.on("ready", () => {
				conn.sftp((err, sftp) => {
					if (err) return reject(err);
					resolve(sftp);
				});
			})
			.connect({
				host: server.ipAddress,
				port: server.port,
				username: server.username,
				privateKey: server.sshKey?.privateKey,
			});
	});
};

const uploadFileToServer = (
	sftp: SFTPWrapper,
	data: Buffer,
	remotePath: string,
): Promise<void> => {
	return new Promise((resolve, reject) => {
		sftp.writeFile(remotePath, data, (err) => {
			if (err) {
				console.error(`SFTP write error for ${remotePath}:`, err);
				return reject(err);
			}
			resolve();
		});
	});
};

function isDangerousNode(entry: AdmZip.IZipEntry) {
	const type = (entry.header.attr >> 16) & 0o170000;

	return (
		type === 0o120000 || // symlink
		type === 0o060000 || // block device
		type === 0o020000 || // char device
		type === 0o010000 // fifo/pipe
	);
}
