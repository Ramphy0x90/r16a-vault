import 'dart:io';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:pdfrx/pdfrx.dart';
import 'package:share_plus/share_plus.dart';
import 'package:tabler_icons_next/tabler_icons_next.dart' as tabler;

import '../../core/api/api_error.dart';
import '../../core/crypto/protocol.dart';
import '../../core/files/doc_temp.dart';
import '../../core/files/preview.dart';
import '../../core/theme/theme.dart';
import '../../core/ui/tabler_icon.dart';
import '../../core/vault/vault_controller.dart';
import '../credentials/credentials_controller.dart';
import 'documents_controller.dart';

/// One file. Images and PDFs preview in memory, so most files never reach the disk as
/// plaintext. Opening in another app writes a private temp copy, deleted when this screen
/// closes, on lock and at the next start (DOCUMENTS_SPEC 9.4).
class FileScreen extends ConsumerStatefulWidget {
  const FileScreen({super.key, required this.id});

  final String id;

  @override
  ConsumerState<FileScreen> createState() => _FileScreenState();
}

class _FileScreenState extends ConsumerState<FileScreen> {
  CancelToken? _cancel;
  (TransferPhase, double?)? _progress;
  Uint8List? _plain;
  PreviewKind? _kind;
  File? _export;
  String? _error;

  @override
  void dispose() {
    _cancel?.cancel();
    _drop();
    super.dispose();
  }

  void _drop() {
    _plain?.fillRange(0, _plain!.length, 0);
    _plain = null;
    _kind = null;
    DocTemp.delete(_export);
    _export = null;
  }

  Future<T?> _transfer<T>(Future<T> Function(CancelToken cancel) run) async {
    final cancel = CancelToken();
    setState(() {
      _cancel = cancel;
      _progress = (TransferPhase.downloading, null);
      _error = null;
    });
    try {
      return await run(cancel);
    } catch (e) {
      if (mounted && !cancel.isCancelled) {
        setState(
          () => _error = e is CryptoError
              ? 'This file could not be decrypted. It may be damaged or incomplete.'
              : messageFor(e),
        );
      }
      return null;
    } finally {
      if (mounted) {
        setState(() {
          _cancel = null;
          _progress = null;
        });
      }
    }
  }

  void _onProgress(TransferPhase p, double? f) {
    if (mounted) setState(() => _progress = (p, f));
  }

  Future<void> _preview(FileEntry f) async {
    final bytes = await _transfer(
      (cancel) => ref.read(documentsProvider.notifier).decryptToMemory(f, cancel: cancel, progress: _onProgress),
    );
    if (bytes == null || !mounted) return;
    setState(() {
      _plain = bytes;
      _kind = sniffPreview(bytes.length > 16 ? Uint8List.sublistView(bytes, 0, 16) : bytes);
    });
  }

  Future<void> _share(FileEntry f) async {
    final file = await _transfer(
      (cancel) => ref.read(documentsProvider.notifier).exportToTemp(f, cancel: cancel, progress: _onProgress),
    );
    if (file == null || !mounted) return;
    await DocTemp.delete(_export);
    _export = file;
    await SharePlus.instance.share(ShareParams(files: [XFile(file.path)]));
  }

  Future<void> _delete(FileEntry f) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Delete file'),
        content: Text('Delete ${f.meta?.name ?? 'this file'}? This cannot be undone.'),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('Cancel')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Theme.of(ctx).colorScheme.error),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Delete file'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      await ref.read(documentsProvider.notifier).removeFile(f.id);
      if (mounted) context.go('/documents');
    } catch (e) {
      if (mounted) setState(() => _error = messageFor(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(vaultProvider.select((s) => s.lockEpoch), (_, _) {
      _cancel?.cancel();
      setState(_drop);
    });
    final file = ref.watch(documentsProvider).value?.files.where((f) => f.id == widget.id).firstOrNull;
    final muted = Theme.of(context).extension<Tokens>()!.textMuted;
    if (file == null || file.meta == null) {
      return Scaffold(
        appBar: AppBar(title: const Text('File')),
        body: const Center(child: Text('This file is not available.')),
      );
    }
    final meta = file.meta!;
    final credentials = ref.watch(credentialsProvider).value ?? const <CredentialEntry>[];
    final busy = _cancel != null;
    return Scaffold(
      appBar: AppBar(
        title: Text(meta.name, overflow: TextOverflow.ellipsis),
        actions: [
          IconButton(tooltip: 'Delete file', icon: const TIcon(tabler.Trash()), onPressed: () => _delete(file)),
        ],
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            Text(
              [if (meta.type.isNotEmpty) meta.type, formatBytes(meta.size)].join(' · '),
              style: TextStyle(color: muted),
            ),
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                FilledButton.tonal(onPressed: busy ? null : () => _preview(file), child: const Text('Preview')),
                OutlinedButton.icon(
                  onPressed: busy ? null : () => _share(file),
                  icon: const TIcon(tabler.Share()),
                  label: const Text('Open in another app'),
                ),
                if (busy) TextButton(onPressed: () => _cancel?.cancel(), child: const Text('Cancel')),
              ],
            ),
            if (_progress case (final phase, final fraction)) ...[
              const SizedBox(height: 12),
              Text(phase == TransferPhase.decrypting ? 'Decrypting on this device' : 'Downloading'),
              const SizedBox(height: 6),
              LinearProgressIndicator(value: fraction),
            ],
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
              ),
            if (credentials.isNotEmpty) ...[
              const SizedBox(height: 16),
              DropdownButtonFormField<String?>(
                initialValue: file.row.credentialId,
                decoration: const InputDecoration(labelText: 'Attached to'),
                items: [
                  const DropdownMenuItem(value: null, child: Text('No credential')),
                  for (final c in credentials.where((c) => c.meta != null))
                    DropdownMenuItem(
                      value: c.id,
                      child: Text(c.meta!.name, overflow: TextOverflow.ellipsis),
                    ),
                ],
                onChanged: (v) async {
                  try {
                    await ref.read(documentsProvider.notifier).attach(file.id, v);
                  } catch (e) {
                    if (mounted) setState(() => _error = messageFor(e));
                  }
                },
              ),
            ],
            const SizedBox(height: 16),
            if (_plain case final bytes?)
              switch (_kind) {
                PreviewKind.image => Image.memory(
                  bytes,
                  semanticLabel: 'Preview of ${meta.name}',
                  gaplessPlayback: true,
                  errorBuilder: (_, _, _) => const Text('This image could not be shown.'),
                ),
                PreviewKind.pdf => SizedBox(
                  height: MediaQuery.sizeOf(context).height * 0.7,
                  child: PdfViewer.data(bytes, sourceName: 'preview-${file.id}'),
                ),
                _ => Text(
                  'There is no preview for this kind of file. Open it in another app instead.',
                  style: TextStyle(color: muted),
                ),
              },
            const SizedBox(height: 16),
            Text(
              'Encrypted on this device with a key of its own. Opening it in another app gives that app '
              'a copy outside Zaltys.',
              style: TextStyle(color: muted, fontSize: 12),
            ),
          ],
        ),
      ),
    );
  }
}
