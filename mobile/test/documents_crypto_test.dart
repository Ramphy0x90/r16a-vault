import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart' show sha256;
import 'package:flutter_test/flutter_test.dart';
import 'package:r16a_vault/core/crypto/documents.dart';
import 'package:r16a_vault/core/crypto/protocol.dart';
import 'package:sodium/sodium_sumo.dart';

String hex(List<int> b) => b.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
Uint8List unhex(String h) =>
    Uint8List.fromList([for (var i = 0; i < h.length; i += 2) int.parse(h.substring(i, i + 2), radix: 16)]);
Uint8List rulePlain(int len) => Uint8List.fromList([for (var i = 0; i < len; i++) (i * 31 + 7) & 0xff]);

Stream<List<int>> sliced(Uint8List bytes, int size) async* {
  for (var i = 0; i < bytes.length; i += size) {
    yield Uint8List.sublistView(bytes, i, (i + size).clamp(0, bytes.length));
  }
}

void main() {
  late SodiumSumo sodium;
  final vectors = jsonDecode(File('../shared/crypto-test-vectors.json').readAsStringSync()) as Map<String, dynamic>;
  final note = vectors['note'] as Map<String, dynamic>;
  final fc = vectors['fileContent'] as Map<String, dynamic>;
  Uint8List bin(Map<String, dynamic> e) => File('../shared/${e['file']}').readAsBytesSync();

  setUpAll(() async {
    sodium = await SodiumSumoInit.init();
  });

  SecureKey key(String h) => SecureKey.fromList(sodium, unhex(h));

  Future<Uint8List> decrypt(Uint8List ct, String id, {int slice = 7777}) async {
    final out = BytesBuilder();
    await for (final p in decryptFileContent(sodium, key(fc['fileKeyHex'] as String), id, sliced(ct, slice))) {
      out.add(p);
    }
    return out.takeBytes();
  }

  test('note blobs match byte for byte and open', () {
    final vk = key(note['vaultKeyHex'] as String);
    for (final field in ['meta', 'secret']) {
      final v = note[field] as Map<String, dynamic>;
      expect(v['aad'], noteAad(note['noteId'] as String, field));
      final blob = sealWithNonce(
        sodium,
        vk,
        Uint8List.fromList(utf8.encode(v['plaintext'] as String)),
        v['aad'] as String,
        unhex(v['nonceHex'] as String),
      );
      expect(hex(blob), v['blobHex']);
    }
    final meta = openNoteMeta(
      sodium,
      vk,
      note['noteId'] as String,
      base64.encode(unhex(note['meta']['blobHex'] as String)),
    );
    expect(meta['title'], jsonDecode(note['meta']['plaintext'] as String)['title']);
  });

  test('file key wrap and file meta match byte for byte', () {
    final k = vectors['fileKey'] as Map<String, dynamic>;
    final vk = key(k['vaultKeyHex'] as String);
    expect(k['aad'], fileKeyAad(k['fileId'] as String));
    final wrapped = sealWithNonce(
      sodium,
      vk,
      unhex(k['fileKeyHex'] as String),
      k['aad'] as String,
      unhex(k['nonceHex'] as String),
    );
    expect(hex(wrapped), k['blobHex']);
    final unwrapped = unwrapFileKey(sodium, vk, k['fileId'] as String, base64.encode(wrapped));
    expect(hex(unwrapped.extractBytes()), k['fileKeyHex']);

    final m = vectors['fileMeta'] as Map<String, dynamic>;
    expect(m['aad'], fileMetaAad(m['fileId'] as String));
    final blob = sealWithNonce(
      sodium,
      vk,
      Uint8List.fromList(utf8.encode(m['plaintext'] as String)),
      m['aad'] as String,
      unhex(m['nonceHex'] as String),
    );
    expect(hex(blob), m['blobHex']);
    final meta = openFileMeta(sodium, vk, m['fileId'] as String, base64.encode(blob));
    expect(meta.toJson(), jsonDecode(m['plaintext'] as String));
  });

  test('every negative blob case is refused', () {
    final n = vectors['negative'] as Map<String, dynamic>;
    final vk = key(n['vaultKeyHex'] as String);
    for (final c in (n['cases'] as List).cast<Map<String, dynamic>>()) {
      expect(
        () => open(sodium, vk, unhex(c['blobHex'] as String), c['aad'] as String),
        throwsA(isA<CryptoError>()),
        reason: c['name'] as String,
      );
    }
  });

  test('multi-chunk and empty streams decrypt', () async {
    for (final name in ['multiChunk', 'empty']) {
      final e = fc[name] as Map<String, dynamic>;
      final ct = bin(e);
      expect(hex(sha256.convert(ct).bytes), e['ciphertextSha256Hex']);
      expect(ct.length, fileContentLength(e['plaintextLength'] as int));
      final plain = await decrypt(ct, fc['fileId'] as String);
      expect(plain.length, e['plaintextLength']);
      expect(hex(sha256.convert(plain).bytes), e['plaintextSha256Hex']);
    }
  });

  test('a stream without FINAL is refused', () async {
    await expectLater(
      decrypt(bin(fc['noFinal'] as Map<String, dynamic>), fc['fileId'] as String),
      throwsA(isA<CryptoError>()),
    );
  });

  group('tampered streams are refused', () {
    Uint8List base() => bin(fc['multiChunk'] as Map<String, dynamic>);
    Uint8List chunk(Uint8List b, int i) =>
        Uint8List.sublistView(b, 25 + i * fileChunkCtBytes, 25 + (i + 1) * fileChunkCtBytes);
    final id = fc['fileId'] as String;
    final cases = <String, (Uint8List, String) Function()>{
      'drop-last-chunk': () => (Uint8List.sublistView(base(), 0, base().length - fileChunkCtBytes), id),
      'drop-last-byte': () => (Uint8List.sublistView(base(), 0, base().length - 1), id),
      'append-byte': () => (Uint8List.fromList([...base(), 0]), id),
      'swap-chunks-0-1': () {
        final b = base();
        return (Uint8List.fromList([...b.sublist(0, 25), ...chunk(b, 1), ...chunk(b, 0), ...chunk(b, 2)]), id);
      },
      'wrong-file-id': () => (base(), note['noteId'] as String),
      'version-0x02': () => (Uint8List.fromList([0x02, ...base().sublist(1)]), id),
    };
    for (final name in (fc['negativeTransforms'] as List).cast<String>()) {
      test(name, () async {
        final (ct, fileId) = cases[name]!();
        await expectLater(decrypt(ct, fileId), throwsA(isA<CryptoError>()));
      });
    }
  });

  test('round trips awkward sizes with the declared length', () async {
    const id = '0192f6c8-0000-4000-8000-000000000001';
    for (final len in [0, 1, fileChunkBytes - 1, fileChunkBytes, fileChunkBytes + 1, 3 * fileChunkBytes]) {
      final k = newFileKey(sodium);
      final plain = rulePlain(len);
      final ct = BytesBuilder();
      await for (final c in encryptFileContent(sodium, k, id, sliced(plain, 5000))) {
        ct.add(c);
      }
      final bytes = ct.takeBytes();
      expect(bytes.length, fileContentLength(len), reason: 'length for $len');
      final out = BytesBuilder();
      await for (final p in decryptFileContent(sodium, k, id, sliced(bytes, 4096))) {
        out.add(p);
      }
      expect(out.takeBytes(), plain);
    }
  });
}
