import { db } from "@dokploy/server/db";
import { uploadUsage } from "@dokploy/server/db/schema";
import { and, eq, lt, sql } from "drizzle-orm";

const todayKey = () => new Date().toISOString().slice(0, 10);

export const getDropUsageToday = async (userId: string): Promise<number> => {
	const day = todayKey();
	const row = await db.query.uploadUsage.findFirst({
		where: and(eq(uploadUsage.userId, userId), eq(uploadUsage.day, day)),
	});
	return row?.count ?? 0;
};

// Atomic upsert: two concurrent uploads still end up with the right count.
export const incrementDropUsage = async (userId: string): Promise<number> => {
	const day = todayKey();
	const rows = await db
		.insert(uploadUsage)
		.values({ userId, day, count: 1, updatedAt: new Date().toISOString() })
		.onConflictDoUpdate({
			target: [uploadUsage.userId, uploadUsage.day],
			set: {
				count: sql`${uploadUsage.count} + 1`,
				updatedAt: new Date().toISOString(),
			},
		})
		.returning();
	await pruneOldDays(day);
	return rows[0]?.count ?? 0;
};

const pruneOldDays = async (today: string) => {
	await db.delete(uploadUsage).where(lt(uploadUsage.day, today));
};
