// Runs the app's real HTTP layer (dio client, interceptor, repositories)
// against a running backend. Skipped if the gateway is not reachable.
//
//   docker compose up -d --wait            (repo root)
//   flutter test test/live                 (API_BASE_URL defaults to http://localhost:8080)
//
// Uses plain test() rather than testWidgets(), so real network I/O is allowed.
@Tags(['live'])
library;

import 'dart:io';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:synpdf/src/core/api_client.dart';
import 'package:synpdf/src/core/api_exception.dart';
import 'package:synpdf/src/data/auth_repository.dart';
import 'package:synpdf/src/data/pdf_repository.dart';
import 'package:synpdf/src/models/pdf_document.dart';

final baseUrl = Platform.environment['API_BASE_URL'] ?? 'http://localhost:8080';

void main() {
  String? token;
  final events = <String>[];
  late Dio dio;
  var reachable = false;

  setUpAll(() async {
    try {
      final r = await Dio().get<dynamic>('$baseUrl/health/live');
      reachable = r.statusCode == 200;
    } catch (_) {
      reachable = false;
    }
    dio = createDio(baseUrl, ApiHooks(
      token: () => token,
      onUnauthorized: () => events.add('unauthorized'),
      onRateLimited: (d) => events.add('rateLimited:${d?.inSeconds}'),
      onUnavailable: () => events.add('unavailable'),
    ));
  });

  bool skip() {
    if (!reachable) markTestSkipped('gateway not reachable at $baseUrl');
    return !reachable;
  }

  HttpAuthRepository auth() => HttpAuthRepository(dio);
  HttpPdfRepository pdfs() => HttpPdfRepository(dio);
  final sample = File('../scripts/fixtures/sample.pdf');
  String? pdfId;

  test('register and login', () async {
    if (skip()) return;
    final email = 'flutter-${DateTime.now().millisecondsSinceEpoch}@example.com';
    final reg = await auth().register(name: 'Flutter Test', email: email, password: 'password123');
    expect(reg.user.email, email);
    final session = await auth().login(email: email, password: 'password123');
    expect(session.expiresAt!.isAfter(DateTime.now().add(const Duration(hours: 23))), isTrue, reason: 'JWT valid ~1 day');
    token = session.token;

    await expectLater(
      auth().login(email: email, password: 'wrong-password'),
      throwsA(isA<ApiException>().having((e) => e.code, 'code', 'INVALID_CREDENTIALS')),
    );
  });

  test('upload streams the file with progress and returns 202 processing', () async {
    if (skip()) return;
    final size = await sample.length();
    final progress = <int>[];
    pdfId = await pdfs().upload(
      PickedPdf(name: 'contract.pdf', size: size, openRead: sample.openRead),
      onProgress: (sent, total) => progress.add(sent),
    );
    expect(pdfId, matches(RegExp(r'^[a-f0-9]{24}$')));
    expect(progress, isNotEmpty);
  });

  test('the worker processes it; list, metadata and thumbnail', () async {
    if (skip()) return;
    PdfDocument? doc;
    for (var i = 0; i < 60; i++) {
      doc = await pdfs().get(pdfId!);
      if (doc.status != PdfStatus.processing) break;
      await Future<void>.delayed(const Duration(milliseconds: 500));
    }
    expect(doc!.status, PdfStatus.ready);
    expect(doc.pageCount, 3);
    expect(doc.hasThumbnail, isTrue);
    expect((await pdfs().list()).map((p) => p.id), contains(pdfId));
    final png = await pdfs().thumbnail(pdfId!);
    expect(png.sublist(0, 4), [0x89, 0x50, 0x4e, 0x47]);
  });

  test('download returns exactly the uploaded bytes', () async {
    if (skip()) return;
    final bytes = await pdfs().download(pdfId!);
    expect(bytes, await sample.readAsBytes());
  });

  test('reading progress syncs', () async {
    if (skip()) return;
    await pdfs().saveProgress(pdfId!, 2);
    expect((await pdfs().get(pdfId!)).lastPage, 2);
  });

  test('a bad token gives 401 and triggers logout; wrong password did not', () async {
    if (skip()) return;
    expect(events.where((e) => e == 'unauthorized'), isEmpty);
    final saved = token;
    token = 'not.a.valid-token';
    await expectLater(pdfs().list(), throwsA(isA<ApiException>().having((e) => e.statusCode, 'status', 401)));
    expect(events, contains('unauthorized'));
    token = saved;
  });

  test('delete removes it', () async {
    if (skip()) return;
    await pdfs().delete(pdfId!);
    await expectLater(pdfs().get(pdfId!), throwsA(isA<ApiException>().having((e) => e.code, 'code', 'PDF_NOT_FOUND')));
  });

  test('a burst trips the rate limiter: 429 with Retry-After reaches the interceptor', () async {
    if (skip()) return;
    events.clear();
    final results = await Future.wait(List.generate(40, (_) => pdfs().list().then((_) => 200, onError: (Object e) => (e as ApiException).statusCode ?? 0)));
    expect(results.where((s) => s == 429), isNotEmpty, reason: 'gateway limit is 20 burst');
    expect(events.any((e) => e.startsWith('rateLimited:') && e != 'rateLimited:null'), isTrue);
  });
}
