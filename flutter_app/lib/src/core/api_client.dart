import 'package:dio/dio.dart';

import 'api_exception.dart';

/// Hooks the interceptor calls into app state (kept as callbacks so this file
/// has no Flutter or Riverpod dependencies and is easy to test).
class ApiHooks {
  const ApiHooks({
    required this.token,
    required this.onUnauthorized,
    required this.onRateLimited,
    required this.onUnavailable,
  });

  /// Current JWT, or null when logged out.
  final String? Function() token;

  /// A request that carried a token got 401: the session is over.
  final void Function() onUnauthorized;

  /// 429 Too Many Requests, with the server's Retry-After.
  final void Function(Duration? retryAfter) onRateLimited;

  /// 503: circuit breaker open / no healthy replica.
  final void Function() onUnavailable;
}

Dio createDio(String baseUrl, ApiHooks hooks) {
  final dio = Dio(BaseOptions(
    baseUrl: baseUrl,
    connectTimeout: const Duration(seconds: 10),
    receiveTimeout: const Duration(seconds: 60),
    // Let every status through to the interceptor; it decides what is an error.
    validateStatus: (s) => s != null && s < 400,
  ));
  dio.interceptors.add(AuthErrorInterceptor(hooks));
  return dio;
}

/// - attaches `Authorization: Bearer <jwt>` when logged in (never to /auth/*)
/// - 401 on an authenticated request → session expired (log out)
/// - 429 → "slow down" with Retry-After
/// - 503 → "service temporarily unavailable"
/// - turns every error into an [ApiException]
class AuthErrorInterceptor extends Interceptor {
  AuthErrorInterceptor(this.hooks);
  final ApiHooks hooks;

  /// Login and register are public. Sending a token there is pointless, and a
  /// 401 for a wrong password must never be read as "session expired".
  static bool _isAuthEndpoint(RequestOptions o) => o.path.startsWith('/auth/');

  @override
  void onRequest(RequestOptions options, RequestInterceptorHandler handler) {
    final token = hooks.token();
    if (token != null && !_isAuthEndpoint(options) && !options.headers.containsKey('Authorization')) {
      options.headers['Authorization'] = 'Bearer $token';
    }
    handler.next(options);
  }

  @override
  void onError(DioException err, ErrorInterceptorHandler handler) {
    final apiError = ApiException.fromDio(err);
    final hadToken = err.requestOptions.headers.containsKey('Authorization') && !_isAuthEndpoint(err.requestOptions);

    if (apiError.isUnauthorized && hadToken) {
      // A wrong password on /auth/login is also 401, but carries no token,
      // so it doesn't log anyone out.
      hooks.onUnauthorized();
    } else if (apiError.isRateLimited) {
      hooks.onRateLimited(apiError.retryAfter);
    } else if (apiError.isUnavailable) {
      hooks.onUnavailable();
    }

    handler.next(err.copyWith(error: apiError));
  }
}

/// Run a request and rethrow failures as [ApiException].
Future<T> apiCall<T>(Future<T> Function() request) async {
  try {
    return await request();
  } on DioException catch (e) {
    throw ApiException.fromDio(e);
  }
}
