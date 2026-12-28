import { SetupError, InvalidRemoteDataError } from "../util/failures";
import { DerivedKeys, decryptString, deriveKeys, encryptString, generateSaltBase64, importRecoveryKey } from "./crypto";
import { R2Client, R2NotFoundError, R2PreconditionFailedError } from "../r2/r2-client";

const ENCRYPTION_META_KEY = "_isomite/encryption-v1.json";
const FORMAT = "isomite-encryption-v1";
const KEY_CHECK_PLAINTEXT = "isomite-key-check-v1";

interface EncryptionMeta {
	format: typeof FORMAT;
	saltBase64: string;
	keyCheck?: string;
}

interface StoredMeta {
	value: EncryptionMeta;
	etag: string;
}

interface VerifiedSession {
	client: R2Client;
	passphrase: string;
	recoveryKey: string;
	meta: StoredMeta;
	keys: DerivedKeys;
}

export class PassphraseMismatchError extends Error {
	constructor() {
		super("The encryption passphrase does not match this Isomite bucket.");
		this.name = "PassphraseMismatchError";
	}
}

/** Retain a single unlock in memory, but check the bucket on every use. */
export class EncryptionSession {
	private verified?: VerifiedSession;
	private generation = 0;

	clear(): void {
		this.verified = undefined;
		this.generation++;
	}

	async unlock(client: R2Client, passphrase: string, recoveryKey: string, initialize = false): Promise<DerivedKeys> {
		const previous = this.verified;
		this.clear();
		const generation = this.generation;
		if (!passphrase && !recoveryKey) throw new SetupError("Enter an encryption passphrase.");

		let meta = await readEncryptionMeta(client);
		let keys: DerivedKeys;
		if (meta?.value.keyCheck) {
			if (previous?.client === client && previous.passphrase === passphrase && previous.recoveryKey === recoveryKey &&
				previous.meta.etag === meta.etag && previous.meta.value.saltBase64 === meta.value.saltBase64 &&
				previous.meta.value.keyCheck === meta.value.keyCheck) {
				keys = previous.keys;
			} else {
				keys = recoveryKey ? await importRecoveryKey(recoveryKey) : await deriveKeys(passphrase, meta.value.saltBase64);
				await assertKeyCheck(keys, meta.value.keyCheck);
			}
		} else if (initialize && !recoveryKey) {
			({ keys, meta } = await initializeEncryption(client, passphrase, meta));
		} else {
			throw new SetupError("The bucket does not contain initialized Isomite encryption metadata.");
		}

		// An unlock that finished after clear() or a newer unlock must not
		// put the old credentials and keys back into the cache.
		if (this.generation === generation) this.verified = { client, passphrase, recoveryKey, meta, keys };
		return keys;
	}
}

export async function initializeOrVerifyEncryption(client: R2Client, passphrase: string): Promise<DerivedKeys> {
	return new EncryptionSession().unlock(client, passphrase, "", true);
}

export async function verifyPassphrase(client: R2Client, passphrase: string): Promise<DerivedKeys> {
	if (!passphrase) throw new SetupError("The pairing code does not contain an encryption passphrase.");
	return new EncryptionSession().unlock(client, passphrase, "");
}

export async function verifyRecoveryKey(client: R2Client, keys: DerivedKeys): Promise<void> {
	const meta = await readEncryptionMeta(client);
	if (!meta?.value.keyCheck) throw new SetupError("Initialize bucket encryption with a passphrase first.");
	await assertKeyCheck(keys, meta.value.keyCheck);
}

async function initializeEncryption(
	client: R2Client,
	passphrase: string,
	partial?: StoredMeta
): Promise<{ meta: StoredMeta; keys: DerivedKeys }> {
	// Older clients wrote the salt first. Only finish that operation in a
	// bucket containing nothing else. New buckets get one complete object.
	if (partial) {
		const listing = await client.listObjects();
		if (listing.isTruncated || listing.objects.length !== 1 || listing.objects[0].key !== ENCRYPTION_META_KEY) {
			throw new SetupError("The bucket encryption metadata is incomplete.");
		}
	} else if ((await client.testConnection()).objectCount > 0) {
		throw new SetupError("Isomite encryption can only be initialized in a dedicated empty bucket.");
	}

	const saltBase64 = partial?.value.saltBase64 ?? generateSaltBase64();
	const keys = await deriveKeys(passphrase, saltBase64);
	const keyCheck = await encryptString(keys.contentKey, KEY_CHECK_PLAINTEXT);
	const value: EncryptionMeta = { format: FORMAT, saltBase64, keyCheck };
	try {
		const { etag } = await client.putObject(ENCRYPTION_META_KEY, encodeMeta(value), {
			contentType: "application/json",
			cacheControl: "no-store",
			...(partial ? { ifMatch: partial.etag } : { ifNoneMatch: "*" as const }),
		});
		return { meta: { value, etag }, keys };
	} catch (error) {
		if (!(error instanceof R2PreconditionFailedError)) throw error;
		const winner = await readEncryptionMeta(client);
		if (!winner?.value.keyCheck) throw new SetupError("The bucket encryption metadata changed unexpectedly.");
		const winnerKeys = await deriveKeys(passphrase, winner.value.saltBase64);
		await assertKeyCheck(winnerKeys, winner.value.keyCheck);
		return { meta: winner, keys: winnerKeys };
	}
}

async function readEncryptionMeta(client: R2Client): Promise<StoredMeta | undefined> {
	let result;
	try {
		result = await client.getObject(ENCRYPTION_META_KEY);
	} catch (error) {
		if (error instanceof R2NotFoundError) return undefined;
		throw error;
	}

	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder().decode(result.body));
	} catch {
		throw new InvalidRemoteDataError("The Isomite bucket encryption metadata is not valid JSON.");
	}
	if (!isEncryptionMeta(value)) throw new InvalidRemoteDataError("The bucket uses an unsupported Isomite encryption format.");
	return { value, etag: result.etag };
}

function isEncryptionMeta(value: unknown): value is EncryptionMeta {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return (
		candidate.format === FORMAT &&
		typeof candidate.saltBase64 === "string" && candidate.saltBase64.length > 0 &&
		(candidate.keyCheck === undefined || (typeof candidate.keyCheck === "string" && candidate.keyCheck.length > 0))
	);
}

function encodeMeta(value: EncryptionMeta): Uint8Array {
	return new TextEncoder().encode(JSON.stringify(value));
}

async function assertKeyCheck(keys: DerivedKeys, encrypted: string): Promise<void> {
	let plaintext: string;
	try {
		plaintext = await decryptString(keys.contentKey, encrypted);
	} catch {
		throw new PassphraseMismatchError();
	}
	if (plaintext !== KEY_CHECK_PLAINTEXT) throw new PassphraseMismatchError();
}
