import 'dart:async';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:pdfrx/pdfrx.dart' hide PdfDocument; // our PdfDocument is the API model

import '../../core/api_exception.dart';
import '../../models/pdf_document.dart';
import '../../state/providers.dart';
import '../widgets/state_views.dart';

/// Opens a PDF at the page where the user stopped (on any device) and saves
/// the new position as they read, debounced so flicking through pages sends
/// one request, not one per page.
class ViewerScreen extends ConsumerStatefulWidget {
  const ViewerScreen({super.key, required this.pdf});
  final PdfDocument pdf;

  static const saveDelay = Duration(milliseconds: 1200);

  @override
  ConsumerState<ViewerScreen> createState() => _ViewerScreenState();
}

class _ViewerScreenState extends ConsumerState<ViewerScreen> {
  final _cancel = CancelToken();
  Uint8List? _bytes;
  Object? _error;
  int _received = 0;
  int _total = 0;

  /// Metadata refreshed on open: another device may have moved the reading
  /// position since the library list was loaded.
  late PdfDocument _pdf = widget.pdf;
  late int _currentPage = widget.pdf.lastPage;
  int? _pageCount;
  late int _savedPage = widget.pdf.lastPage;
  Timer? _saveTimer;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _cancel.cancel();
    _saveTimer?.cancel();
    _saveNow(); // flush a pending page change when leaving
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _error = null;
      _bytes = null;
      _received = 0;
    });
    final repo = ref.read(pdfRepositoryProvider);
    try {
      // Latest reading position (served from the server's cache, so cheap).
      try {
        final fresh = await repo.get(widget.pdf.id);
        if (!mounted) return;
        _pdf = fresh;
        _currentPage = _savedPage = fresh.lastPage;
        if (fresh.lastPage != widget.pdf.lastPage) {
          ref.read(pdfListProvider.notifier).setLastPage(fresh.id, fresh.lastPage);
        }
      } on ApiException catch (e) {
        if (e.code == 'PDF_NOT_FOUND') rethrow; // deleted on another device
        // Otherwise keep the position we already have.
      }
      final bytes = await repo.download(
            widget.pdf.id,
            cancelToken: _cancel,
            onProgress: (r, t) {
              if (mounted) {
                setState(() {
                  _received = r;
                  _total = t;
                });
              }
            },
          );
      if (!mounted) return;
      setState(() => _bytes = bytes);
      if (_pdf.lastPage > 1) {
        ref.read(messengerProvider).show('Resumed at page ${_pdf.lastPage}');
      }
    } on ApiException catch (e) {
      if (mounted && e.code != 'CANCELLED') setState(() => _error = e);
    }
  }

  void _onPageChanged(int? page) {
    if (page == null || page == _currentPage) return;
    setState(() => _currentPage = page);
    _saveTimer?.cancel();
    _saveTimer = Timer(ViewerScreen.saveDelay, _saveNow);
  }

  void _saveNow() {
    final page = _currentPage;
    if (page == _savedPage) return;
    _savedPage = page;
    // ref may not be usable after dispose, so grab what we need now.
    final repo = ref.read(pdfRepositoryProvider);
    final list = ref.read(pdfListProvider.notifier);
    list.setLastPage(widget.pdf.id, page);
    repo.saveProgress(widget.pdf.id, page).catchError((Object _) {
      // Not fatal: the next page turn tries again.
      _savedPage = -1;
    });
  }

  @override
  Widget build(BuildContext context) {
    final Widget body;
    if (_error != null) {
      body = ErrorView(error: _error!, title: "Couldn't open this PDF", onRetry: _load);
    } else if (_bytes == null) {
      final pct = _total > 0 ? _received / _total : null;
      body = Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text('Opening…'),
              const SizedBox(height: 16),
              SizedBox(width: 240, child: LinearProgressIndicator(value: pct)),
              if (pct != null) ...[const SizedBox(height: 8), Text('${(pct * 100).toStringAsFixed(0)}%')],
            ],
          ),
        ),
      );
    } else {
      final start = _pdf.pageCount == null ? _pdf.lastPage : _pdf.lastPage.clamp(1, _pdf.pageCount!);
      body = PdfViewer.data(
        _bytes!,
        sourceName: 'synpdf-${widget.pdf.id}',
        initialPageNumber: start,
        params: PdfViewerParams(
          // pdfrx defaults to plain grey; follow the theme so dark mode isn't a grey slab.
          backgroundColor: Theme.of(context).colorScheme.surfaceContainerHighest,
          onViewerReady: (document, _) {
            if (mounted) setState(() => _pageCount = document.pages.length);
          },
          onPageChanged: _onPageChanged,
          errorBannerBuilder: (context, error, _, _) => ErrorView(
            error: const ApiException(code: 'INVALID_PDF', message: 'This file could not be displayed as a PDF.'),
            title: "Couldn't display this PDF",
            onRetry: _load,
          ),
        ),
      );
    }

    final pages = _pageCount ?? _pdf.pageCount;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.pdf.originalName, overflow: TextOverflow.ellipsis),
        actions: [
          if (_bytes != null && pages != null)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Center(child: Text('$_currentPage / $pages')),
            ),
        ],
      ),
      body: body,
    );
  }
}
