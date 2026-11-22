import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:synpdf/src/core/api_client.dart';
import 'package:synpdf/src/core/api_exception.dart';

/// Answers every request with a fixed status, headers and body.
class FakeAdapter implements HttpClientAdapter {
  FakeAdapter(this.status, {this.body = const {}, this.headers = const {}});
  final int status;
  final Map<String, dynamic> body;
  final Map<String, List<String>> headers;
  RequestOptions? last;

  @override
  Future<ResponseBody> fetch(RequestOptions options, Stream<Uint8List>? requestStream, Future<void>? cancelFuture) async {
    last = options;
    return ResponseBody.fromString(jsonEncode(body), status, headers: {
      Headers.contentTypeHeader: ['application/json'],
      ...headers,
    });
  }

  @override
  void close({bool force = false}) {}
}

void main() {
  late List<String> events;
  String? token;

  Dio client(FakeAdapter adapter) {
    final dio = createDio(
      'http://api.test',
      ApiHooks(
        token: () => token,
        onUnauthorized: () => events.add('unauthorized'),
        onRateLimited: (d) => events.add('rateLimited:${d?.inSeconds}'),
        onUnavailable: () => events.add('unavailable'),
      ),
    );
    dio.httpClientAdapter = adapter;
    return dio;
  }

  setUp(() {
    events = [];
    token = 'jwt-123';
  });

  test('attaches the bearer token when logged in', () async {
    final adapter = FakeAdapter(200);
    await client(adapter).get<dynamic>('/pdfs');
    expect(adapter.last!.headers['Authorization'], 'Bearer jwt-123');
  });

  test('401 on an authenticated request ends the session', () async {
    final dio = client(FakeAdapter(401, body: {'error': {'code': 'TOKEN_EXPIRED', 'message': 'Session expired', 'requestId': 'r1'}}));
    await expectLater(
      apiCall(() => dio.get<dynamic>('/pdfs')),
      throwsA(isA<ApiException>().having((e) => e.code, 'code', 'TOKEN_EXPIRED').having((e) => e.requestId, 'requestId', 'r1')),
    );
    expect(events, ['unauthorized']);
  });

  test('401 without a token (wrong password) does not log anyone out', () async {
    token = null;
    final dio = client(FakeAdapter(401, body: {'error': {'code': 'INVALID_CREDENTIALS', 'message': 'Invalid email or password'}}));
    await expectLater(apiCall(() => dio.post<dynamic>('/auth/login')), throwsA(isA<ApiException>()));
    expect(events, isEmpty);
  });

  test('never sends the token to /auth/*, so a wrong password while logged in does not log out', () async {
    final adapter = FakeAdapter(401, body: {'error': {'code': 'INVALID_CREDENTIALS', 'message': 'Invalid email or password'}});
    await expectLater(apiCall(() => client(adapter).post<dynamic>('/auth/login')), throwsA(isA<ApiException>()));
    expect(adapter.last!.headers.containsKey('Authorization'), isFalse);
    expect(events, isEmpty);
  });

  test('429 reports Retry-After', () async {
    final dio = client(FakeAdapter(429, body: {'error': {'code': 'RATE_LIMITED', 'message': 'Too many requests'}}, headers: {
      'retry-after': ['3'],
    }));
    await expectLater(
      apiCall(() => dio.get<dynamic>('/pdfs')),
      throwsA(isA<ApiException>().having((e) => e.retryAfter, 'retryAfter', const Duration(seconds: 3))),
    );
    expect(events, ['rateLimited:3']);
  });

  test('503 reports the service as unavailable', () async {
    final dio = client(FakeAdapter(503, body: {'error': {'code': 'SERVICE_UNAVAILABLE', 'message': 'pdf-service is temporarily unavailable'}}));
    await expectLater(apiCall(() => dio.get<dynamic>('/pdfs')), throwsA(isA<ApiException>().having((e) => e.isUnavailable, 'isUnavailable', true)));
    expect(events, ['unavailable']);
  });

  test('a response without the error shape still gets a friendly message', () async {
    final dio = client(FakeAdapter(500));
    await expectLater(
      apiCall(() => dio.get<dynamic>('/pdfs')),
      throwsA(isA<ApiException>().having((e) => e.message, 'message', contains('Something went wrong'))),
    );
  });
}
