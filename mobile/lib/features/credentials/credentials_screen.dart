import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:tabler_icons_next/tabler_icons_next.dart' as tabler;

import '../../core/api/api_error.dart';
import '../../core/theme/theme.dart';
import 'credential_details_sheet.dart';
import 'credential_tile.dart';
import 'credentials_controller.dart';
import 'folder_widgets.dart';
import '../../core/ui/tabler_icon.dart';

/// The vault list at the top level, or inside one folder when [folderId] is set.
class CredentialsScreen extends ConsumerStatefulWidget {
  const CredentialsScreen({super.key, this.folderId});

  final String? folderId;

  @override
  ConsumerState<CredentialsScreen> createState() => _CredentialsScreenState();
}

class _CredentialsScreenState extends ConsumerState<CredentialsScreen> {
  void _open(CredentialEntry e) {
    if (e.meta == null) return;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => CredentialDetailsSheet(id: e.id, meta: e.meta!),
    );
  }

  String get _addRoute => widget.folderId == null ? '/vault/add' : '/vault/folder/${widget.folderId}/add';

  void _toast(String message) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));

  Future<void> _run(Future<void> Function() action) async {
    try {
      await action();
    } catch (e) {
      if (mounted) _toast(messageFor(e));
    }
  }

  Future<void> _newFolder() async {
    final name = await askFolderName(context);
    if (name == null || !mounted) return;
    await _run(() async {
      final id = await ref.read(foldersProvider.notifier).add(name);
      if (mounted) context.go('/vault/folder/$id');
    });
  }

  Future<void> _rename(FolderEntry folder) async {
    final name = await askFolderName(context, initial: folder.name ?? '');
    if (name == null || !mounted) return;
    await _run(() => ref.read(foldersProvider.notifier).rename(folder.id, name));
  }

  Future<void> _delete(FolderEntry folder) async {
    final name = folder.name ?? 'this folder';
    final contents = switch (folder.count) {
      0 => 'It is empty.',
      1 => 'Its credential moves back to the main list, nothing else is deleted.',
      final n => 'Its $n credentials move back to the main list, nothing else is deleted.',
    };
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Delete folder'),
        content: Text('Delete $name? $contents'),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('Cancel')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Theme.of(ctx).colorScheme.error),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Delete folder'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    await _run(() async {
      await ref.read(foldersProvider.notifier).remove(folder.id);
      if (!mounted) return;
      _toast('${folder.name ?? 'The folder'} was deleted.');
      context.go('/vault');
    });
  }

  @override
  Widget build(BuildContext context) {
    final credentials = ref.watch(credentialsProvider);
    final folders = ref.watch(foldersProvider);
    final query = ref.watch(credentialQueryProvider);
    final view = ref.watch(vaultViewProvider(widget.folderId));
    final folderList = ref.watch(folderListProvider);
    final folder = widget.folderId == null ? null : folderList.where((f) => f.id == widget.folderId).firstOrNull;
    final muted = Theme.of(context).extension<Tokens>()!.textMuted;
    // Both lists load together, and either failing shows one error with one retry.
    final AsyncValue<List<CredentialEntry>> state = switch (folders) {
      _ when credentials.hasError || folders is AsyncData => credentials,
      AsyncError(:final error, :final stackTrace) => AsyncError(error, stackTrace),
      _ => const AsyncLoading(),
    };
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.folderId == null ? 'Vault' : (folder?.name ?? 'Folder')),
        actions: [
          if (widget.folderId == null)
            IconButton(tooltip: 'Add folder', icon: const TIcon(tabler.FolderPlus()), onPressed: _newFolder),
          if (folder != null) ...[
            IconButton(tooltip: 'Rename folder', icon: const TIcon(tabler.Pencil()), onPressed: () => _rename(folder)),
            IconButton(tooltip: 'Delete folder', icon: const TIcon(tabler.Trash()), onPressed: () => _delete(folder)),
          ],
        ],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: () => context.go(_addRoute),
        icon: const TIcon(tabler.Plus()),
        label: const Text('Add'),
      ),
      body: switch (state) {
        AsyncError(:final error) => Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(messageFor(error), textAlign: TextAlign.center),
                const SizedBox(height: 12),
                OutlinedButton(
                  onPressed: () {
                    ref.invalidate(credentialsProvider);
                    ref.invalidate(foldersProvider);
                  },
                  child: const Text('Try again'),
                ),
              ],
            ),
          ),
        ),
        AsyncData(:final value) when value.isEmpty && folderList.isEmpty && widget.folderId == null => Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TIcon(const tabler.Key(), size: 40, color: muted),
                const SizedBox(height: 12),
                Text('Your vault is empty', style: Theme.of(context).textTheme.titleMedium),
                const SizedBox(height: 4),
                Text(
                  'Add your first login. It is encrypted on this device before it is saved.',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: muted),
                ),
                const SizedBox(height: 16),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  alignment: WrapAlignment.center,
                  children: [
                    OutlinedButton(onPressed: _newFolder, child: const Text('Add folder')),
                    FilledButton(onPressed: () => context.go('/vault/add'), child: const Text('Add credential')),
                  ],
                ),
              ],
            ),
          ),
        ),
        AsyncData() => RefreshIndicator(
          onRefresh: () {
            ref.invalidate(foldersProvider);
            return ref.refresh(credentialsProvider.future);
          },
          child: ListView(
            padding: const EdgeInsets.only(bottom: 96),
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                child: TextField(
                  decoration: const InputDecoration(
                    prefixIcon: TIcon(tabler.Search()),
                    labelText: 'Search credentials',
                  ),
                  onChanged: ref.read(credentialQueryProvider.notifier).set,
                ),
              ),
              for (final f in view.folders) FolderTile(folder: f, onTap: () => context.go('/vault/folder/${f.id}')),
              for (final e in view.credentials) CredentialTile(entry: e, onTap: () => _open(e)),
              if (view.folders.isEmpty && view.credentials.isEmpty)
                Padding(
                  padding: const EdgeInsets.all(24),
                  child: Text(
                    query.trim().isNotEmpty
                        ? 'No credentials match "$query".'
                        : folder == null && widget.folderId != null
                        ? 'This folder no longer exists.'
                        : 'This folder is empty. Add a credential here, or move one in from its details.',
                    style: TextStyle(color: muted),
                  ),
                ),
            ],
          ),
        ),
        _ => Center(
          child: Semantics(label: 'Decrypting your vault', child: const CircularProgressIndicator()),
        ),
      },
    );
  }
}
