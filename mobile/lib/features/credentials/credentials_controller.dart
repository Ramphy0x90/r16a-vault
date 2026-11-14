import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:uuid/data.dart';
import 'package:uuid/rng.dart';
import 'package:uuid/uuid.dart';

import '../../core/api/api_client.dart';
import '../../core/crypto/vault_crypto.dart';
import '../../core/vault/vault_controller.dart';

class CredentialEntry {
  const CredentialEntry({required this.id, required this.meta, required this.secretBlob, this.folderId});

  final String id;

  /// Null when the row failed to decrypt. The list shows it rather than hiding it.
  final CredentialMeta? meta;
  final String secretBlob;

  /// Null when the credential is in no folder.
  final String? folderId;

  CredentialEntry withFolder(String? folderId) =>
      CredentialEntry(id: id, meta: meta, secretBlob: secretBlob, folderId: folderId);
}

class FolderEntry {
  const FolderEntry({required this.id, required this.name, this.count = 0});

  final String id;

  /// Null when the name failed to decrypt. The folder still lists so its credentials stay reachable.
  final String? name;
  final int count;
}

/// What the list shows for one place in the vault.
class VaultView {
  const VaultView({required this.folders, required this.credentials});

  final List<FolderEntry> folders;
  final List<CredentialEntry> credentials;
}

/// Version 4 ids come from a cryptographic random source and reveal nothing about timing.
String _newId() => const Uuid().v4(config: const V4Options(null, CryptoRNG()));

final credentialsProvider = AsyncNotifierProvider<CredentialsController, List<CredentialEntry>>(
  CredentialsController.new,
);

/// Decrypted credential list. Only meta blobs are opened here. The list is dropped on every
/// lock and loaded again on unlock.
class CredentialsController extends AsyncNotifier<List<CredentialEntry>> {
  @override
  Future<List<CredentialEntry>> build() async {
    // Both matter. The epoch drops state on every lock, the status reloads on unlock, which
    // leaves the epoch unchanged.
    final unlocked = ref.watch(vaultProvider.select((s) => (s.lockEpoch, s.status == VaultStatus.unlocked))).$2;
    if (!unlocked) return const [];
    final crypto = await ref.read(vaultCryptoProvider.future);
    final rows = await ref.read(apiClientProvider).listCredentials();
    final vault = ref.read(vaultProvider.notifier);
    return [
      for (final r in rows)
        CredentialEntry(
          id: r.id,
          secretBlob: r.secret,
          folderId: r.folderId,
          meta: _tryOpen(() => vault.withKey((k) => crypto.openMeta(k, r.id, r.meta))),
        ),
    ];
  }

  CredentialMeta? _tryOpen(CredentialMeta Function() fn) {
    try {
      return fn();
    } catch (_) {
      return null;
    }
  }

  Future<void> add({
    required String name,
    String? url,
    required String username,
    required String password,
    String? mfaSecret,
    String? folderId,
  }) async {
    final crypto = await ref.read(vaultCryptoProvider.future);
    final id = _newId();
    final meta = CredentialMeta(name: name, url: url, username: username, hasTotp: mfaSecret != null);
    final sealed = ref
        .read(vaultProvider.notifier)
        .withKey((k) => crypto.sealCredential(k, id, meta, CredentialSecret(password: password, mfaSecret: mfaSecret)));
    final row = await ref.read(apiClientProvider).createCredential(id, sealed.meta, sealed.secret, folderId: folderId);
    final current = state.value ?? const [];
    state = AsyncData([
      ...current,
      CredentialEntry(id: id, meta: meta, secretBlob: row.secret, folderId: row.folderId),
    ]);
  }

  /// Files a credential in a folder, or takes it out with null. Only the link changes.
  Future<void> move(String id, String? folderId) async {
    final row = await ref.read(apiClientProvider).moveCredential(id, folderId);
    state = AsyncData([
      for (final e in state.value ?? const <CredentialEntry>[]) e.id == id ? e.withFolder(row.folderId) : e,
    ]);
  }

  /// Mirrors the server, which moves the credentials of a deleted folder to the top level.
  void detachFolder(String folderId) {
    final current = state.value;
    if (current == null) return;
    state = AsyncData([for (final e in current) e.folderId == folderId ? e.withFolder(null) : e]);
  }

  Future<void> remove(String id) async {
    await ref.read(apiClientProvider).deleteCredential(id);
    state = AsyncData([...?state.value?.where((e) => e.id != id)]);
  }

  Future<CredentialSecret> openSecret(String id) async {
    final crypto = await ref.read(vaultCryptoProvider.future);
    final entry = (state.value ?? const []).firstWhere((e) => e.id == id);
    return ref.read(vaultProvider.notifier).withKey((k) => crypto.openSecret(k, id, entry.secretBlob));
  }
}

final foldersProvider = AsyncNotifierProvider<FoldersController, List<FolderEntry>>(FoldersController.new);

/// Decrypted folder names, dropped on lock and loaded again on unlock like the credentials.
class FoldersController extends AsyncNotifier<List<FolderEntry>> {
  @override
  Future<List<FolderEntry>> build() async {
    final unlocked = ref.watch(vaultProvider.select((s) => (s.lockEpoch, s.status == VaultStatus.unlocked))).$2;
    if (!unlocked) return const [];
    final crypto = await ref.read(vaultCryptoProvider.future);
    final rows = await ref.read(apiClientProvider).listFolders();
    final vault = ref.read(vaultProvider.notifier);
    return [
      for (final r in rows)
        FolderEntry(id: r.id, name: _tryOpen(() => vault.withKey((k) => crypto.openFolderName(k, r.id, r.name)))),
    ];
  }

  String? _tryOpen(String Function() fn) {
    try {
      return fn();
    } catch (_) {
      return null;
    }
  }

  Future<String> add(String name) async {
    final crypto = await ref.read(vaultCryptoProvider.future);
    final id = _newId();
    final sealed = ref.read(vaultProvider.notifier).withKey((k) => crypto.sealFolderName(k, id, name));
    await ref.read(apiClientProvider).createFolder(id, sealed);
    state = AsyncData([...?state.value, FolderEntry(id: id, name: name)]);
    return id;
  }

  /// Seals the new name under the same id, so the folder keeps its credentials.
  Future<void> rename(String id, String name) async {
    final crypto = await ref.read(vaultCryptoProvider.future);
    final sealed = ref.read(vaultProvider.notifier).withKey((k) => crypto.sealFolderName(k, id, name));
    await ref.read(apiClientProvider).renameFolder(id, sealed);
    state = AsyncData([
      for (final f in state.value ?? const <FolderEntry>[]) f.id == id ? FolderEntry(id: id, name: name) : f,
    ]);
  }

  /// The credentials inside are kept and move back to the top level.
  Future<void> remove(String id) async {
    await ref.read(apiClientProvider).deleteFolder(id);
    state = AsyncData([...?state.value?.where((f) => f.id != id)]);
    ref.read(credentialsProvider.notifier).detachFolder(id);
  }
}

/// Every folder sorted by name, with how many credentials each holds.
final folderListProvider = Provider<List<FolderEntry>>((ref) {
  final folders = ref.watch(foldersProvider).value ?? const <FolderEntry>[];
  final counts = <String, int>{};
  for (final e in ref.watch(credentialsProvider).value ?? const <CredentialEntry>[]) {
    final f = e.folderId;
    if (f != null) counts[f] = (counts[f] ?? 0) + 1;
  }
  return [for (final f in folders) FolderEntry(id: f.id, name: f.name, count: counts[f.id] ?? 0)]
    ..sort((a, b) => (a.name ?? '').toLowerCase().compareTo((b.name ?? '').toLowerCase()));
});

/// The search text of the vault list. Reset with every lock, like the list itself.
final credentialQueryProvider = NotifierProvider<CredentialQuery, String>(CredentialQuery.new);

class CredentialQuery extends Notifier<String> {
  @override
  String build() {
    ref.watch(vaultProvider.select((s) => s.lockEpoch));
    return '';
  }

  void set(String value) => state = value;
}

/// The list for one folder, or for the top level when the argument is null. A search ignores
/// folders and looks through every credential, so nothing is hidden behind one.
final vaultViewProvider = Provider.family<VaultView, String?>((ref, folderId) {
  final query = ref.watch(credentialQueryProvider).trim().toLowerCase();
  final folders = ref.watch(folderListProvider);
  final sorted = [...?ref.watch(credentialsProvider).value]
    ..sort((a, b) => (a.meta?.name ?? '').toLowerCase().compareTo((b.meta?.name ?? '').toLowerCase()));
  if (query.isNotEmpty) {
    return VaultView(
      folders: const [],
      credentials: sorted.where((e) {
        final m = e.meta;
        return m != null && [m.name, m.username, m.url ?? ''].any((f) => f.toLowerCase().contains(query));
      }).toList(),
    );
  }
  // A credential pointing at a folder this client does not know is shown at the top level.
  final known = {for (final f in folders) f.id};
  String? home(CredentialEntry e) => known.contains(e.folderId) ? e.folderId : null;
  return VaultView(
    folders: folderId == null ? folders : const [],
    credentials: sorted.where((e) => home(e) == folderId).toList(),
  );
});
