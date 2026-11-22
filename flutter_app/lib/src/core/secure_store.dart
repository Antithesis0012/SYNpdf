import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Small key-value store for the session and settings.
/// Abstract so tests can use [MemoryStore] instead of the platform keychain.
abstract class KeyValueStore {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

/// Keychain (iOS/macOS), Keystore-backed encrypted prefs (Android),
/// libsecret (Linux), DPAPI (Windows), WebCrypto + localStorage (Web).
class SecureStore implements KeyValueStore {
  SecureStore([FlutterSecureStorage? storage]) : _storage = storage ?? const FlutterSecureStorage();
  final FlutterSecureStorage _storage;

  @override
  Future<String?> read(String key) => _storage.read(key: key);
  @override
  Future<void> write(String key, String value) => _storage.write(key: key, value: value);
  @override
  Future<void> delete(String key) => _storage.delete(key: key);
}

class MemoryStore implements KeyValueStore {
  MemoryStore([Map<String, String>? initial]) : _data = {...?initial};
  final Map<String, String> _data;

  @override
  Future<String?> read(String key) async => _data[key];
  @override
  Future<void> write(String key, String value) async => _data[key] = value;
  @override
  Future<void> delete(String key) async => _data.remove(key);
}

abstract final class StoreKeys {
  static const token = 'auth_token';
  static const user = 'auth_user';
  static const baseUrl = 'api_base_url';
  static const themeMode = 'theme_mode';
}
