/// Secure notes and encrypted files (docs/DOCUMENTS_SPEC.md section 3).
///
/// Mirrors packages/vault-core/src/document.ts and is tested against the same vectors. Notes
/// and file meta are sealed blobs under the vault key. File content uses a fresh key per
/// file and libsodium secretstream in 64 KiB chunks, the last one padded and tagged FINAL.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:sodium/sodium_sumo.dart';

import 'protocol.dart';

String noteAad(String id, String field) => 'r16a-vault:note:v1:${id.toLowerCase()}:$field';
String fileKeyAad(String id) => 'r16a-vault:filekey:v1:${id.toLowerCase()}';
String fileMetaAad(String id) => 'r16a-vault:file:v1:${id.toLowerCase()}:meta';
String fileContentAd(String id) => 'r16a-vault:file:v1:${id.toLowerCase()}:content';

const maxNoteTitle = 200;
const maxNoteBodyBytes = 30000;
const maxFileName = 255;
const maxFileDescription = 1000;

const fileContentVersion = 0x01;
const fileChunkBytes = 65536;
const fileHeaderBytes = 24;
const filePrefixBytes = 1 + fileHeaderBytes;
const fileChunkOverhead = 17;
const fileChunkCtBytes = fileChunkBytes + fileChunkOverhead;

/// Padding always adds at least one byte, so an exact multiple of 64 KiB gets a padding-only chunk.
int fileChunkCount(int plainLength) => plainLength ~/ fileChunkBytes + 1;
int fileContentLength(int plainLength) => filePrefixBytes + fileChunkCtBytes * fileChunkCount(plainLength);

class FileMeta {
  const FileMeta({required this.name, required this.type, required this.size, this.description});

  final String name;

  /// As reported by the picker. A display hint only, never used to decide how to render.
  final String type;
  final int size;
  final String? description;

  Map<String, dynamic> toJson() => {
    'name': name,
    'type': type,
    'size': size,
    if (description != null) 'description': description,
  };
}

class SealedNote {
  const SealedNote(this.meta, this.secret);
  final String meta;
  final String secret;
}

Uint8List _utf8(String s) => Uint8List.fromList(utf8.encode(s));

/// Seals both note blobs. An edit passes the maps it read, unknown keys included, so keys
/// added by a newer client survive.
SealedNote sealNote(
  Sodium sodium,
  SecureKey vaultKey,
  String id,
  Map<String, dynamic> meta,
  Map<String, dynamic> secret,
) {
  final metaPlain = _utf8(jsonEncode(meta));
  final secretPlain = _utf8(jsonEncode(secret));
  try {
    return SealedNote(
      base64.encode(seal(sodium, vaultKey, metaPlain, noteAad(id, 'meta'))),
      base64.encode(seal(sodium, vaultKey, secretPlain, noteAad(id, 'secret'))),
    );
  } finally {
    wipe(metaPlain);
    wipe(secretPlain);
  }
}

Map<String, dynamic> openNoteMeta(Sodium sodium, SecureKey vaultKey, String id, String blobB64) {
  final value = _openJson(sodium, vaultKey, noteAad(id, 'meta'), blobB64);
  if (value['title'] is! String) throw const CryptoError(CryptoErrorCode.decryptFailed);
  return value;
}

Map<String, dynamic> openNoteSecret(Sodium sodium, SecureKey vaultKey, String id, String blobB64) {
  final value = _openJson(sodium, vaultKey, noteAad(id, 'secret'), blobB64);
  if (value['body'] is! String) throw const CryptoError(CryptoErrorCode.decryptFailed);
  return value;
}

SecureKey newFileKey(Sodium sodium) => sodium.crypto.secretStream.keygen();

String wrapFileKey(Sodium sodium, SecureKey vaultKey, String id, SecureKey fileKey) =>
    fileKey.runUnlockedSync((bytes) => base64.encode(seal(sodium, vaultKey, bytes, fileKeyAad(id))));

SecureKey unwrapFileKey(Sodium sodium, SecureKey vaultKey, String id, String wrappedB64) {
  final raw = open(sodium, vaultKey, _decode(wrappedB64), fileKeyAad(id));
  try {
    if (raw.length != keyBytes) throw const CryptoError(CryptoErrorCode.decryptFailed);
    return SecureKey.fromList(sodium, raw);
  } finally {
    wipe(raw);
  }
}

String sealFileMeta(Sodium sodium, SecureKey vaultKey, String id, FileMeta meta) {
  final plain = _utf8(jsonEncode(meta.toJson()));
  try {
    return base64.encode(seal(sodium, vaultKey, plain, fileMetaAad(id)));
  } finally {
    wipe(plain);
  }
}

FileMeta openFileMeta(Sodium sodium, SecureKey vaultKey, String id, String blobB64) {
  final value = _openJson(sodium, vaultKey, fileMetaAad(id), blobB64);
  final name = value['name'];
  final size = value['size'];
  if (name is! String || size is! int || size < 0) throw const CryptoError(CryptoErrorCode.decryptFailed);
  final type = value['type'];
  final description = value['description'];
  return FileMeta(
    name: name,
    type: type is String ? type : '',
    size: size,
    description: description is String ? description : null,
  );
}

/// Encrypts a plaintext byte stream into the content format. The first event is the version
/// byte and header, then one event per 65 553 byte chunk.
Stream<Uint8List> encryptFileContent(
  Sodium sodium,
  SecureKey fileKey,
  String fileId,
  Stream<List<int>> plaintext,
) async* {
  final ad = _utf8(fileContentAd(fileId));
  final messages = StreamController<SecretStreamPlainMessage>();
  final cipher = sodium.crypto.secretStream.pushEx(messageStream: messages.stream, key: fileKey);

  // Feeding runs concurrently with reading the cipher stream. A full block is only pushed
  // once more data proves it is not the last, because the last block carries the padding.
  Future<void> feed() async {
    final pending = Uint8List(fileChunkBytes);
    var filled = 0;
    try {
      await for (final slice in plaintext) {
        var offset = 0;
        while (offset < slice.length) {
          if (filled == fileChunkBytes) {
            messages.add(SecretStreamPlainMessage(Uint8List.fromList(pending), additionalData: ad));
            filled = 0;
          }
          final take = (fileChunkBytes - filled).clamp(0, slice.length - offset);
          pending.setRange(filled, filled + take, slice, offset);
          filled += take;
          offset += take;
        }
      }
      if (filled == fileChunkBytes) {
        messages.add(SecretStreamPlainMessage(Uint8List.fromList(pending), additionalData: ad));
        filled = 0;
      }
      final last = sodium.pad(Uint8List.sublistView(pending, 0, filled), fileChunkBytes);
      messages.add(SecretStreamPlainMessage(last, additionalData: ad, tag: SecretStreamMessageTag.finalPush));
    } catch (e, s) {
      messages.addError(e, s);
    } finally {
      wipe(pending);
      await messages.close();
    }
  }

  unawaited(feed());
  var first = true;
  await for (final m in cipher) {
    if (first) {
      first = false;
      if (m.message.length != fileHeaderBytes) throw const CryptoError(CryptoErrorCode.badEnvelope);
      yield Uint8List.fromList([fileContentVersion, ...m.message]);
    } else {
      yield m.message;
    }
  }
}

/// Decrypts the content format from a byte stream of any slicing. Emits plaintext as it is
/// authenticated, but the stream only completes without error when exactly one FINAL chunk
/// ended it, so callers must discard everything they received if it ends with an error.
Stream<Uint8List> decryptFileContent(
  Sodium sodium,
  SecureKey fileKey,
  String fileId,
  Stream<List<int>> ciphertext,
) async* {
  final ad = _utf8(fileContentAd(fileId));
  final chunks = StreamController<SecretStreamCipherMessage>();

  Future<void> split() async {
    final buffer = Uint8List(fileChunkCtBytes);
    var filled = 0;
    var prefixDone = false;
    try {
      await for (final slice in ciphertext) {
        var offset = 0;
        while (offset < slice.length) {
          final want = prefixDone ? fileChunkCtBytes : filePrefixBytes;
          final take = (want - filled).clamp(0, slice.length - offset);
          buffer.setRange(filled, filled + take, slice, offset);
          filled += take;
          offset += take;
          if (filled < want) break;
          filled = 0;
          if (!prefixDone) {
            if (buffer[0] != fileContentVersion) throw const CryptoError(CryptoErrorCode.badEnvelope);
            chunks.add(SecretStreamCipherMessage(Uint8List.fromList(buffer.sublist(1, filePrefixBytes))));
            prefixDone = true;
          } else {
            chunks.add(SecretStreamCipherMessage(Uint8List.fromList(buffer), additionalData: ad));
          }
        }
      }
      if (filled != 0 || !prefixDone) throw const CryptoError(CryptoErrorCode.decryptFailed);
    } catch (e, s) {
      chunks.addError(e, s);
    } finally {
      await chunks.close();
    }
  }

  unawaited(split());
  var finished = false;
  try {
    await for (final m in sodium.crypto.secretStream.pullEx(cipherStream: chunks.stream, key: fileKey)) {
      if (finished) throw const CryptoError(CryptoErrorCode.decryptFailed);
      if (m.tag == SecretStreamMessageTag.message) {
        yield m.message;
      } else if (m.tag == SecretStreamMessageTag.finalPush) {
        finished = true;
        try {
          yield sodium.unpad(m.message, fileChunkBytes);
        } on Object {
          throw const CryptoError(CryptoErrorCode.decryptFailed);
        } finally {
          wipe(m.message);
        }
      } else {
        wipe(m.message);
        throw const CryptoError(CryptoErrorCode.decryptFailed);
      }
    }
  } on CryptoError {
    rethrow;
  } on Object {
    // Authentication failures, a missing FINAL and data after FINAL all surface here as
    // sodium or state errors, and are reported the same way.
    throw const CryptoError(CryptoErrorCode.decryptFailed);
  }
  if (!finished) throw const CryptoError(CryptoErrorCode.decryptFailed);
}

Map<String, dynamic> _openJson(Sodium sodium, SecureKey key, String aad, String blobB64) {
  final plain = open(sodium, key, _decode(blobB64), aad);
  try {
    final value = jsonDecode(utf8.decode(plain));
    if (value is! Map<String, dynamic>) throw const CryptoError(CryptoErrorCode.decryptFailed);
    return value;
  } on CryptoError {
    rethrow;
  } on FormatException {
    throw const CryptoError(CryptoErrorCode.decryptFailed);
  } finally {
    wipe(plain);
  }
}

Uint8List _decode(String b64) {
  try {
    return base64.decode(b64);
  } on FormatException {
    throw const CryptoError(CryptoErrorCode.badEnvelope);
  }
}
