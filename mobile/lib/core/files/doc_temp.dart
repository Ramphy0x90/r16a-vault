import 'dart:io';
import 'dart:math';

import 'package:file_picker/file_picker.dart';
import 'package:path_provider/path_provider.dart';

/// The only place document work touches the disk (DOCUMENTS_SPEC 9.4). It lives in the app's
/// private temporary directory, which is excluded from backups, and holds ciphertext while it
/// moves and plaintext only for a hand off to another app. Everything in it is deleted when a
/// file screen closes, on lock and at the next start.
class DocTemp {
  DocTemp._();

  static const _folder = 'zaltys-docs';
  static final _random = Random.secure();

  static Future<Directory> dir() async {
    final d = Directory('${(await getTemporaryDirectory()).path}/$_folder');
    if (!await d.exists()) await d.create(recursive: true);
    return d;
  }

  /// A new path with a random name, so nothing on disk reveals what the file is.
  static Future<File> newFile(String suffix) async {
    final name = List.generate(16, (_) => _random.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
    return File('${(await dir()).path}/$name$suffix');
  }

  /// A plaintext copy for the share sheet, under the real name so the other app shows it.
  /// The random parent directory keeps parallel exports apart.
  static Future<File> namedFile(String name) async {
    final parent = await newFile('');
    await Directory(parent.path).create();
    final safe = name.replaceAll(RegExp(r'[/\\\x00]'), '_');
    return File('${parent.path}/${safe.isEmpty ? 'file' : safe}');
  }

  static Future<void> delete(FileSystemEntity? f) async {
    if (f == null) return;
    try {
      if (await f.exists()) await f.delete(recursive: true);
    } on FileSystemException {
      // Already gone, or the OS cleared the cache first.
    }
  }

  /// Removes every document file and the picker's own cache copies, which are plaintext the
  /// app did not choose to write.
  static Future<void> wipe() async {
    try {
      final d = Directory('${(await getTemporaryDirectory()).path}/$_folder');
      if (await d.exists()) await d.delete(recursive: true);
    } on Object {
      // Best effort. The next start tries again.
    }
    try {
      await FilePicker.clearTemporaryFiles();
    } on Object {
      // Not every platform keeps picker copies.
    }
  }
}
