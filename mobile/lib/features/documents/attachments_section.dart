import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:tabler_icons_next/tabler_icons_next.dart' as tabler;

import '../../core/files/preview.dart';
import '../../core/theme/theme.dart';
import '../../core/ui/tabler_icon.dart';
import 'documents_controller.dart';
import 'upload_flow.dart';

/// Files attached to one credential, on its details sheet. Shown only when the server has
/// file storage. Opening one goes to the file screen.
class AttachmentsSection extends ConsumerWidget {
  const AttachmentsSection({super.key, required this.credentialId});

  final String credentialId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final docs = ref.watch(documentsProvider).value;
    if (docs == null || !docs.filesEnabled) return const SizedBox.shrink();
    final files = docs.attachmentsOf(credentialId);
    final muted = Theme.of(context).extension<Tokens>()!.textMuted;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text('Attachments', style: TextStyle(color: muted, fontSize: 13)),
            ),
            TextButton(
              onPressed: () => pickAndUpload(context, ref, credentialId: credentialId),
              child: const Text('Add file'),
            ),
          ],
        ),
        if (files.isEmpty)
          Text('No files attached.', style: TextStyle(color: muted, fontSize: 13))
        else
          for (final f in files)
            ListTile(
              contentPadding: EdgeInsets.zero,
              leading: const TIcon(tabler.Paperclip()),
              title: Text(f.meta?.name ?? 'Unreadable file', maxLines: 1, overflow: TextOverflow.ellipsis),
              subtitle: Text(formatBytes(f.meta?.size ?? 0)),
              onTap: f.meta == null
                  ? null
                  : () {
                      Navigator.of(context).pop();
                      context.go('/documents/file/${f.id}');
                    },
            ),
      ],
    );
  }
}
