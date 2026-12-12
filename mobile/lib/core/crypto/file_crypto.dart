import 'dart:io';
import 'dart:typed_data';

import 'package:sodium/sodium_sumo.dart';

import 'documents.dart';
import 'protocol.dart';

/// File content crypto in a background isolate. Both sides stream from file to file in 64 KiB
/// chunks, so neither isolate holds a whole file unless the caller asks for the plaintext in
/// memory for a preview. The file key crosses into the isolate as a secure key.
class FileCrypto {
  const FileCrypto(this.sodium);

  final SodiumSumo sodium;

  Future<void> encrypt(SecureKey fileKey, String fileId, String plainPath, String cipherPath) => _guard(
    sodium.runIsolated((keys, _) async {
      final s = await SodiumSumoInit.init();
      final out = File(cipherPath).openWrite();
      try {
        await for (final c in encryptFileContent(s, keys.first, fileId, File(plainPath).openRead())) {
          out.add(c);
        }
      } finally {
        await out.close();
      }
    }, secureKeys: [fileKey]),
  );

  /// Decrypts into a file. On any failure the partial output is deleted, so a truncated or
  /// tampered file never leaves plaintext behind.
  Future<void> decryptToFile(SecureKey fileKey, String fileId, String cipherPath, String plainPath) => _guard(
    sodium.runIsolated((keys, _) async {
      final s = await SodiumSumoInit.init();
      final target = File(plainPath);
      final out = target.openWrite();
      var ok = false;
      try {
        await for (final p in decryptFileContent(s, keys.first, fileId, File(cipherPath).openRead())) {
          out.add(p);
        }
        ok = true;
      } finally {
        await out.close();
        if (!ok && await target.exists()) await target.delete();
      }
    }, secureKeys: [fileKey]),
  );

  /// Decrypts into memory for an in-app preview, so no plaintext touches the disk.
  Future<Uint8List> decryptToMemory(SecureKey fileKey, String fileId, String cipherPath) => _guard(
    sodium.runIsolated((keys, _) async {
      final s = await SodiumSumoInit.init();
      final out = BytesBuilder(copy: false);
      await for (final p in decryptFileContent(s, keys.first, fileId, File(cipherPath).openRead())) {
        out.add(p);
      }
      return out.takeBytes();
    }, secureKeys: [fileKey]),
  );

  /// Errors from the isolate are reported as one decryption failure, like every blob error.
  Future<T> _guard<T>(Future<T> run) async {
    try {
      return await run;
    } on CryptoError {
      rethrow;
    } on Object {
      throw const CryptoError(CryptoErrorCode.decryptFailed);
    }
  }
}
