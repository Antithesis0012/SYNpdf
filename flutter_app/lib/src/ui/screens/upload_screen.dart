import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../config/api_config.dart';
import '../../models/pdf_document.dart';
import '../../state/providers.dart';
import '../widgets/state_views.dart';

class UploadScreen extends ConsumerWidget {
  const UploadScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(uploadProvider);
    final upload = ref.read(uploadProvider.notifier);
    final theme = Theme.of(context);

    Future<void> pick() async {
      try {
        await upload.pickAndUpload();
      } catch (e) {
        ref.read(messengerProvider).show('Could not open the file picker: $e', isError: true);
      }
    }

    final Widget content = switch (state.phase) {
      // Idle: nothing chosen yet
      UploadPhase.idle => EmptyView(
          icon: Icons.cloud_upload_outlined,
          title: 'Upload a PDF',
          message: 'PDF files up to ${formatBytes(maxUploadBytes)}. '
              "It's available right away; page count and preview follow a few seconds later.",
          action: FilledButton.icon(
            key: const Key('choose-pdf'),
            onPressed: pick,
            icon: const Icon(Icons.folder_open),
            label: const Text('Choose PDF'),
          ),
        ),

      // Uploading: progress
      UploadPhase.uploading => Center(
          child: Padding(
            padding: const EdgeInsets.all(32),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.picture_as_pdf_rounded, size: 56, color: theme.colorScheme.primary),
                const SizedBox(height: 16),
                Text(state.file!.name, style: theme.textTheme.titleMedium, textAlign: TextAlign.center),
                const SizedBox(height: 24),
                LinearProgressIndicator(value: state.progress, minHeight: 8, borderRadius: BorderRadius.circular(4)),
                const SizedBox(height: 8),
                Text(
                  state.progress == null
                      ? 'Starting…'
                      : '${(state.progress! * 100).toStringAsFixed(0)}%  ·  ${formatBytes(state.sent)} of ${formatBytes(state.total)}',
                ),
                const SizedBox(height: 24),
                OutlinedButton(onPressed: upload.cancel, child: const Text('Cancel')),
              ],
            ),
          ),
        ),

      // Done
      UploadPhase.success => EmptyView(
          icon: Icons.check_circle_outline_rounded,
          title: 'Uploaded',
          message: '"${state.file!.name}" is in your library. We\'re preparing its preview now.',
          action: Wrap(
            spacing: 12,
            runSpacing: 12,
            alignment: WrapAlignment.center,
            children: [
              FilledButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Back to library')),
              OutlinedButton(onPressed: upload.reset, child: const Text('Upload another')),
            ],
          ),
        ),

      // Failed: retry the same file or pick another
      UploadPhase.failure => Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(32),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.cloud_off_rounded, size: 56, color: theme.colorScheme.error),
                const SizedBox(height: 16),
                Text('Upload failed', style: theme.textTheme.titleLarge),
                const SizedBox(height: 12),
                ErrorBanner(message: state.error ?? 'Something went wrong.'),
                const SizedBox(height: 24),
                Wrap(
                  spacing: 12,
                  runSpacing: 12,
                  alignment: WrapAlignment.center,
                  children: [
                    if (state.file != null && state.file!.size <= maxUploadBytes && state.file!.name.toLowerCase().endsWith('.pdf'))
                      FilledButton.icon(
                        onPressed: () => upload.upload(state.file!),
                        icon: const Icon(Icons.refresh),
                        label: const Text('Try again'),
                      ),
                    OutlinedButton(onPressed: pick, child: const Text('Choose another file')),
                  ],
                ),
              ],
            ),
          ),
        ),
    };

    return PopScope(
      // Don't silently abandon an upload in progress.
      canPop: state.phase != UploadPhase.uploading,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) ref.read(messengerProvider).show('Cancel the upload first, or wait for it to finish.');
      },
      child: Scaffold(
        appBar: AppBar(title: const Text('Upload')),
        body: Center(child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 520), child: content)),
      ),
    );
  }
}
