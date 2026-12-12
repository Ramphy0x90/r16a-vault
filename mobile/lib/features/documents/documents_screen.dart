import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:tabler_icons_next/tabler_icons_next.dart' as tabler;

import '../../core/api/api_error.dart';
import '../../core/files/preview.dart';
import '../../core/theme/theme.dart';
import '../../core/ui/tabler_icon.dart';
import '../credentials/credentials_controller.dart';
import 'documents_controller.dart';
import 'upload_flow.dart';

/// Notes and files in one list with search and a type filter.
class DocumentsScreen extends ConsumerWidget {
  const DocumentsScreen({super.key});

  Future<void> _add(BuildContext context, WidgetRef ref, bool filesEnabled) async {
    if (!filesEnabled) {
      context.go('/documents/note/new');
      return;
    }
    final choice = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: const TIcon(tabler.FileText()),
              title: const Text('New note'),
              onTap: () => Navigator.of(ctx).pop('note'),
            ),
            ListTile(
              leading: const TIcon(tabler.Upload()),
              title: const Text('Upload file'),
              onTap: () => Navigator.of(ctx).pop('file'),
            ),
          ],
        ),
      ),
    );
    if (!context.mounted) return;
    if (choice == 'note') context.go('/documents/note/new');
    if (choice == 'file') {
      final id = await pickAndUpload(context, ref);
      if (id != null && context.mounted) context.go('/documents/file/$id');
    }
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final docs = ref.watch(documentsProvider);
    final items = ref.watch(documentItemsProvider);
    final filter = ref.watch(documentFilterProvider);
    final query = ref.watch(documentQueryProvider);
    final filesEnabled = docs.value?.filesEnabled ?? false;
    final credentialNames = {
      for (final c in ref.watch(credentialsProvider).value ?? const <CredentialEntry>[]) c.id: c.meta?.name,
    };
    final muted = Theme.of(context).extension<Tokens>()!.textMuted;
    return Scaffold(
      appBar: AppBar(title: const Text('Documents')),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: docs.hasValue ? () => _add(context, ref, filesEnabled) : null,
        icon: const TIcon(tabler.Plus()),
        label: const Text('Add'),
      ),
      body: switch (docs) {
        AsyncError(:final error) => Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(messageFor(error), textAlign: TextAlign.center),
                const SizedBox(height: 12),
                OutlinedButton(onPressed: () => ref.invalidate(documentsProvider), child: const Text('Try again')),
              ],
            ),
          ),
        ),
        AsyncData(:final value) when value.notes.isEmpty && value.files.isEmpty => Center(
          child: Padding(
            padding: const EdgeInsets.all(32),
            child: Text(
              'No documents yet. Keep recovery codes, keys and important files here. Everything is encrypted on this device first.',
              textAlign: TextAlign.center,
              style: TextStyle(color: muted),
            ),
          ),
        ),
        AsyncData() => Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
              child: TextField(
                decoration: const InputDecoration(prefixIcon: TIcon(tabler.Search()), hintText: 'Search'),
                autocorrect: false,
                enableSuggestions: false,
                onChanged: ref.read(documentQueryProvider.notifier).set,
              ),
            ),
            if (filesEnabled)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Wrap(
                  spacing: 8,
                  children: [
                    for (final (f, label) in const [
                      (DocumentFilter.all, 'All'),
                      (DocumentFilter.notes, 'Notes'),
                      (DocumentFilter.files, 'Files'),
                    ])
                      ChoiceChip(
                        label: Text(label),
                        selected: filter == f,
                        onSelected: (_) => ref.read(documentFilterProvider.notifier).set(f),
                      ),
                  ],
                ),
              ),
            Expanded(
              child: items.isEmpty
                  ? Center(
                      child: Text(
                        query.trim().isEmpty ? 'Nothing here yet.' : 'Nothing matches "$query".',
                        style: TextStyle(color: muted),
                      ),
                    )
                  : ListView.builder(
                      padding: const EdgeInsets.only(bottom: 96),
                      itemCount: items.length,
                      itemBuilder: (context, i) => _Tile(item: items[i], credentialNames: credentialNames),
                    ),
            ),
          ],
        ),
        _ => const Center(child: CircularProgressIndicator(semanticsLabel: 'Decrypting your documents')),
      },
    );
  }
}

class _Tile extends StatelessWidget {
  const _Tile({required this.item, required this.credentialNames});

  final DocumentItem item;
  final Map<String, String?> credentialNames;

  @override
  Widget build(BuildContext context) {
    final title = item.title;
    final (Widget icon, String subtitle, String route) = switch (item) {
      NoteItem() => (const TIcon(tabler.FileText()), 'Secure note', '/documents/note/${item.id}'),
      FileItem(:final file) => (
        file.meta?.type.startsWith('image/') == true ? const TIcon(tabler.Photo()) : const TIcon(tabler.File()),
        [
          formatBytes(file.meta?.size ?? 0),
          if (file.row.credentialId case final c?) 'Attached to ${credentialNames[c] ?? 'a credential'}',
        ].join(' · '),
        '/documents/file/${item.id}',
      ),
    };
    if (title == null) {
      return ListTile(
        leading: TIcon(const tabler.AlertTriangle(), color: Theme.of(context).colorScheme.error),
        title: const Text('Unreadable item'),
        subtitle: const Text('Could not be decrypted, it may have been tampered with.'),
      );
    }
    return ListTile(
      leading: icon,
      title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: Text(subtitle, maxLines: 1, overflow: TextOverflow.ellipsis),
      onTap: () => context.go(route),
    );
  }
}
