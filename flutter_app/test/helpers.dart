import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:synpdf/src/app.dart';
import 'package:synpdf/src/core/api_exception.dart';
import 'package:synpdf/src/core/secure_store.dart';
import 'package:synpdf/src/data/auth_repository.dart';
import 'package:synpdf/src/data/pdf_repository.dart';
import 'package:synpdf/src/models/pdf_document.dart';
import 'package:synpdf/src/models/user.dart';
import 'package:synpdf/src/state/providers.dart';

const testUser = User(id: '65f0000000000000000000aa', email: 'ada@example.com', name: 'Ada');

/// An unsigned JWT with the given expiry: enough for the client, which only reads `exp`.
String fakeJwt({Duration validFor = const Duration(days: 1)}) {
  String b64(Map<String, dynamic> m) => base64Url.encode(utf8.encode(jsonEncode(m))).replaceAll('=', '');
  final exp = DateTime.now().add(validFor).millisecondsSinceEpoch ~/ 1000;
  return '${b64({'alg': 'HS256'})}.${b64({'sub': testUser.id, 'exp': exp})}.sig';
}

MemoryStore loggedInStore() => MemoryStore({
      StoreKeys.token: fakeJwt(),
      StoreKeys.user: jsonEncode(testUser.toJson()),
    });

class FakeAuthRepository implements AuthRepository {
  final calls = <String>[];
  Completer<Session>? pending; // set to control timing
  ApiException? failWith;

  @override
  Future<Session> login({required String email, required String password}) async {
    calls.add('login:$email');
    if (pending != null) return pending!.future;
    if (failWith != null) throw failWith!;
    return Session(token: fakeJwt(), user: User(id: testUser.id, email: email, name: 'Ada'));
  }

  @override
  Future<Session> register({required String name, required String email, required String password}) async {
    calls.add('register:$email');
    if (failWith != null) throw failWith!;
    return Session(token: fakeJwt(), user: User(id: testUser.id, email: email, name: name));
  }
}

/// PDF repository whose list() answers are queued by the test.
class FakePdfRepository implements PdfRepository {
  final responses = <FutureOr<List<PdfDocument>> Function()>[];
  int listCalls = 0;
  final deleted = <String>[];

  void respond(List<PdfDocument> items) => responses.add(() => items);
  void fail(ApiException e) => responses.add(() => throw e);
  void hang(Completer<List<PdfDocument>> c) => responses.add(() => c.future);

  @override
  Future<List<PdfDocument>> list() async {
    listCalls++;
    final next = responses.length > 1 ? responses.removeAt(0) : responses.first;
    return next();
  }

  @override
  Future<void> delete(String id) async => deleted.add(id);

  @override
  Future<Uint8List> thumbnail(String id) async => onePixelPng;

  @override
  Future<PdfDocument> get(String id) => throw UnimplementedError();
  @override
  Future<String> upload(PickedPdf file, {TransferProgress? onProgress, CancelToken? cancelToken}) => throw UnimplementedError();
  @override
  Future<void> saveProgress(String id, int lastPage) async {}
  @override
  Future<Uint8List> download(String id, {TransferProgress? onProgress, CancelToken? cancelToken}) => throw UnimplementedError();
}

PdfDocument pdf(String id, String name, PdfStatus status, {int? pages, int lastPage = 1, bool thumb = false, String? error}) =>
    PdfDocument(
      id: id,
      originalName: name,
      size: 1536000,
      status: status,
      pageCount: pages,
      lastPage: lastPage,
      createdAt: DateTime(2026, 11, 22),
      updatedAt: DateTime(2026, 11, 22),
      hasThumbnail: thumb,
      error: error,
    );

/// The whole app (AuthGate decides login vs library) with fakes injected.
Widget testApp({required KeyValueStore store, AuthRepository? auth, PdfRepository? pdfs}) => ProviderScope(
      retry: (retryCount, error) => null,
      overrides: [
        storeProvider.overrideWithValue(store),
        initialBaseUrlProvider.overrideWithValue('http://test.invalid'),
        if (auth != null) authRepositoryProvider.overrideWithValue(auth),
        if (pdfs != null) pdfRepositoryProvider.overrideWithValue(pdfs),
      ],
      child: const SynPdfApp(),
    );

final onePixelPng = Uint8List.fromList(base64Decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='));
