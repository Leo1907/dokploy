import { db } from "@dokploy/server/db";
import { type apiCreatePort, ports } from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";

export type Port = typeof ports.$inferSelect;

// Externally assigned ports are handed out from one pool so two applications
// can never claim the same host port at creation time.
export const findFreePublishedPort = async (range?: {
	start: number;
	end: number;
}) => {
	const start =
		range?.start ?? Number(process.env.LEO_PORT_RANGE_START || 20000);
	const end = range?.end ?? Number(process.env.LEO_PORT_RANGE_END || 29999);
	const rows = await db
		.select({ publishedPort: ports.publishedPort })
		.from(ports);
	const used = new Set(rows.map((row) => row.publishedPort));
	for (let port = start; port <= end; port++) {
		if (!used.has(port)) return port;
	}
	throw new TRPCError({
		code: "CONFLICT",
		message: `No free port left in range ${start}-${end}`,
	});
};

export const isPublishedPortTaken = async (
	publishedPort: number,
	exceptPortId?: string,
) => {
	const rows = await db
		.select({ portId: ports.portId })
		.from(ports)
		.where(eq(ports.publishedPort, publishedPort));
	return rows.some((row) => row.portId !== exceptPortId);
};

export const createPort = async (input: z.infer<typeof apiCreatePort>) => {
	const newPort = await db
		.insert(ports)
		.values({
			...input,
		})
		.returning()
		.then((value) => value[0]);

	if (!newPort) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error input: Inserting port",
		});
	}

	return newPort;
};

export const finPortById = async (portId: string) => {
	const result = await db.query.ports.findFirst({
		where: eq(ports.portId, portId),
		with: {
			application: {
				columns: {
					applicationId: true,
				},
			},
		},
	});
	if (!result) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Port not found",
		});
	}
	return result;
};

export const removePortById = async (portId: string) => {
	const result = await db
		.delete(ports)
		.where(eq(ports.portId, portId))
		.returning();

	return result[0];
};

export const updatePortById = async (
	portId: string,
	portData: Partial<Port>,
) => {
	const result = await db
		.update(ports)
		.set({
			...portData,
		})
		.where(eq(ports.portId, portId))
		.returning();

	return result[0];
};
