import type { KdfParams } from '@zaltys/vault-core';

export type ClientKind = 'web';

export interface PreloginResponse {
  readonly kdf: KdfParams;
  readonly salt: string;
}

export interface LoginResponse {
  readonly user: { readonly id: string; readonly username: string };
  readonly kdf: KdfParams;
  readonly salt: string;
  readonly wrappedVaultKey: string;
}

export interface UnlockResponse {
  readonly kdf: KdfParams;
  readonly salt: string;
  readonly wrappedVaultKey: string;
}

export interface MeResponse {
  readonly id: string;
  readonly username: string;
  readonly kdf: KdfParams;
  readonly salt: string;
  readonly sessionState: 'pre_auth' | 'full';
  readonly createdAt: string;
}

export interface AuthConfig {
  readonly registrationEnabled: boolean;
  readonly oidcEnabled: boolean;
  /** False when the server has no object storage. Older servers omit it, which means false. */
  readonly filesEnabled?: boolean;
  readonly oidcDisplayName?: string;
  readonly privacyUrl?: string;
}

export interface CredentialDto {
  readonly id: string;
  readonly meta: string;
  readonly secret: string;
  /** Null when the credential is in no folder. */
  readonly folderId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FolderDto {
  readonly id: string;
  /** Sealed name blob, base64. */
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NoteSummaryDto {
  readonly id: string;
  /** Sealed title blob, base64. */
  readonly meta: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NoteDto extends NoteSummaryDto {
  /** Sealed body blob, base64. Only returned when one note is opened. */
  readonly secret: string;
}

export interface FileDto {
  readonly id: string;
  /** Sealed name, type and size, base64. */
  readonly meta: string;
  /** The file key sealed with the vault key, base64. */
  readonly wrappedKey: string;
  /** Ciphertext length in bytes. */
  readonly size: number;
  readonly credentialId: string | null;
  readonly state: 'pending' | 'uploading' | 'uploaded' | 'complete';
  readonly createdAt: string;
  readonly completedAt: string | null;
}

export interface StorageUsage {
  readonly filesEnabled: boolean;
  readonly bytesUsed: number;
  readonly bytesQuota: number;
  /** Largest plaintext file the server accepts. */
  readonly maxFileBytes: number;
  readonly fileCount: number;
  readonly maxFiles: number;
  readonly noteCount: number;
  readonly maxNotes: number;
}

export interface SessionDto {
  readonly id: string;
  readonly current: boolean;
  readonly state: 'pre_auth' | 'full';
  readonly userAgent: string | null;
  /** Null for sessions created before the server recorded it. */
  readonly client: 'web' | 'mobile' | 'extension' | null;
  readonly createdAt: string;
  readonly lastSeenAt: string;
}
