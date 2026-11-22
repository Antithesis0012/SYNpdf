import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:synpdf/src/core/api_exception.dart';
import 'package:synpdf/src/models/pdf_document.dart';

import 'helpers.dart';

void main() {
  late FakePdfRepository pdfs;
  setUp(() => pdfs = FakePdfRepository());

  Future<void> open(WidgetTester tester) async {
    await tester.pumpWidget(testApp(store: loggedInStore(), auth: FakeAuthRepository(), pdfs: pdfs));
  }

  /// Like pumpAndSettle, but for screens with a never-ending spinner (a
  /// "processing" PDF): advance a little time without running into the 3 s poll.
  Future<void> settleBriefly(WidgetTester tester) async {
    for (var i = 0; i < 5; i++) {
      await tester.pump(const Duration(milliseconds: 50));
    }
  }

  testWidgets('loading: shows a spinner until the list arrives', (tester) async {
    final completer = Completer<List<PdfDocument>>();
    pdfs.hang(completer);
    await open(tester);
    await tester.pump();
    await tester.pump();

    expect(find.text('Loading your library…'), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);

    completer.complete([]);
    await tester.pumpAndSettle();
    expect(find.text('No PDFs yet'), findsOneWidget);
  });

  testWidgets('empty: explains and offers an upload button', (tester) async {
    pdfs.respond([]);
    await open(tester);
    await tester.pumpAndSettle();

    expect(find.text('No PDFs yet'), findsOneWidget);
    expect(find.text('Upload a PDF'), findsOneWidget);
    expect(find.text('Upload'), findsOneWidget, reason: 'FAB');
  });

  testWidgets('data: names, status badges, page info and thumbnails', (tester) async {
    pdfs.respond([
      pdf('1', 'Distributed Systems.pdf', PdfStatus.ready, pages: 12, lastPage: 4, thumb: true),
      pdf('2', 'Lecture notes.pdf', PdfStatus.processing),
      pdf('3', 'Broken.pdf', PdfStatus.failed, error: 'Could not read PDF'),
    ]);
    await open(tester);
    await settleBriefly(tester);

    expect(find.text('Distributed Systems.pdf'), findsOneWidget);
    expect(find.text('Lecture notes.pdf'), findsOneWidget);
    expect(find.text('Broken.pdf'), findsOneWidget);
    expect(find.text('Ready'), findsOneWidget);
    expect(find.text('Processing'), findsOneWidget);
    expect(find.text('Failed'), findsOneWidget);
    expect(find.textContaining('12 pages'), findsOneWidget);
    expect(find.textContaining('on page 4'), findsOneWidget);
    expect(find.byType(Image), findsOneWidget, reason: 'only the ready PDF has a thumbnail');
  });

  testWidgets('error: shows the message and "Try again" reloads', (tester) async {
    pdfs.fail(const ApiException(code: 'NETWORK', message: "Can't reach the server."));
    pdfs.respond([pdf('1', 'Back online.pdf', PdfStatus.ready, pages: 1)]);
    await open(tester);
    await tester.pumpAndSettle();

    expect(find.text("Couldn't load your PDFs"), findsOneWidget);
    expect(find.text("Can't reach the server."), findsOneWidget);

    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();
    expect(find.text('Back online.pdf'), findsOneWidget);
    expect(pdfs.listCalls, 2);
  });

  testWidgets('polls while a PDF is processing and stops once it is ready', (tester) async {
    pdfs.respond([pdf('1', 'New.pdf', PdfStatus.processing)]);
    pdfs.respond([pdf('1', 'New.pdf', PdfStatus.ready, pages: 3)]);
    await open(tester);
    await settleBriefly(tester);
    expect(find.text('Processing'), findsOneWidget);
    expect(pdfs.listCalls, 1);

    await tester.pump(const Duration(seconds: 3)); // poll interval
    await settleBriefly(tester);
    expect(find.text('Ready'), findsOneWidget);
    expect(pdfs.listCalls, 2);

    await tester.pump(const Duration(seconds: 10));
    expect(pdfs.listCalls, 2, reason: 'nothing processing → no more polling');
  });

  testWidgets('pull-to-refresh reloads the list', (tester) async {
    pdfs.respond([pdf('1', 'One.pdf', PdfStatus.ready, pages: 1)]);
    pdfs.respond([pdf('1', 'One.pdf', PdfStatus.ready, pages: 1), pdf('2', 'Two.pdf', PdfStatus.ready, pages: 2)]);
    await open(tester);
    await tester.pumpAndSettle();
    expect(find.text('Two.pdf'), findsNothing);

    await tester.fling(find.text('One.pdf'), const Offset(0, 400), 1000);
    await tester.pumpAndSettle();
    expect(find.text('Two.pdf'), findsOneWidget);
  });

  testWidgets('delete asks for confirmation and removes the item', (tester) async {
    pdfs.respond([pdf('1', 'Old.pdf', PdfStatus.ready, pages: 1), pdf('2', 'Keep.pdf', PdfStatus.ready, pages: 1)]);
    await open(tester);
    await tester.pumpAndSettle();

    await tester.tap(find.byTooltip('More').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Delete'));
    await tester.pumpAndSettle();
    expect(find.text('Delete PDF?'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, 'Delete'));
    await tester.pumpAndSettle();

    expect(pdfs.deleted, ['1']);
    expect(find.text('Old.pdf'), findsNothing);
    expect(find.text('Keep.pdf'), findsOneWidget);
  });
}
