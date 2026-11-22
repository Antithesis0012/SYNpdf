import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api_exception.dart';
import '../../models/pdf_document.dart';
import '../../state/providers.dart';
import '../widgets/pdf_widgets.dart';
import '../widgets/state_views.dart';
import 'settings_screen.dart';
import 'upload_screen.dart';
import 'viewer_screen.dart';

class PdfListScreen extends ConsumerStatefulWidget {
  const PdfListScreen({super.key});

  @override
  ConsumerState<PdfListScreen> createState() => _PdfListScreenState();
}

class _PdfListScreenState extends ConsumerState<PdfListScreen> {
  // Back in the foreground: refresh quietly, since PDFs or reading positions
  // may have changed on another device meanwhile.
  late final AppLifecycleListener _lifecycle = AppLifecycleListener(
    onResume: () => ref.read(pdfListProvider.notifier).refresh().catchError((Object _) {}),
  );

  @override
  void initState() {
    super.initState();
    _lifecycle; // start listening
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  void _openUpload(BuildContext context) =>
      Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const UploadScreen()));

  @override
  Widget build(BuildContext context) {
    final pdfs = ref.watch(pdfListProvider);
    final notifier = ref.read(pdfListProvider.notifier);

    Future<void> refresh() async {
      try {
        await notifier.refresh();
      } on ApiException catch (e) {
        ref.read(messengerProvider).show(e.message, isError: true);
      }
    }

    final Widget body;
    if (pdfs.hasValue) {
      final items = pdfs.value!;
      body = RefreshIndicator(
        onRefresh: refresh,
        child: items.isEmpty
            // Scrollable so pull-to-refresh works on the empty state too.
            ? LayoutBuilder(
                builder: (context, c) => SingleChildScrollView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  child: SizedBox(
                    height: c.maxHeight,
                    child: EmptyView(
                      icon: Icons.library_books_outlined,
                      title: 'No PDFs yet',
                      message: 'Upload a PDF and it will be here on all your devices.',
                      action: FilledButton.icon(
                        onPressed: () => _openUpload(context),
                        icon: const Icon(Icons.upload_file),
                        label: const Text('Upload a PDF'),
                      ),
                    ),
                  ),
                ),
              )
            : ListView.separated(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.only(bottom: 96, top: 8),
                itemCount: items.length,
                separatorBuilder: (_, _) => const Divider(height: 1, indent: 84),
                itemBuilder: (context, i) => PdfTile(pdf: items[i]),
              ),
      );
    } else if (pdfs.hasError) {
      body = ErrorView(error: pdfs.error!, title: "Couldn't load your PDFs", onRetry: notifier.retry);
    } else {
      body = const LoadingView(message: 'Loading your library…');
    }

    return Scaffold(
      appBar: AppBar(
        title: const Text('My PDFs'),
        actions: [
          IconButton(
            tooltip: 'Settings',
            icon: const Icon(Icons.settings_outlined),
            onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const SettingsScreen())),
          ),
        ],
      ),
      body: Center(child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 900), child: body)),
      floatingActionButton: pdfs.hasValue
          ? FloatingActionButton.extended(
              onPressed: () => _openUpload(context),
              icon: const Icon(Icons.upload_file),
              label: const Text('Upload'),
            )
          : null,
    );
  }
}

class PdfTile extends ConsumerWidget {
  const PdfTile({super.key, required this.pdf});
  final PdfDocument pdf;

  Future<void> _delete(BuildContext context, WidgetRef ref) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Delete PDF?'),
        content: Text('"${pdf.originalName}" will be removed from all your devices.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Delete')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await ref.read(pdfListProvider.notifier).delete(pdf.id);
      ref.read(messengerProvider).show('Deleted "${pdf.originalName}"');
    } on ApiException catch (e) {
      ref.read(messengerProvider).show(e.message, isError: true);
    }
  }

  void _open(BuildContext context) {
    if (pdf.status == PdfStatus.failed) {
      showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          icon: const Icon(Icons.error_outline),
          title: const Text('This PDF could not be processed'),
          content: Text(pdf.error ?? 'Unknown error.'),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Close')),
            FilledButton(
              onPressed: () {
                Navigator.pop(ctx);
                Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ViewerScreen(pdf: pdf)));
              },
              child: const Text('Try to open anyway'),
            ),
          ],
        ),
      );
      return;
    }
    Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ViewerScreen(pdf: pdf)));
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final theme = Theme.of(context);
    final pages = pdf.pageCount;
    final details = [
      formatBytes(pdf.size),
      if (pages != null) '$pages page${pages == 1 ? '' : 's'}',
      if (pages != null && pdf.lastPage > 1) 'on page ${pdf.lastPage}',
    ].join(' · ');

    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
      leading: PdfThumbnail(pdf: pdf),
      title: Text(pdf.originalName, maxLines: 2, overflow: TextOverflow.ellipsis),
      subtitle: Padding(
        padding: const EdgeInsets.only(top: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Wrap(
              spacing: 8,
              runSpacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [StatusBadge(status: pdf.status), Text(details, style: theme.textTheme.bodySmall)],
            ),
            if (pages != null && pages > 0 && pdf.lastPage > 1) ...[
              const SizedBox(height: 6),
              ClipRRect(
                borderRadius: BorderRadius.circular(4),
                child: LinearProgressIndicator(value: pdf.lastPage / pages, minHeight: 3),
              ),
            ],
          ],
        ),
      ),
      onTap: () => _open(context),
      trailing: PopupMenuButton<String>(
        tooltip: 'More',
        onSelected: (v) {
          if (v == 'delete') _delete(context, ref);
        },
        itemBuilder: (_) => const [
          PopupMenuItem(value: 'delete', child: ListTile(leading: Icon(Icons.delete_outline), title: Text('Delete'))),
        ],
      ),
    );
  }
}
