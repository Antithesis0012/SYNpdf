import 'package:dio/dio.dart';

/// Every failed API call ends up as one of these, so screens only deal with
/// one error type. Built from the backend's error shape
/// `{"error": {"code", "message", "requestId"}}` when there is one.
class ApiException implements Exception {
  const ApiException({
    required this.message,
    this.code = 'UNKNOWN',
    this.statusCode,
    this.requestId,
    this.retryAfter,
  });

  final String message;
  final String code;
  final int? statusCode;
  final String? requestId;

  /// From the `Retry-After` header on 429/503.
  final Duration? retryAfter;

  bool get isNetwork => code == 'NETWORK' || code == 'TIMEOUT';
  bool get isUnauthorized => statusCode == 401;
  bool get isRateLimited => statusCode == 429;
  bool get isUnavailable => statusCode == 503;

  factory ApiException.fromDio(DioException e) {
    if (e.error is ApiException) return e.error! as ApiException;
    switch (e.type) {
      case DioExceptionType.connectionTimeout:
      case DioExceptionType.sendTimeout:
      case DioExceptionType.receiveTimeout:
        return const ApiException(code: 'TIMEOUT', message: 'The server took too long to respond. Please try again.');
      case DioExceptionType.connectionError:
        return const ApiException(
          code: 'NETWORK',
          message: "Can't reach the server. Check your connection and the server address in Settings.",
        );
      case DioExceptionType.cancel:
        return const ApiException(code: 'CANCELLED', message: 'Cancelled');
      default:
        break;
    }

    final response = e.response;
    final status = response?.statusCode;
    String? code;
    String? message;
    String? requestId;
    final data = response?.data;
    if (data is Map && data['error'] is Map) {
      final err = data['error'] as Map;
      code = err['code'] as String?;
      message = err['message'] as String?;
      requestId = err['requestId'] as String?;
    }
    final retryHeader = response?.headers.value('retry-after');
    final retrySeconds = retryHeader == null ? null : int.tryParse(retryHeader);

    return ApiException(
      statusCode: status,
      code: code ?? (status == null ? 'UNKNOWN' : 'HTTP_$status'),
      message: message ?? _fallbackMessage(status),
      requestId: requestId ?? response?.headers.value('x-request-id'),
      retryAfter: retrySeconds == null ? null : Duration(seconds: retrySeconds),
    );
  }

  static String _fallbackMessage(int? status) => switch (status) {
        401 => 'Please log in again.',
        404 => 'Not found.',
        413 => 'The file is too large.',
        429 => 'Too many requests. Please slow down.',
        503 => 'The service is temporarily unavailable. Please try again shortly.',
        final s? when s >= 500 => 'Something went wrong on the server. Please try again.',
        _ => 'Something went wrong. Please try again.',
      };

  @override
  String toString() => 'ApiException($code, $statusCode): $message';
}
