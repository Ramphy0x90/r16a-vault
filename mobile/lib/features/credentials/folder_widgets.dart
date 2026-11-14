import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:tabler_icons_next/tabler_icons_next.dart' as tabler;

import '../../core/crypto/protocol.dart';
import '../../core/theme/theme.dart';
import '../../core/ui/tabler_icon.dart';
import 'credentials_controller.dart';

/// One folder in the list. Presentational, it only reports taps.
class FolderTile extends StatelessWidget {
  const FolderTile({super.key, required this.folder, required this.onTap});

  final FolderEntry folder;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final tokens = Theme.of(context).extension<Tokens>()!;
    final scheme = Theme.of(context).colorScheme;
    final broken = folder.name == null;
    final count = switch (folder.count) {
      0 => 'Empty',
      1 => '1 credential',
      final n => '$n credentials',
    };
    return ListTile(
      minTileHeight: 64,
      onTap: onTap,
      leading: ExcludeSemantics(
        child: CircleAvatar(
          backgroundColor: broken ? scheme.error.withValues(alpha: 0.15) : scheme.surfaceContainerHighest,
          child: TIcon(
            broken ? const tabler.AlertTriangle() : const tabler.Folder(),
            color: broken ? scheme.error : tokens.textMuted,
          ),
        ),
      ),
      title: Text(
        folder.name ?? 'Unreadable folder',
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: const TextStyle(fontWeight: FontWeight.w600),
      ),
      subtitle: Text(count),
      trailing: const TIcon(tabler.ChevronRight()),
    );
  }
}

/// Asks for a folder name. Returns the trimmed name, or null when cancelled.
Future<String?> askFolderName(BuildContext context, {String initial = ''}) => showDialog<String>(
  context: context,
  builder: (_) => _FolderNameDialog(initial: initial),
);

class _FolderNameDialog extends StatefulWidget {
  const _FolderNameDialog({required this.initial});

  final String initial;

  @override
  State<_FolderNameDialog> createState() => _FolderNameDialogState();
}

class _FolderNameDialogState extends State<_FolderNameDialog> {
  late final _name = TextEditingController(text: widget.initial);
  final _form = GlobalKey<FormState>();

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  void _submit() {
    if (_form.currentState?.validate() ?? false) Navigator.of(context).pop(_name.text.trim());
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(widget.initial.isEmpty ? 'New folder' : 'Rename folder'),
    content: Form(
      key: _form,
      child: TextFormField(
        controller: _name,
        autofocus: true,
        textCapitalization: TextCapitalization.sentences,
        inputFormatters: [LengthLimitingTextInputFormatter(maxFolderName)],
        decoration: const InputDecoration(
          labelText: 'Name',
          helperText: 'Folder names are encrypted like everything else.',
        ),
        validator: (v) => (v ?? '').trim().isEmpty ? 'Give this folder a name.' : null,
        onFieldSubmitted: (_) => _submit(),
      ),
    ),
    actions: [
      TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Cancel')),
      FilledButton(onPressed: _submit, child: Text(widget.initial.isEmpty ? 'Create folder' : 'Rename')),
    ],
  );
}

/// The choice made in [pickFolder]. A wrapper so "no folder" differs from a dismissed picker.
class FolderChoice {
  const FolderChoice(this.id);

  final String? id;
}

/// Lets the user choose a folder, or none. Returns null when dismissed.
Future<FolderChoice?> pickFolder(BuildContext context, List<FolderEntry> folders, String? current) =>
    showDialog<FolderChoice>(
      context: context,
      builder: (ctx) {
        Widget option(String? id, String label) => ListTile(
          leading: TIcon(id == null ? const tabler.FolderOpen() : const tabler.Folder()),
          title: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis),
          trailing: id == current ? const TIcon(tabler.Check()) : null,
          selected: id == current,
          onTap: () => Navigator.of(ctx).pop(FolderChoice(id)),
        );
        return SimpleDialog(
          title: const Text('Move to folder'),
          children: [option(null, 'No folder'), for (final f in folders) option(f.id, f.name ?? 'Unreadable folder')],
        );
      },
    );
