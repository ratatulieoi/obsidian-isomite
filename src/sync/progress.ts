export interface SyncProgress {
	percent: number;
	stage: string;
}

export type SyncProgressCallback = (progress: SyncProgress) => void;

export type SyncPhase = "checking" | "reviewing" | "preparing" | "committing" | "reconciling" | "applying" | "complete";

export function canCancel(phase: SyncPhase): boolean {
	return phase === "checking" || phase === "reviewing" || phase === "preparing";
}

export function throwIfCancelled(signal?: AbortSignal): void {
	if (signal?.aborted) throw new SyncCancelledError();
}

export class SyncCancelledError extends Error {
	constructor() {
		super("Sync cancelled before commit.");
		this.name = "SyncCancelledError";
	}
}

export function reportProgress(
	callback: SyncProgressCallback | undefined,
	percent: number,
	stage: string
): void {
	callback?.({ percent: Math.max(0, Math.min(100, Math.round(percent))), stage });
}
