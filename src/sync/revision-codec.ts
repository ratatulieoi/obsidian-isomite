import { InvalidRemoteDataError } from "../util/failures";
import { decryptBytes, DerivedKeys, encryptBytes, hmacObjectKey } from "../crypto/crypto";
import { assertMetadataPath } from "./path-guards";
import { RemoteHead, RemoteRevision, REMOTE_HEAD_FORMAT, REMOTE_REVISION_FORMAT } from "./types";

const REVISION_AAD = new TextEncoder().encode("isomite-revision-v1");
const HEAD_AAD = new TextEncoder().encode("isomite-head-v1");
const HEAD_KEY = "_isomite/head-v1";

export function remoteHeadObjectKey(): string {
	return HEAD_KEY;
}

export function remoteRevisionPrefix(): string {
	return "_isomite/revisions/";
}

export function remoteBlobPrefix(): string {
	return "_isomite/blobs/";
}

export async function remoteRevisionObjectKey(keys: DerivedKeys, revisionId: string): Promise<string> {
	if (!isIdentifier(revisionId)) throw new InvalidRemoteDataError("The revision ID is invalid.");
	const hiddenId = await hmacObjectKey(keys.pathHmacKey, `revision:${revisionId}`);
	return `${remoteRevisionPrefix()}${hiddenId}`;
}

export async function remoteBlobObjectKey(keys: DerivedKeys, contentHash: string): Promise<string> {
	if (!/^[0-9a-f]{64}$/i.test(contentHash)) throw new InvalidRemoteDataError("The content hash is invalid.");
	const hiddenHash = await hmacObjectKey(keys.pathHmacKey, `blob:${contentHash.toLowerCase()}`);
	return `${remoteBlobPrefix()}${hiddenHash}`;
}

export async function encodeRemoteRevision(keys: DerivedKeys, revision: RemoteRevision): Promise<Uint8Array> {
	assertRevision(revision);
	return encryptBytes(keys.contentKey, encodeJson(canonicalRevision(revision)), REVISION_AAD);
}

export async function decodeRemoteRevision(keys: DerivedKeys, encrypted: Uint8Array): Promise<RemoteRevision> {
	const revision = parseJson(await decryptBytes(keys.contentKey, encrypted, REVISION_AAD));
	assertRevision(revision);
	return canonicalRevision(revision);
}

export async function encodeRemoteHead(keys: DerivedKeys, head: RemoteHead): Promise<Uint8Array> {
	assertHead(head);
	return encryptBytes(keys.contentKey, encodeJson(head), HEAD_AAD);
}

export async function decodeRemoteHead(keys: DerivedKeys, encrypted: Uint8Array): Promise<RemoteHead> {
	const head = parseJson(await decryptBytes(keys.contentKey, encrypted, HEAD_AAD));
	assertHead(head);
	return head;
}

function canonicalRevision(revision: RemoteRevision): RemoteRevision {
	return {
		...revision,
		files: revision.files
			.map((file) => ({ ...file, contentHash: file.contentHash.toLowerCase() }))
			.sort((left, right) => comparePaths(left.path, right.path)),
		ignorePatterns: [...revision.ignorePatterns].sort(comparePaths),
	};
}

function assertRevision(value: unknown): asserts value is RemoteRevision {
	if (!isRecord(value) || value.format !== REMOTE_REVISION_FORMAT) throw new InvalidRemoteDataError("Unsupported Isomite revision format.");
	if (!isIdentifier(value.vaultId) || !isIdentifier(value.revisionId) || !isIdentifier(value.deviceId)) {
		throw new InvalidRemoteDataError("The encrypted revision identity is invalid.");
	}
	if (value.parentRevisionId !== null && !isIdentifier(value.parentRevisionId)) {
		throw new InvalidRemoteDataError("The encrypted parent revision ID is invalid.");
	}
	if (!isGeneration(value.generation) || !isIsoDate(value.createdAt)) {
		throw new InvalidRemoteDataError("The encrypted revision metadata is invalid.");
	}
	if (value.deviceName !== undefined && (typeof value.deviceName !== "string" || !value.deviceName.trim() || value.deviceName.length > 80)) {
		throw new InvalidRemoteDataError("The encrypted revision device name is invalid.");
	}
	if (value.changes !== undefined && !isChangeSummary(value.changes)) {
		throw new InvalidRemoteDataError("The encrypted revision change summary is invalid.");
	}
	if (!Array.isArray(value.files) || !Array.isArray(value.ignorePatterns)) {
		throw new InvalidRemoteDataError("The encrypted revision file list is invalid.");
	}

	const paths = new Set<string>();
	for (const rawFile of value.files) {
		if (!isRecord(rawFile) || typeof rawFile.path !== "string" || !rawFile.path) {
			throw new InvalidRemoteDataError("The encrypted revision contains an invalid path.");
		}
		const { path } = rawFile;
		assertMetadataPath(path);
		if (paths.has(path)) throw new InvalidRemoteDataError(`The encrypted revision contains a duplicate path: ${path}`);
		paths.add(path);
		if (typeof rawFile.contentHash !== "string" || !/^[0-9a-f]{64}$/i.test(rawFile.contentHash) || !isSize(rawFile.size)) {
			throw new InvalidRemoteDataError(`The encrypted revision contains invalid file metadata: ${path}`);
		}
	}
	if (value.ignorePatterns.some((pattern) => typeof pattern !== "string" || !pattern)) {
		throw new InvalidRemoteDataError("The encrypted revision contains an invalid ignore pattern.");
	}
}

function assertHead(value: unknown): asserts value is RemoteHead {
	if (!isRecord(value) || value.format !== REMOTE_HEAD_FORMAT) throw new InvalidRemoteDataError("Unsupported Isomite head format.");
	if (!isIdentifier(value.vaultId) || !isIdentifier(value.revisionId) || !isGeneration(value.generation)) {
		throw new InvalidRemoteDataError("The encrypted remote head is invalid.");
	}
	if (value.history === undefined) {
		value.history = [{ revisionId: value.revisionId, generation: value.generation, createdAt: new Date(0).toISOString() }];
	}
	if (!Array.isArray(value.history)) throw new InvalidRemoteDataError("The encrypted remote head history is invalid.");
	const ids = new Set<string>();
	let previousGeneration = Infinity;
	for (const entry of value.history as unknown[]) {
		if (!isRecord(entry) || !isIdentifier(entry.revisionId) || !isGeneration(entry.generation) || !isIsoDate(entry.createdAt) ||
			entry.generation >= previousGeneration || ids.has(entry.revisionId) ||
			(entry.deviceId !== undefined && !isIdentifier(entry.deviceId)) ||
			(entry.deviceName !== undefined && (typeof entry.deviceName !== "string" || entry.deviceName.length > 80)) ||
			(entry.changes !== undefined && !isChangeSummary(entry.changes))) {
			throw new InvalidRemoteDataError("The encrypted remote head history is invalid.");
		}
		previousGeneration = entry.generation;
		ids.add(entry.revisionId);
	}
	const firstHistoryEntry: unknown = value.history[0];
	if (!isRecord(firstHistoryEntry) || firstHistoryEntry.revisionId !== value.revisionId || firstHistoryEntry.generation !== value.generation) {
		throw new InvalidRemoteDataError("The encrypted remote head history does not contain its current revision.");
	}
}

function encodeJson(value: unknown): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(value));
}

function parseJson(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
	} catch {
		throw new InvalidRemoteDataError("Encrypted Isomite metadata is invalid JSON.");
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(value);
}

function isGeneration(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isChangeSummary(value: unknown): boolean {
	if (!isRecord(value) || Object.keys(value).length !== 4) return false;
	return ["added", "updated", "deleted", "conflicts"].every((key) => isGeneration(value[key]));
}

function isSize(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isIsoDate(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function comparePaths(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
