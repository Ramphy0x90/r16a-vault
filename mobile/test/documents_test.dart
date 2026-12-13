import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:r16a_vault/core/api/api_client.dart';
import 'package:r16a_vault/core/api/dto.dart';
import 'package:r16a_vault/core/crypto/documents.dart' as doc;
import 'package:r16a_vault/core/crypto/file_crypto.dart';
import 'package:r16a_vault/core/crypto/protocol.dart';
import 'package:r16a_vault/core/crypto/vault_crypto.dart';
import 'package:r16a_vault/core/files/preview.dart';
import 'package:r16a_vault/core/session/token_store.dart';
import 'package:r16a_vault/core/vault/vault_controller.dart';
import 'package:r16a_vault/features/documents/documents_controller.dart';
import 'package:sodium/sodium_sumo.dart';

StorageUsage _usage({bool filesEnabled = true}) => StorageUsage.fromJson({
  'filesEnabled': filesEnabled,
  'bytesUsed': 0,
  'bytesQuota': 1000,
  'maxFileBytes': 100,
  'fileCount': 0,
  'maxFiles': 10,
  'noteCount': 0,
  'maxNotes': 10,
});

/// Serves fixed notes and files and records note updates.
class _FakeApi extends ApiClient {
  _FakeApi(this.notes, this.files, {this.filesEnabled = true})
    : super(baseUrl: 'http://localhost', tokens: TokenStore(const FlutterSecureStorage()), onExpired: _noop);

  final List<Map<String, dynamic>> notes;
  final List<FileRow> files;
  final bool filesEnabled;
  final updates = <Map<String, dynamic>>[];
  var listedFiles = false;

  @override
  Future<StorageUsage> storageUsage() async => _usage(filesEnabled: filesEnabled);

  @override
  Future<List<NoteRow>> listNotes() async => [
    for (final n in notes) NoteRow.fromJson({...n}..remove('secret')),
  ];

  @override
  Future<NoteRow> getNote(String id) async => NoteRow.fromJson(notes.firstWhere((n) => n['id'] == id));

  @override
  Future<NoteRow> updateNote(String id, String meta, String secret, int version) async {
    updates.add({'id': id, 'meta': meta, 'secret': secret, 'version': version});
    return NoteRow.fromJson({'id': id, 'meta': meta, 'secret': secret, 'version': version + 1});
  }

  @override
  Future<List<FileRow>> listFiles() async {
    listedFiles = true;
    return files;
  }
}

void _noop() {}

void main() {
  late SodiumSumo sodium;
  setUpAll(() async => sodium = await SodiumSumoInit.init());

  test('only magic bytes decide what may be previewed', () {
    Uint8List b(List<int> x) => Uint8List.fromList([...x, ...List.filled(16, 0)]);
    Uint8List t(String s) => Uint8List.fromList(s.padRight(16).codeUnits);
    expect(sniffPreview(b([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), PreviewKind.image);
    expect(sniffPreview(b([0xff, 0xd8, 0xff, 0xe0])), PreviewKind.image);
    expect(sniffPreview(t('GIF89a')), PreviewKind.image);
    expect(sniffPreview(t('RIFF\x00\x00\x00\x00WEBP')), PreviewKind.image);
    expect(sniffPreview(t('%PDF-1.7')), PreviewKind.pdf);
    for (final s in ['<svg xmlns=', '<!doctype html>', '<html>', 'RIFF\x00\x00\x00\x00WAVE']) {
      expect(sniffPreview(t(s)), PreviewKind.none, reason: s);
    }
    expect(formatBytes(25 * 1024 * 1024), '25 MB');
  });

  test('the isolate round trips a file and leaves no plaintext from a tampered one', () async {
    final dir = await Directory.systemTemp.createTemp('zaltys-test');
    addTearDown(() => dir.delete(recursive: true));
    final files = FileCrypto(sodium);
    const id = '0192f6c8-0000-4000-8000-0000000000bb';
    final plain = Uint8List.fromList([for (var i = 0; i < 150000; i++) (i * 13) & 0xff]);
    final input = File('${dir.path}/in')..writeAsBytesSync(plain);
    final cipher = File('${dir.path}/ct');
    final key = doc.newFileKey(sodium);
    await files.encrypt(key, id, input.path, cipher.path);
    expect(cipher.lengthSync(), doc.fileContentLength(plain.length));
    expect(await files.decryptToMemory(key, id, cipher.path), plain);

    final out = File('${dir.path}/out');
    await files.decryptToFile(key, id, cipher.path, out.path);
    expect(out.readAsBytesSync(), plain);

    final cut = File('${dir.path}/cut')..writeAsBytesSync(cipher.readAsBytesSync().sublist(0, cipher.lengthSync() - 1));
    final leaked = File('${dir.path}/leaked');
    await expectLater(files.decryptToFile(key, id, cut.path, leaked.path), throwsA(isA<CryptoError>()));
    expect(leaked.existsSync(), isFalse, reason: 'partial plaintext is deleted');
    await expectLater(files.decryptToMemory(key, 'another-id', cipher.path), throwsA(isA<CryptoError>()));
  });

  test('lists notes and files, edits against the version read and keeps unknown keys', () async {
    final crypto = VaultCrypto(sodium);
    final key = SecureKey.random(sodium, 32);
    const noteId = '0192f6c8-9e41-4c3b-a7d2-6f1b3c8e5a42';
    const fileId = '0192f6c8-a5b7-4d2e-9f13-7a2c4e6b8d53';
    const cred = '0192f6c8-4b2a-4e7d-9a51-3c9e1d7b2a10';
    final sealed = doc.sealNote(sodium, key, noteId, {'title': 'Codes', 'colour': 'green'}, {'body': 'abcd'});
    final fileKey = doc.newFileKey(sodium);
    final api = _FakeApi(
      [
        {'id': noteId, 'meta': sealed.meta, 'secret': sealed.secret, 'version': 3},
      ],
      [
        FileRow.fromJson({
          'id': fileId,
          'meta': doc.sealFileMeta(sodium, key, fileId, const doc.FileMeta(name: 'Contract.pdf', type: '', size: 9)),
          'wrappedKey': doc.wrapFileKey(sodium, key, fileId, fileKey),
          'size': 65578,
          'credentialId': cred,
          'state': 'complete',
        }),
      ],
    );
    final container = ProviderContainer(
      overrides: [apiClientProvider.overrideWithValue(api), vaultCryptoProvider.overrideWith((ref) async => crypto)],
    );
    addTearDown(container.dispose);
    container.listen(documentsProvider, (_, _) {}, fireImmediately: true);
    container.read(vaultProvider.notifier).setUnlocked('alice', SecureKey.fromList(sodium, key.extractBytes()));
    final state = await container.read(documentsProvider.future);

    expect(state.notes.single.title, 'Codes');
    expect(state.attachmentsOf(cred).single.meta!.name, 'Contract.pdf');
    expect([for (final i in container.read(documentItemsProvider)) i.title], ['Codes', 'Contract.pdf']);
    container.read(documentQueryProvider.notifier).set('contract');
    expect(container.read(documentItemsProvider).single.id, fileId);

    final controller = container.read(documentsProvider.notifier);
    final opened = await controller.openNote(noteId);
    expect(opened.body, 'abcd');
    final saved = await controller.updateNote(opened, 'Codes v2', 'efgh');
    expect(api.updates.single['version'], 3);
    expect(saved.version, 4);
    final meta = doc.openNoteMeta(sodium, key, noteId, api.updates.single['meta'] as String);
    expect(meta, {'title': 'Codes v2', 'colour': 'green'});

    controller.forgetAttachmentsOf(cred);
    expect(container.read(documentsProvider).value!.files, isEmpty);

    container.read(vaultProvider.notifier).lock();
    expect((await container.read(documentsProvider.future)).notes, isEmpty);
    expect(container.read(documentQueryProvider), '');
  });

  test('does not ask for files when the server has no storage, and notes keep working', () async {
    final key = SecureKey.random(sodium, 32);
    const noteId = '0192f6c8-9e41-4c3b-a7d2-6f1b3c8e5a43';
    final sealed = doc.sealNote(sodium, key, noteId, {'title': 'Codes'}, {'body': 'abcd'});
    final api = _FakeApi(
      [
        {'id': noteId, 'meta': sealed.meta, 'secret': sealed.secret, 'version': 3},
      ],
      const [],
      filesEnabled: false,
    );
    final container = ProviderContainer(
      overrides: [
        apiClientProvider.overrideWithValue(api),
        vaultCryptoProvider.overrideWith((ref) async => VaultCrypto(sodium)),
      ],
    );
    addTearDown(container.dispose);
    container.listen(documentsProvider, (_, _) {}, fireImmediately: true);
    container.read(vaultProvider.notifier).setUnlocked('alice', SecureKey.fromList(sodium, key.extractBytes()));
    final state = await container.read(documentsProvider.future);
    expect(state.filesEnabled, isFalse);
    expect(api.listedFiles, isFalse);
    expect(state.notes.single.title, 'Codes');
    final controller = container.read(documentsProvider.notifier);
    final opened = await controller.openNote(noteId);
    expect(opened.body, 'abcd');
    final saved = await controller.updateNote(opened, 'Codes v2', 'efgh');
    expect(saved.version, 4);
  });
}
