import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom, type Observable } from 'rxjs';

import type { KdfParams } from '@zaltys/vault-core';
import { ApiError } from './api-error';
import type {
  AuthConfig,
  SessionDto,
  CredentialDto,
  FileDto,
  FolderDto,
  NoteDto,
  NoteSummaryDto,
  StorageUsage,
  LoginResponse,
  MeResponse,
  PreloginResponse,
  UnlockResponse,
} from './api.types';

const BASE = '/api/v1';

/**
 * Typed access to the backend. Every body that leaves here is either public metadata or
 * ciphertext and key proofs produced by the crypto service.
 */
@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);

  private async call<T>(request: Observable<T>): Promise<T> {
    try {
      return await firstValueFrom(request);
    } catch (e) {
      throw ApiError.from(e);
    }
  }

  authConfig(): Promise<AuthConfig> {
    return this.call(this.http.get<AuthConfig>(`${BASE}/auth/config`));
  }

  oidcPending(): Promise<{ suggestedUsername?: string }> {
    return this.call(this.http.get<{ suggestedUsername?: string }>(`${BASE}/auth/oidc/pending`));
  }

  prelogin(username: string): Promise<PreloginResponse> {
    return this.call(this.http.post<PreloginResponse>(`${BASE}/auth/prelogin`, { username }));
  }

  register(body: {
    username: string;
    authKey: string;
    kdf: KdfParams;
    salt: string;
    wrappedVaultKey: string;
  }): Promise<LoginResponse> {
    return this.call(
      this.http.post<LoginResponse>(`${BASE}/auth/register`, { ...body, client: 'web' }),
    );
  }

  login(username: string, authKey: string): Promise<LoginResponse> {
    return this.call(
      this.http.post<LoginResponse>(`${BASE}/auth/login`, { username, authKey, client: 'web' }),
    );
  }

  unlock(authKey: string): Promise<UnlockResponse> {
    return this.call(this.http.post<UnlockResponse>(`${BASE}/auth/unlock`, { authKey }));
  }

  logout(): Promise<unknown> {
    return this.call(this.http.post(`${BASE}/auth/logout`, null));
  }

  logoutAll(authKey: string): Promise<unknown> {
    return this.call(this.http.post(`${BASE}/auth/logout-all`, { authKey }));
  }

  me(): Promise<MeResponse> {
    return this.call(this.http.get<MeResponse>(`${BASE}/me`));
  }

  changeMasterPassword(body: {
    currentAuthKey: string;
    newAuthKey: string;
    newSalt: string;
    newKdf: KdfParams;
    newWrappedVaultKey: string;
  }): Promise<unknown> {
    return this.call(this.http.put(`${BASE}/me/master-password`, body));
  }

  listSessions(): Promise<SessionDto[]> {
    return this.call(this.http.get<SessionDto[]>(`${BASE}/me/sessions`));
  }

  revokeSession(id: string): Promise<unknown> {
    return this.call(this.http.delete(`${BASE}/me/sessions/${encodeURIComponent(id)}`));
  }

  deleteAccount(authKey: string): Promise<unknown> {
    return this.call(this.http.delete(`${BASE}/me`, { body: { authKey } }));
  }

  listCredentials(): Promise<CredentialDto[]> {
    return this.call(this.http.get<CredentialDto[]>(`${BASE}/credentials`));
  }

  createCredential(body: {
    id: string;
    meta: string;
    secret: string;
    folderId: string | null;
  }): Promise<CredentialDto> {
    return this.call(this.http.post<CredentialDto>(`${BASE}/credentials`, body));
  }

  moveCredential(id: string, folderId: string | null): Promise<CredentialDto> {
    return this.call(
      this.http.put<CredentialDto>(`${BASE}/credentials/${encodeURIComponent(id)}/folder`, {
        folderId,
      }),
    );
  }

  listFolders(): Promise<FolderDto[]> {
    return this.call(this.http.get<FolderDto[]>(`${BASE}/folders`));
  }

  createFolder(body: { id: string; name: string }): Promise<FolderDto> {
    return this.call(this.http.post<FolderDto>(`${BASE}/folders`, body));
  }

  renameFolder(id: string, name: string): Promise<FolderDto> {
    return this.call(
      this.http.put<FolderDto>(`${BASE}/folders/${encodeURIComponent(id)}`, { name }),
    );
  }

  deleteFolder(id: string): Promise<unknown> {
    return this.call(this.http.delete(`${BASE}/folders/${encodeURIComponent(id)}`));
  }

  deleteCredential(id: string): Promise<unknown> {
    return this.call(this.http.delete(`${BASE}/credentials/${encodeURIComponent(id)}`));
  }

  listNotes(): Promise<NoteSummaryDto[]> {
    return this.call(this.http.get<NoteSummaryDto[]>(`${BASE}/notes`));
  }

  getNote(id: string): Promise<NoteDto> {
    return this.call(this.http.get<NoteDto>(`${BASE}/notes/${encodeURIComponent(id)}`));
  }

  createNote(body: { id: string; meta: string; secret: string }): Promise<NoteDto> {
    return this.call(this.http.post<NoteDto>(`${BASE}/notes`, body));
  }

  /** Refused with 409 when someone else saved the note since `version` was read. */
  updateNote(
    id: string,
    body: { meta: string; secret: string; version: number },
  ): Promise<NoteDto> {
    return this.call(this.http.put<NoteDto>(`${BASE}/notes/${encodeURIComponent(id)}`, body));
  }

  deleteNote(id: string): Promise<unknown> {
    return this.call(this.http.delete(`${BASE}/notes/${encodeURIComponent(id)}`));
  }

  listFiles(): Promise<FileDto[]> {
    return this.call(this.http.get<FileDto[]>(`${BASE}/files`));
  }

  createFile(body: {
    id: string;
    meta: string;
    wrappedKey: string;
    size: number;
    credentialId: string | null;
  }): Promise<FileDto> {
    return this.call(this.http.post<FileDto>(`${BASE}/files`, body));
  }

  completeFile(id: string): Promise<FileDto> {
    return this.call(
      this.http.post<FileDto>(`${BASE}/files/${encodeURIComponent(id)}/complete`, null),
    );
  }

  attachFile(id: string, credentialId: string | null): Promise<FileDto> {
    return this.call(
      this.http.put<FileDto>(`${BASE}/files/${encodeURIComponent(id)}/credential`, {
        credentialId,
      }),
    );
  }

  deleteFile(id: string): Promise<unknown> {
    return this.call(this.http.delete(`${BASE}/files/${encodeURIComponent(id)}`));
  }

  storageUsage(): Promise<StorageUsage> {
    return this.call(this.http.get<StorageUsage>(`${BASE}/me/storage`));
  }
}
