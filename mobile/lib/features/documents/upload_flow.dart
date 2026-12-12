import 'dart:io';

import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api/api_error.dart';
import '../../core/files/preview.dart';
import 'documents_controller.dart';

/// Picks one file and uploads it with a progress dialog that can cancel. Returns the new
/// file id, or null when the user backed out or the upload failed (after telling them why).
Future<String?> pickAndUpload(BuildContext context, WidgetRef ref, {String? credentialId}) async {
  final picked = await FilePicker.pickFile();
  final path = picked?.path;
  if (picked == null || path == null || !context.mounted) return null;
  final size = await File(path).length();
  final max = ref.read(documentsProvider).value?.usage?.maxFileBytes;
  if (max != null && size > max) {
    await FilePicker.clearTemporaryFiles().catchError((_) => null);
    if (context.mounted) _toast(context, 'This file is larger than ${formatBytes(max)}, the most this server accepts.');
    return null;
  }
  if (!context.mounted) return null;
  final cancel = CancelToken();
  final progress = ValueNotifier<(TransferPhase, double?)>((TransferPhase.encrypting, null));
  final dialog = showDialog<void>(
    context: context,
    barrierDismissible: false,
    builder: (ctx) => _ProgressDialog(name: picked.name, progress: progress, onCancel: cancel.cancel),
  );
  try {
    final entry = await ref
        .read(documentsProvider.notifier)
        .upload(
          path: path,
          name: picked.name,
          size: size,
          credentialId: credentialId,
          cancel: cancel,
          progress: (phase, f) => progress.value = (phase, f),
        );
    if (context.mounted) _toast(context, '${picked.name} was uploaded.');
    return entry.id;
  } catch (e) {
    if (context.mounted && !cancel.isCancelled) _toast(context, messageFor(e));
    return null;
  } finally {
    if (context.mounted) Navigator.of(context, rootNavigator: true).pop();
    await dialog;
    progress.dispose();
  }
}

void _toast(BuildContext context, String message) =>
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));

class _ProgressDialog extends StatelessWidget {
  const _ProgressDialog({required this.name, required this.progress, required this.onCancel});

  final String name;
  final ValueNotifier<(TransferPhase, double?)> progress;
  final VoidCallback onCancel;

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(name, maxLines: 1, overflow: TextOverflow.ellipsis),
      content: ValueListenableBuilder(
        valueListenable: progress,
        builder: (context, value, _) {
          final (phase, fraction) = value;
          final label = phase == TransferPhase.encrypting ? 'Encrypting on this device' : 'Uploading';
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(label),
              const SizedBox(height: 12),
              LinearProgressIndicator(value: fraction, semanticsLabel: label),
            ],
          );
        },
      ),
      actions: [TextButton(onPressed: onCancel, child: const Text('Cancel upload'))],
    );
  }
}
