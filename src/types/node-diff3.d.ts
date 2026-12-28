declare module "node-diff3" {
	export function diffIndices<T>(left: T[], right: T[]): Array<{
		buffer1: [number, number];
		buffer2: [number, number];
		buffer1Content: T[];
		buffer2Content: T[];
	}>;

	export interface MergeRegion<T> {
		ok?: T[];
		conflict?: {
			a: T[];
			o: T[];
			b: T[];
		};
	}

	export function diff3Merge<T = string>(
		a: string | T[],
		o: string | T[],
		b: string | T[],
		options?: { excludeFalseConflicts?: boolean; stringSeparator?: string | RegExp }
	): MergeRegion<T>[];
}
