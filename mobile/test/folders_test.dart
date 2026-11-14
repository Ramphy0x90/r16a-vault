import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:r16a_vault/core/api/api_client.dart';
import 'package:r16a_vault/core/api/dto.dart';
import 'package:r16a_vault/core/crypto/protocol.dart';
import 'package:r16a_vault/core/crypto/vault_crypto.dart';
import 'package:r16a_vault/core/session/token_store.dart';
import 'package:r16a_vault/core/vault/vault_controller.dart';
import 'package:r16a_vault/features/credentials/credentials_controller.dart';
import 'package:sodium/sodium_sumo.dart';

/// Serves fixed credentials and folders, and records folder deletions.
class _FakeApi extends ApiClient {
  _FakeApi(this.rows, this.folders)
    : super(baseUrl: 'http://localhost', tokens: TokenStore(const FlutterSecureStorage()), onExpired: _noop);

  final List<CredentialRow> rows;
  final List<FolderRow> folders;
  final deleted = <String>[];

  @override
  Future<List<CredentialRow>> listCredentials() async => rows;

  @override
  Future<List<FolderRow>> listFolders() async => folders;

  @override
  Future<void> deleteFolder(String id) async => deleted.add(id);
}

void _noop() {}

void main() {
  late SodiumSumo sodium;
  setUpAll(() async => sodium = await SodiumSumoInit.init());

  test('groups credentials by folder, searches across them and survives a folder delete', () async {
    final crypto = VaultCrypto(sodium);
    final key = SecureKey.random(sodium, 32);
    const work = '0192f6c8-7d3e-4b1a-8c62-5e0f2a9d4b31';
    const unknown = '0192f6c8-0000-4000-8000-000000000001';
    CredentialRow row(String id, String name, String? folderId) {
      final sealed = crypto.sealCredential(
        key,
        id,
        CredentialMeta(name: name, url: null, username: 'alice'),
        const CredentialSecret(password: 'pw', mfaSecret: null),
      );
      return CredentialRow.fromJson({'id': id, 'meta': sealed.meta, 'secret': sealed.secret, 'folderId': folderId});
    }

    final api = _FakeApi(
      [
        row('0192f6c8-4b2a-4e7d-9a51-3c9e1d7b2a10', 'Mail', work),
        row('0192f6c8-4b2a-4e7d-9a51-3c9e1d7b2a11', 'Bank', null),
        row('0192f6c8-4b2a-4e7d-9a51-3c9e1d7b2a12', 'Lost', unknown),
      ],
      [
        FolderRow.fromJson({'id': work, 'name': crypto.sealFolderName(key, work, 'Work')}),
      ],
    );
    final container = ProviderContainer(
      overrides: [apiClientProvider.overrideWithValue(api), vaultCryptoProvider.overrideWith((ref) async => crypto)],
    );
    addTearDown(container.dispose);
    container.listen(credentialsProvider, (_, _) {}, fireImmediately: true);
    container.listen(foldersProvider, (_, _) {}, fireImmediately: true);
    container.read(vaultProvider.notifier).setUnlocked('alice', SecureKey.fromList(sodium, key.extractBytes()));
    await container.read(credentialsProvider.future);
    await container.read(foldersProvider.future);

    final top = container.read(vaultViewProvider(null));
    expect(top.folders.single.name, 'Work');
    expect(top.folders.single.count, 1);
    expect([for (final e in top.credentials) e.meta!.name], ['Bank', 'Lost'], reason: 'unknown folder shows at top');
    expect([for (final e in container.read(vaultViewProvider(work)).credentials) e.meta!.name], ['Mail']);

    container.read(credentialQueryProvider.notifier).set('mail');
    final found = container.read(vaultViewProvider(null));
    expect(found.folders, isEmpty);
    expect(found.credentials.single.meta!.name, 'Mail');
    container.read(credentialQueryProvider.notifier).set('');

    await container.read(foldersProvider.notifier).remove(work);
    expect(api.deleted, [work]);
    expect(container.read(folderListProvider), isEmpty);
    expect(container.read(vaultViewProvider(null)).credentials, hasLength(3));
  });

  test('folder names refuse to open under another folder id', () {
    final crypto = VaultCrypto(sodium);
    final key = SecureKey.random(sodium, 32);
    final blob = crypto.sealFolderName(key, '0192f6c8-7d3e-4b1a-8c62-5e0f2a9d4b31', 'Work');
    expect(crypto.openFolderName(key, '0192f6c8-7d3e-4b1a-8c62-5e0f2a9d4b31', blob), 'Work');
    expect(() => crypto.openFolderName(key, '0192f6c8-7d3e-4b1a-8c62-5e0f2a9d4b32', blob), throwsA(isA<CryptoError>()));
  });
}
