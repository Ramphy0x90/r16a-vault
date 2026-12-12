import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api/api_error.dart';
import '../../core/files/preview.dart';
import '../../core/theme/theme.dart';
import '../documents/documents_controller.dart';

/// Encrypted storage used against the quota. The figure counts ciphertext, which is what the
/// server stores, and includes uploads that are still running.
class StorageSection extends ConsumerWidget {
  const StorageSection({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final muted = Theme.of(context).extension<Tokens>()!.textMuted;
    return switch (ref.watch(documentsProvider)) {
      AsyncData(value: DocumentsState(usage: final u?)) when u.filesEnabled => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('${formatBytes(u.bytesUsed)} of ${formatBytes(u.bytesQuota)} used'),
          const SizedBox(height: 8),
          LinearProgressIndicator(
            value: u.bytesQuota > 0 ? (u.bytesUsed / u.bytesQuota).clamp(0, 1) : 0,
            semanticsLabel: 'Storage used',
            semanticsValue: '${formatBytes(u.bytesUsed)} of ${formatBytes(u.bytesQuota)}',
          ),
          const SizedBox(height: 8),
          Text(
            '${u.fileCount} of ${u.maxFiles} files, ${u.noteCount} of ${u.maxNotes} notes. '
            'Files up to ${formatBytes(u.maxFileBytes)} each.',
            style: TextStyle(color: muted, fontSize: 13),
          ),
        ],
      ),
      AsyncData(value: DocumentsState(usage: final u?)) => Text(
        '${u.noteCount} of ${u.maxNotes} notes. File storage is not set up on this server.',
        style: TextStyle(color: muted, fontSize: 13),
      ),
      AsyncError(:final error) => Text(messageFor(error), style: TextStyle(color: muted)),
      _ => const LinearProgressIndicator(),
    };
  }
}
