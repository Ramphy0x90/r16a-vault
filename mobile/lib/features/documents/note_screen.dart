import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:tabler_icons_next/tabler_icons_next.dart' as tabler;

import '../../core/api/api_error.dart';
import '../../core/autolock/auto_lock.dart';
import '../../core/clipboard/clipboard_service.dart';
import '../../core/crypto/documents.dart' show maxNoteBodyBytes, maxNoteTitle;
import '../../core/ui/tabler_icon.dart';
import '../../core/vault/vault_controller.dart';
import 'documents_controller.dart';

/// Reads, writes and edits one note. The id `new` starts an empty note. The body is decrypted
/// when the screen opens and dropped when it closes or the vault locks.
class NoteScreen extends ConsumerStatefulWidget {
  const NoteScreen({super.key, required this.id});

  final String id;

  @override
  ConsumerState<NoteScreen> createState() => _NoteScreenState();
}

class _NoteScreenState extends ConsumerState<NoteScreen> {
  final _form = GlobalKey<FormState>();
  final _title = TextEditingController();
  final _body = TextEditingController();
  OpenedNote? _note;
  bool _editing = false;
  bool _busy = false;
  String? _error;

  bool get _isNew => widget.id == 'new';

  @override
  void initState() {
    super.initState();
    _editing = _isNew;
    if (!_isNew) _open();
  }

  @override
  void dispose() {
    // Controllers hold plaintext. Clearing first drops the strings they reference.
    _title.clear();
    _body.clear();
    _title.dispose();
    _body.dispose();
    super.dispose();
  }

  Future<void> _open() async {
    setState(() => _busy = true);
    try {
      final n = await ref.read(documentsProvider.notifier).openNote(widget.id);
      if (!mounted) return;
      setState(() => _note = n);
    } catch (e) {
      if (mounted) setState(() => _error = messageFor(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _startEdit() {
    final n = _note;
    if (n == null) return;
    _title.text = n.title;
    _body.text = n.body;
    setState(() => _editing = true);
  }

  Future<void> _save() async {
    if (!_form.currentState!.validate()) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    final controller = ref.read(documentsProvider.notifier);
    try {
      final title = _title.text.trim();
      if (_isNew) {
        final id = await controller.addNote(title, _body.text);
        if (mounted) context.go('/documents/note/$id');
      } else {
        final updated = await controller.updateNote(_note!, title, _body.text);
        if (!mounted) return;
        _body.clear();
        setState(() {
          _note = updated;
          _editing = false;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _error = messageFor(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _delete() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Delete note'),
        content: Text('Delete ${_note?.title ?? 'this note'}? This cannot be undone.'),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('Cancel')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Theme.of(ctx).colorScheme.error),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Delete note'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      await ref.read(documentsProvider.notifier).removeNote(widget.id);
      if (mounted) context.go('/documents');
    } catch (e) {
      if (mounted) setState(() => _error = messageFor(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    // A lock leaves this screen through the router. Dropping the note here as well means
    // nothing decrypted survives into the frame that renders the unlock screen.
    ref.listen(vaultProvider.select((s) => s.lockEpoch), (_, _) {
      _title.clear();
      _body.clear();
      setState(() => _note = null);
    });
    final note = _note;
    return Scaffold(
      appBar: AppBar(
        title: Text(_isNew ? 'New note' : (note?.title ?? 'Note')),
        actions: [
          if (!_editing && note != null) ...[
            IconButton(tooltip: 'Edit note', icon: const TIcon(tabler.Pencil()), onPressed: _startEdit),
            IconButton(tooltip: 'Delete note', icon: const TIcon(tabler.Trash()), onPressed: _delete),
          ],
        ],
      ),
      body: SafeArea(
        child: _editing
            ? _editor()
            : note == null
            ? Center(
                child: _busy
                    ? const CircularProgressIndicator(semanticsLabel: 'Decrypting')
                    : Text(_error ?? 'This note could not be opened.', textAlign: TextAlign.center),
              )
            : ListView(
                padding: const EdgeInsets.all(16),
                children: [
                  Card(
                    margin: EdgeInsets.zero,
                    child: Padding(
                      padding: const EdgeInsets.all(16),
                      child: Text(
                        note.body.isEmpty ? ' ' : note.body,
                        style: const TextStyle(fontFamily: 'monospace', fontSize: 14, height: 1.5),
                      ),
                    ),
                  ),
                  const SizedBox(height: 8),
                  Align(
                    alignment: Alignment.centerRight,
                    child: TextButton.icon(
                      onPressed: note.body.isEmpty
                          ? null
                          : () async {
                              await ref.read(clipboardServiceProvider).copy(note.body);
                              if (context.mounted) {
                                ScaffoldMessenger.of(context).showSnackBar(
                                  const SnackBar(content: Text('Copied. Clipboard clears in 30 seconds.')),
                                );
                              }
                            },
                      icon: const TIcon(tabler.Copy()),
                      label: const Text('Copy note'),
                    ),
                  ),
                ],
              ),
      ),
    );
  }

  Widget _editor() {
    return Form(
      key: _form,
      onChanged: () => const UserActivity().dispatch(context),
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          TextFormField(
            controller: _title,
            maxLength: maxNoteTitle,
            autocorrect: false,
            enableSuggestions: false,
            decoration: const InputDecoration(labelText: 'Title'),
            validator: (v) => (v ?? '').trim().isEmpty ? 'Give this note a title.' : null,
          ),
          const SizedBox(height: 8),
          TextFormField(
            controller: _body,
            minLines: 8,
            maxLines: null,
            autocorrect: false,
            enableSuggestions: false,
            keyboardType: TextInputType.multiline,
            style: const TextStyle(fontFamily: 'monospace'),
            decoration: const InputDecoration(labelText: 'Note', alignLabelWithHint: true),
            validator: (v) => utf8.encode(v ?? '').length > maxNoteBodyBytes ? 'This note is too long to save.' : null,
          ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Text(_error!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
            ),
          const SizedBox(height: 16),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(
                onPressed: _busy
                    ? null
                    : () {
                        if (_isNew) {
                          context.go('/documents');
                        } else {
                          _body.clear();
                          setState(() => _editing = false);
                        }
                      },
                child: const Text('Cancel'),
              ),
              const SizedBox(width: 8),
              FilledButton(onPressed: _busy ? null : _save, child: Text(_isNew ? 'Create note' : 'Save')),
            ],
          ),
        ],
      ),
    );
  }
}
