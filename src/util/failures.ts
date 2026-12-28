/** Categories are stable across UI wording and localization changes. Never expose raw transport errors. */
export class InvalidPairingError extends Error {}
export class InvalidRecoveryKeyError extends Error {}
export class InvalidRemoteDataError extends Error {}
export class SetupError extends Error {}
export class BackupError extends Error {}
export class NetworkError extends Error {}
