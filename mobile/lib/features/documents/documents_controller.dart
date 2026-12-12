import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:sodium/sodium_sumo.dart' show SecureKey;
import 'package:uuid/data.dart';
import 'package:uuid/rng.dart';
import 'package:uuid/uuid.dart';

import '../../core/api/api_client.dart';
import '../../core/api/dto.dart';
import '../../core/crypto/documents.dart' as doc;
import '../../core/crypto/file_crypto.dart';
import '../../core/crypto/vault_crypto.dart';
import '../../core/files/doc_temp.dart';
import '../../core/vault/vault_controller.dart';

class NoteEntry {
  const NoteEntry({required this.id, required this.title, required this.version});

  final String id;

  /// Null when the title failed to decrypt. The row still lists so it can be deleted.
  final String? title;
  final int version;
}

class FileEntry {
  const FileEntry({required this.row, required this.meta});

  final FileRow row;

  /// Null when the meta failed to decrypt.
  final doc.FileMeta? meta;

  String get id => row.id;
  FileEntry withRow(FileRow r) => FileEntry(row: r, meta: meta);
}

/// A note opened for reading or editing, with the maps as read so an edit keeps keys a
/// newer client added.
class OpenedNote {
  const OpenedNote({required this.id, required this.meta, required this.secret, required this.version});

  final String id;
  final Map<String, dynamic> meta;
  final Map<String, dynamic> secret;
  final int version;

  String get title => meta['title'] as String;
  String get body => secret['body'] as String;
}

class DocumentsState {
  const DocumentsState({this.notes = const [], this.files = const [], this.usage});

  final List<NoteEntry> notes;
  final List<FileEntry> files;
  final StorageUsage? usage;

  bool get filesEnabled => usage?.filesEnabled ?? false;

  DocumentsState copyWith({List<NoteEntry>? notes, List<FileEntry>? files, StorageUsage? usage}) =>
      DocumentsState(notes: notes ?? this.notes, files: files ?? this.files, usage: usage ?? this.usage);

  List<FileEntry> attachmentsOf(String credentialId) => [
    for (final f in files)
      if (f.row.credentialId == credentialId) f,
  ];
}

enum TransferPhase { encrypting, uploading, downloading, decrypting }

typedef TransferProgress = void Function(TransferPhase phase, double? fraction);

/// Version 4 ids come from a cryptographic random source and reveal nothing about timing.
String _newId() => const Uuid().v4(config: const V4Options(null, CryptoRNG()));

final fileCryptoProvider = FutureProvider<FileCrypto>(
  (ref) async => FileCrypto(await ref.watch(sodiumProvider.future)),
);

final documentsProvider = AsyncNotifierProvider<DocumentsController, DocumentsState>(DocumentsController.new);

/// Decrypted note titles and file meta. Bodies and content are opened per item on demand.
/// The state is dropped on every lock and loaded again on unlock, like the credential list.
class DocumentsController extends AsyncNotifier<DocumentsState> {
  @override
  Future<DocumentsState> build() async {
    final unlocked = ref.watch(vaultProvider.select((s) => (s.lockEpoch, s.status == VaultStatus.unlocked))).$2;
    if (!unlocked) return const DocumentsState();
    final api = ref.read(apiClientProvider);
    final crypto = await ref.read(vaultCryptoProvider.future);
    final vault = ref.read(vaultProvider.notifier);
    final usage = await api.storageUsage();
    final notes = await api.listNotes();
    final files = usage.filesEnabled ? await api.listFiles() : const <FileRow>[];
    T? tryOpen<T>(T Function() fn) {
      try {
        return fn();
      } catch (_) {
        return null;
      }
    }

    return DocumentsState(
      usage: usage,
      notes: [
        for (final n in notes)
          NoteEntry(
            id: n.id,
            version: n.version,
            title: tryOpen(
              () => vault.withKey((k) => doc.openNoteMeta(crypto.sodium, k, n.id, n.meta))['title'] as String,
            ),
          ),
      ],
      files: [
        for (final f in files)
          FileEntry(
            row: f,
            meta: tryOpen(() => vault.withKey((k) => doc.openFileMeta(crypto.sodium, k, f.id, f.meta))),
          ),
      ],
    );
  }

  DocumentsState get _current => state.value ?? const DocumentsState();

  Future<void> refreshUsage() async {
    final usage = await ref.read(apiClientProvider).storageUsage();
    if (state.value != null) state = AsyncData(_current.copyWith(usage: usage));
  }

  Future<String> addNote(String title, String body) async {
    final crypto = await ref.read(vaultCryptoProvider.future);
    final id = _newId();
    final sealed = ref
        .read(vaultProvider.notifier)
        .withKey((k) => doc.sealNote(crypto.sodium, k, id, {'title': title}, {'body': body}));
    final row = await ref.read(apiClientProvider).createNote(id, sealed.meta, sealed.secret);
    state = AsyncData(
      _current.copyWith(
        notes: [
          ..._current.notes,
          NoteEntry(id: id, title: title, version: row.version),
        ],
      ),
    );
    return id;
  }

  Future<OpenedNote> openNote(String id) async {
    final crypto = await ref.read(vaultCryptoProvider.future);
    final row = await ref.read(apiClientProvider).getNote(id);
    final secret = row.secret;
    if (secret == null) throw const FormatException('note without body');
    return ref
        .read(vaultProvider.notifier)
        .withKey(
          (k) => OpenedNote(
            id: id,
            meta: doc.openNoteMeta(crypto.sodium, k, id, row.meta),
            secret: doc.openNoteSecret(crypto.sodium, k, id, secret),
            version: row.version,
          ),
        );
  }

  /// Saves against the version that was read. The server refuses a stale edit with 409.
  Future<OpenedNote> updateNote(OpenedNote opened, String title, String body) async {
    final crypto = await ref.read(vaultCryptoProvider.future);
    final meta = {...opened.meta, 'title': title};
    final secret = {...opened.secret, 'body': body};
    final sealed = ref
        .read(vaultProvider.notifier)
        .withKey((k) => doc.sealNote(crypto.sodium, k, opened.id, meta, secret));
    final row = await ref.read(apiClientProvider).updateNote(opened.id, sealed.meta, sealed.secret, opened.version);
    state = AsyncData(
      _current.copyWith(
        notes: [
          for (final n in _current.notes)
            n.id == opened.id ? NoteEntry(id: n.id, title: title, version: row.version) : n,
        ],
      ),
    );
    return OpenedNote(id: opened.id, meta: meta, secret: secret, version: row.version);
  }

  Future<void> removeNote(String id) async {
    await ref.read(apiClientProvider).deleteNote(id);
    state = AsyncData(_current.copyWith(notes: [..._current.notes.where((n) => n.id != id)]));
  }

  /// Encrypts a picked file in the isolate into a private temp file, uploads the ciphertext
  /// and completes it. A failure or cancel deletes the half made upload on the server.
  Future<FileEntry> upload({
    required String path,
    required String name,
    required int size,
    String? credentialId,
    required CancelToken cancel,
    required TransferProgress progress,
  }) async {
    final api = ref.read(apiClientProvider);
    final crypto = await ref.read(vaultCryptoProvider.future);
    final files = await ref.read(fileCryptoProvider.future);
    final vault = ref.read(vaultProvider.notifier);
    final id = _newId();
    final meta = doc.FileMeta(name: name.isEmpty ? 'Untitled' : name, type: _typeOf(name), size: size);
    final fileKey = doc.newFileKey(crypto.sodium);
    final cipher = await DocTemp.newFile('.enc');
    var created = false;
    try {
      final (wrapped, sealedMeta) = vault.withKey(
        (k) => (doc.wrapFileKey(crypto.sodium, k, id, fileKey), doc.sealFileMeta(crypto.sodium, k, id, meta)),
      );
      progress(TransferPhase.encrypting, null);
      await files.encrypt(fileKey, id, path, cipher.path);
      if (cancel.isCancelled) {
        throw DioException.requestCancelled(requestOptions: RequestOptions(), reason: 'cancelled');
      }
      final length = await cipher.length();
      if (length != doc.fileContentLength(size)) throw StateError('unexpected ciphertext size');
      await api.createFile(id: id, meta: sealedMeta, wrappedKey: wrapped, size: length, credentialId: credentialId);
      created = true;
      await api.uploadContent(
        id,
        cipher,
        length,
        cancel: cancel,
        onProgress: (sent, total) => progress(TransferPhase.uploading, total > 0 ? sent / total : null),
      );
      final row = await api.completeFile(id);
      final entry = FileEntry(row: row, meta: meta);
      state = AsyncData(_current.copyWith(files: [..._current.files, entry]));
      return entry;
    } catch (_) {
      if (created) await api.deleteFile(id).catchError((_) {});
      rethrow;
    } finally {
      fileKey.dispose();
      await DocTemp.delete(cipher);
      // The picker copies the chosen file into the app cache on Android and iOS. That copy is
      // plaintext the app never meant to keep.
      await FilePicker.clearTemporaryFiles().catchError((_) => null);
      await refreshUsage().catchError((_) {});
    }
  }

  /// Downloads the ciphertext to a private temp file and decrypts it in memory.
  Future<Uint8List> decryptToMemory(FileEntry f, {required CancelToken cancel, required TransferProgress progress}) =>
      _withCipher(f, cancel, progress, (files, key, cipher) => files.decryptToMemory(key, f.id, cipher.path));

  /// Writes a plaintext copy for another app. The caller deletes it with [DocTemp.delete]
  /// when its screen closes, and every lock and start wipes the folder too.
  Future<File> exportToTemp(FileEntry f, {required CancelToken cancel, required TransferProgress progress}) async {
    final target = await DocTemp.namedFile(f.meta?.name ?? 'file');
    await _withCipher(
      f,
      cancel,
      progress,
      (files, key, cipher) => files.decryptToFile(key, f.id, cipher.path, target.path),
    );
    return target;
  }

  Future<T> _withCipher<T>(
    FileEntry f,
    CancelToken cancel,
    TransferProgress progress,
    Future<T> Function(FileCrypto files, SecureKey key, File cipher) run,
  ) async {
    final crypto = await ref.read(vaultCryptoProvider.future);
    final files = await ref.read(fileCryptoProvider.future);
    final cipher = await DocTemp.newFile('.enc');
    final key = ref
        .read(vaultProvider.notifier)
        .withKey((k) => doc.unwrapFileKey(crypto.sodium, k, f.id, f.row.wrappedKey));
    try {
      await ref
          .read(apiClientProvider)
          .downloadContent(
            f.id,
            cipher.path,
            cancel: cancel,
            onProgress: (got, total) => progress(TransferPhase.downloading, total > 0 ? got / total : null),
          );
      progress(TransferPhase.decrypting, null);
      return await run(files, key, cipher);
    } finally {
      key.dispose();
      await DocTemp.delete(cipher);
    }
  }

  /// Attaches a file to a credential, or makes it standalone with null. Only the link changes.
  Future<void> attach(String id, String? credentialId) async {
    final row = await ref.read(apiClientProvider).attachFile(id, credentialId);
    state = AsyncData(_current.copyWith(files: [for (final f in _current.files) f.id == id ? f.withRow(row) : f]));
  }

  Future<void> removeFile(String id) async {
    await ref.read(apiClientProvider).deleteFile(id);
    state = AsyncData(_current.copyWith(files: [..._current.files.where((f) => f.id != id)]));
    await refreshUsage().catchError((_) {});
  }

  /// Mirrors the server, which deletes a credential's attachments with it.
  void forgetAttachmentsOf(String credentialId) {
    if (state.value == null) return;
    state = AsyncData(_current.copyWith(files: [..._current.files.where((f) => f.row.credentialId != credentialId)]));
  }
}

/// A display hint from the extension only. Nothing renders from it, previews sniff the bytes.
String _typeOf(String name) {
  final ext = name.contains('.') ? name.split('.').last.toLowerCase() : '';
  return switch (ext) {
    'pdf' => 'application/pdf',
    'png' => 'image/png',
    'jpg' || 'jpeg' => 'image/jpeg',
    'gif' => 'image/gif',
    'webp' => 'image/webp',
    'txt' => 'text/plain',
    _ => '',
  };
}

/// The search text, type filter and list of the Documents screen.
enum DocumentFilter { all, notes, files }

final documentQueryProvider = NotifierProvider<_Text, String>(_Text.new);
final documentFilterProvider = NotifierProvider<_Filter, DocumentFilter>(_Filter.new);

class _Text extends Notifier<String> {
  @override
  String build() {
    ref.watch(vaultProvider.select((s) => s.lockEpoch));
    return '';
  }

  void set(String v) => state = v;
}

class _Filter extends Notifier<DocumentFilter> {
  @override
  DocumentFilter build() {
    ref.watch(vaultProvider.select((s) => s.lockEpoch));
    return DocumentFilter.all;
  }

  void set(DocumentFilter v) => state = v;
}

/// One row of the Documents list, a note or a file.
sealed class DocumentItem {
  const DocumentItem();
  String get id;
  String? get title;
}

class NoteItem extends DocumentItem {
  const NoteItem(this.note);
  final NoteEntry note;
  @override
  String get id => note.id;
  @override
  String? get title => note.title;
}

class FileItem extends DocumentItem {
  const FileItem(this.file);
  final FileEntry file;
  @override
  String get id => file.id;
  @override
  String? get title => file.meta?.name;
}

final documentItemsProvider = Provider<List<DocumentItem>>((ref) {
  final s = ref.watch(documentsProvider).value ?? const DocumentsState();
  final q = ref.watch(documentQueryProvider).trim().toLowerCase();
  final f = ref.watch(documentFilterProvider);
  final items = <DocumentItem>[
    if (f != DocumentFilter.files) ...s.notes.map(NoteItem.new),
    if (f != DocumentFilter.notes) ...s.files.map(FileItem.new),
  ];
  return items.where((i) => q.isEmpty || (i.title ?? '').toLowerCase().contains(q)).toList()
    ..sort((a, b) => (a.title ?? '').toLowerCase().compareTo((b.title ?? '').toLowerCase()));
});
