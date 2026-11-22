// The whole error path, end to end inside the app: real dio client and
// interceptor → app state → what the user sees. Only the network transport
// is fake.
import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:synpdf/src/app.dart';
import 'package:synpdf/src/core/secure_store.dart';
import 'package:synpdf/src/state/providers.dart';

import 'helpers.dart';

/// Answers GET /pdfs with whatever the test sets.
class ScriptedAdapter implements HttpClientAdapter {
  int status = 200;
  Map<String, dynamic> body = {'items': []};
  Map<String, List<String>> headers = {};

  @override
  Future<ResponseBody> fetch(RequestOptions o, Stream<Uint8List>? _, Future<void>? _) async =>
      ResponseBody.fromString(jsonEncode(body), status, headers: {
        Headers.contentTypeHeader: ['application/json'],
        ...headers,
      });

  @override
  void close({bool force = false}) {}
}

void main() {
  late ScriptedAdapter adapter;
  late MemoryStore store;

  Widget app() => ProviderScope(
        retry: (retryCount, error) => null,
        overrides: [
          storeProvider.overrideWithValue(store),
          initialBaseUrlProvider.overrideWithValue('http://api.test'),
          httpAdapterProvider.overrideWithValue(adapter),
        ],
        child: const SynPdfApp(),
      );

  setUp(() {
    adapter = ScriptedAdapter();
    store = loggedInStore();
  });

  testWidgets('429: friendly "slow down" snackbar with the Retry-After seconds', (tester) async {
    adapter
      ..status = 429
      ..body = {'error': {'code': 'RATE_LIMITED', 'message': 'Too many requests, retry in 3s', 'requestId': 'r-429'}}
      ..headers = {'retry-after': ['3']};
    await tester.pumpWidget(app());
    await tester.pumpAndSettle();

    expect(find.text('Whoa, slow down a little! Please try again in 3 seconds.'), findsOneWidget);
    expect(find.text("Couldn't load your PDFs"), findsOneWidget, reason: 'and the screen offers a retry');
    expect(find.text('Request ID: r-429'), findsOneWidget);
  });

  testWidgets('503: "service temporarily unavailable", then Try again recovers', (tester) async {
    adapter
      ..status = 503
      ..body = {'error': {'code': 'SERVICE_UNAVAILABLE', 'message': 'pdf-service is temporarily unavailable, please retry shortly'}};
    await tester.pumpWidget(app());
    await tester.pumpAndSettle();

    expect(find.text('Service temporarily unavailable. Please try again shortly.'), findsOneWidget);
    expect(find.text('pdf-service is temporarily unavailable, please retry shortly'), findsOneWidget);

    adapter
      ..status = 200
      ..body = {'items': []};
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();
    expect(find.text('No PDFs yet'), findsOneWidget);
  });

  testWidgets('401 on an authenticated request: token cleared, back to login, explained', (tester) async {
    adapter
      ..status = 401
      ..body = {'error': {'code': 'TOKEN_EXPIRED', 'message': 'Session expired, please log in again'}};
    await tester.pumpWidget(app());
    await tester.pumpAndSettle();

    expect(find.text('Welcome back'), findsOneWidget);
    expect(find.text('Your session has expired. Please log in again.'), findsOneWidget);
    expect(await store.read(StoreKeys.token), isNull);
  });

  testWidgets('no connection: explains what to check', (tester) async {
    adapter.status = 200;
    await tester.pumpWidget(ProviderScope(
      retry: (retryCount, error) => null,
      overrides: [
        storeProvider.overrideWithValue(store),
        initialBaseUrlProvider.overrideWithValue('http://api.test'),
        httpAdapterProvider.overrideWithValue(_OfflineAdapter()),
      ],
      child: const SynPdfApp(),
    ));
    await tester.pumpAndSettle();
    expect(find.textContaining("Can't reach the server"), findsOneWidget);
    expect(find.byIcon(Icons.wifi_off_rounded), findsOneWidget);
  });
}

class _OfflineAdapter implements HttpClientAdapter {
  @override
  Future<ResponseBody> fetch(RequestOptions o, Stream<Uint8List>? _, Future<void>? _) =>
      throw DioException.connectionError(requestOptions: o, reason: 'offline');

  @override
  void close({bool force = false}) {}
}
