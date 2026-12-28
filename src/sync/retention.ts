export const HISTORY_RETENTION_DAYS = 30;
export const HISTORY_MIN_REVISIONS = 20;

/** Trim only the history index. Other writers and interrupted syncs can still need older objects. */
export function retainedRevisionIds(
	historyNewestFirst: Array<{ revisionId: string; createdAt: string }>,
	now: Date = new Date(),
	retentionDays = HISTORY_RETENTION_DAYS,
	minimum = HISTORY_MIN_REVISIONS
): Set<string> {
	const cutoff = now.getTime() - retentionDays * 24 * 60 * 60 * 1000;
	const retained = new Set<string>();
	for (const { revisionId, createdAt } of historyNewestFirst) {
		// Count distinct revisions and never age out an entry on an uncertain timestamp.
		if (retained.size < minimum || !(Date.parse(createdAt) < cutoff)) retained.add(revisionId);
	}
	return retained;
}
