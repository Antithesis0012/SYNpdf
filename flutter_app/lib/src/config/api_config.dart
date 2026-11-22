import 'package:flutter/foundation.dart';

/// Where the API gateway is, by default.
///
/// Priority:
///  1. a URL the user saved in Settings (handled by `baseUrlProvider`)
///  2. `--dart-define=API_BASE_URL=http://192.168.1.20:8080` at build time
///  3. a platform default:
///     - Android emulator: `10.0.2.2` is the host machine's localhost
///     - everything else (web, desktop, iOS simulator): `localhost`
///
/// A physical phone needs the computer's LAN IP, set in Settings or via 2.
String defaultBaseUrl() {
  const fromDefine = String.fromEnvironment('API_BASE_URL');
  if (fromDefine.isNotEmpty) return normalizeBaseUrl(fromDefine);
  if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android) {
    return 'http://10.0.2.2:8080';
  }
  return 'http://localhost:8080';
}

/// Trim whitespace and trailing slashes so paths can be appended safely.
String normalizeBaseUrl(String url) => url.trim().replaceAll(RegExp(r'/+$'), '');

/// Returns an error message, or null if [url] is a usable http(s) base URL.
String? validateBaseUrl(String? url) {
  final value = normalizeBaseUrl(url ?? '');
  final uri = Uri.tryParse(value);
  if (value.isEmpty || uri == null || !uri.hasScheme || uri.host.isEmpty) {
    return 'Enter a URL like http://192.168.1.20:8080';
  }
  if (uri.scheme != 'http' && uri.scheme != 'https') return 'URL must start with http:// or https://';
  return null;
}

/// Largest upload the server accepts (gateway → pdf-service limit).
const maxUploadBytes = 50 * 1024 * 1024;
