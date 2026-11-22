import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../models/pdf_document.dart';
import '../../state/providers.dart';

class StatusBadge extends StatelessWidget {
  const StatusBadge({super.key, required this.status});
  final PdfStatus status;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final (label, bg, fg, icon) = switch (status) {
      PdfStatus.processing => ('Processing', colors.tertiaryContainer, colors.onTertiaryContainer, Icons.hourglass_top_rounded),
      PdfStatus.ready => ('Ready', colors.primaryContainer, colors.onPrimaryContainer, Icons.check_circle_rounded),
      PdfStatus.failed => ('Failed', colors.errorContainer, colors.onErrorContainer, Icons.error_rounded),
    };
    return Semantics(
      label: 'Status: $label',
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
        decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 14, color: fg),
            const SizedBox(width: 4),
            Text(label, style: TextStyle(color: fg, fontSize: 12, fontWeight: FontWeight.w600)),
          ],
        ),
      ),
    );
  }
}

/// Page-1 thumbnail once the worker has rendered it; a placeholder before that.
class PdfThumbnail extends ConsumerWidget {
  const PdfThumbnail({super.key, required this.pdf, this.width = 52});
  final PdfDocument pdf;
  final double width;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final colors = Theme.of(context).colorScheme;
    final height = width * 1.3;
    Widget placeholder(Widget child) => Container(
          width: width,
          height: height,
          alignment: Alignment.center,
          decoration: BoxDecoration(color: colors.surfaceContainerHighest, borderRadius: BorderRadius.circular(6)),
          child: child,
        );

    if (!pdf.hasThumbnail) {
      return placeholder(switch (pdf.status) {
        PdfStatus.processing => const SizedBox.square(dimension: 18, child: CircularProgressIndicator(strokeWidth: 2)),
        PdfStatus.failed => Icon(Icons.broken_image_outlined, color: colors.error),
        PdfStatus.ready => Icon(Icons.picture_as_pdf_rounded, color: colors.primary),
      });
    }
    return ref.watch(thumbnailProvider(pdf.id)).when(
          data: (bytes) => ClipRRect(
            borderRadius: BorderRadius.circular(6),
            child: Image.memory(bytes, width: width, height: height, fit: BoxFit.cover, gaplessPlayback: true),
          ),
          loading: () => placeholder(const SizedBox.square(dimension: 18, child: CircularProgressIndicator(strokeWidth: 2))),
          error: (_, _) => placeholder(Icon(Icons.picture_as_pdf_rounded, color: colors.primary)),
        );
  }
}
