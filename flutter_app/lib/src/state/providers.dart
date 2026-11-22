import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart' show ThemeMode;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../config/api_config.dart';
import '../core/api_client.dart';
import '../core/api_exception.dart';
import '../core/messenger.dart';
import '../core/secure_store.dart';
import '../data/auth_repository.dart';
import '../data/pdf_repository.dart';
import '../models/pdf_document.dart';
import '../models/user.dart';

// Infrastructure

final storeProvider = Provider<KeyValueStore>((ref) => SecureStore());

final messengerProvider = Provider<AppMessenger>((ref) => AppMessenger());

/// The base URL saved in a previous run (loaded in main() before runApp).
final initialBaseUrlProvider = Provider<String>((ref) => defaultBaseUrl());

/// Current API base URL; changing it rebuilds the HTTP client.
final baseUrlProvider = NotifierProvider<BaseUrlController, String>(BaseUrlController.new);

class BaseUrlController extends Notifier<String> {
  @override
  String build() => ref.watch(initialBaseUrlProvider);

  Future<void> set(String url) async {
    final value = normalizeBaseUrl(url);
    await ref.read(storeProvider).write(StoreKeys.baseUrl, value);
    state = value;
  }

  Future<void> reset() async {
    await ref.read(storeProvider).delete(StoreKeys.baseUrl);
    state = defaultBaseUrl();
  }
}

/// Replaces dio's network transport. Null in the app; tests use it to answer
/// requests without a server while keeping the real interceptor in the loop.
final httpAdapterProvider = Provider<HttpClientAdapter?>((ref) => null);

// Appearance

/// Theme saved in a previous run (loaded in main() before runApp, so the first
/// frame already has the right colors, with no light-to-dark flash).
final initialThemeModeProvider = Provider<ThemeMode>((ref) => ThemeMode.system);

/// System / light / dark, chosen in Settings or on the login screen; saved per device.
final themeModeProvider = NotifierProvider<ThemeModeController, ThemeMode>(ThemeModeController.new);

class ThemeModeController extends Notifier<ThemeMode> {
  @override
  ThemeMode build() => ref.watch(initialThemeModeProvider);

  Future<void> set(ThemeMode mode) async {
    state = mode;
    await ref.read(storeProvider).write(StoreKeys.themeMode, mode.name);
  }

  static ThemeMode parse(String? value) =>
      ThemeMode.values.firstWhere((m) => m.name == value, orElse: () => ThemeMode.system);
}

final dioProvider = Provider<Dio>((ref) {
  final messenger = ref.watch(messengerProvider);
  final dio = createDio(
    ref.watch(baseUrlProvider),
    ApiHooks(
      // Read lazily at request time, so logging in doesn't rebuild the client.
      token: () => ref.read(sessionProvider).value?.token,
      onUnauthorized: () => ref.read(sessionProvider.notifier).expire(),
      onRateLimited: messenger.rateLimited,
      onUnavailable: messenger.unavailable,
    ),
  );
  final adapter = ref.watch(httpAdapterProvider);
  if (adapter != null) dio.httpClientAdapter = adapter;
  return dio;
});

final authRepositoryProvider = Provider<AuthRepository>((ref) => HttpAuthRepository(ref.watch(dioProvider)));
final pdfRepositoryProvider = Provider<PdfRepository>((ref) => HttpPdfRepository(ref.watch(dioProvider)));

// Session

/// The logged-in user, or null. Loading only while reading secure storage at startup.
final sessionProvider = AsyncNotifierProvider<SessionController, Session?>(SessionController.new);

class SessionController extends AsyncNotifier<Session?> {
  KeyValueStore get _store => ref.read(storeProvider);

  @override
  Future<Session?> build() async {
    final token = await _store.read(StoreKeys.token);
    final userJson = await _store.read(StoreKeys.user);
    if (token == null || userJson == null) return null;
    try {
      final session = Session(token: token, user: User.fromJson(jsonDecode(userJson) as Map<String, dynamic>));
      if (session.isExpired) {
        await _clear();
        return null;
      }
      return session;
    } catch (_) {
      await _clear(); // corrupt entry: start clean
      return null;
    }
  }

  Future<void> login(String email, String password) async {
    final session = await ref.read(authRepositoryProvider).login(email: email, password: password);
    await _save(session);
  }

  Future<void> register(String name, String email, String password) async {
    final session = await ref.read(authRepositoryProvider).register(name: name, email: email, password: password);
    await _save(session);
  }

  Future<void> logout() async {
    await _clear();
    state = const AsyncData(null);
  }

  /// Called by the HTTP client when an authenticated request gets 401.
  Future<void> expire() async {
    if (state.value == null) return;
    await logout();
    ref.read(messengerProvider).show('Your session has expired. Please log in again.');
  }

  Future<void> _save(Session session) async {
    await _store.write(StoreKeys.token, session.token);
    await _store.write(StoreKeys.user, jsonEncode(session.user.toJson()));
    state = AsyncData(session);
  }

  Future<void> _clear() async {
    await _store.delete(StoreKeys.token);
    await _store.delete(StoreKeys.user);
  }
}

// PDF list

/// The user's PDFs. Re-fetches itself every few seconds while any PDF is
/// still "processing", so status badges and thumbnails update on their own.
final pdfListProvider = AsyncNotifierProvider<PdfListController, List<PdfDocument>>(PdfListController.new);

class PdfListController extends AsyncNotifier<List<PdfDocument>> {
  static const pollInterval = Duration(seconds: 3);
  Timer? _poll;

  PdfRepository get _repo => ref.read(pdfRepositoryProvider);

  @override
  Future<List<PdfDocument>> build() async {
    // Start over when the account (or server) changes.
    ref.watch(sessionProvider.select((s) => s.value?.user.id));
    ref.watch(pdfRepositoryProvider);
    ref.onDispose(() => _poll?.cancel());
    _poll?.cancel();
    final items = await _repo.list();
    _schedulePoll(items);
    return items;
  }

  void _schedulePoll(List<PdfDocument> items, {Duration? after}) {
    _poll?.cancel();
    if (items.any((p) => p.status == PdfStatus.processing)) {
      _poll = Timer(after ?? pollInterval, _pollOnce);
    }
  }

  Future<void> _pollOnce() async {
    try {
      final items = await _repo.list();
      if (!ref.mounted) return;
      state = AsyncData(items);
      _schedulePoll(items);
    } catch (_) {
      // Keep showing what we have; try again a bit later.
      if (ref.mounted && state.value != null) _schedulePoll(state.value!, after: pollInterval * 2);
    }
  }

  /// Pull-to-refresh. With data on screen, errors are rethrown (shown as a
  /// snackbar) and the list stays; without data, the error state is shown.
  Future<void> refresh() async {
    try {
      final items = await _repo.list();
      if (!ref.mounted) return;
      state = AsyncData(items);
      _schedulePoll(items);
    } on ApiException catch (e, st) {
      if (!ref.mounted) return;
      if (state.value == null) {
        state = AsyncError(e, st);
      } else {
        rethrow;
      }
    }
  }

  /// Retry from the error state.
  void retry() => ref.invalidateSelf();

  Future<void> delete(String id) async {
    await _repo.delete(id);
    if (!ref.mounted) return;
    state = AsyncData([...?state.value?.where((p) => p.id != id)]);
    ref.invalidate(thumbnailProvider(id));
  }

  /// Reflect a progress save locally (the server already has it).
  void setLastPage(String id, int page) {
    final items = state.value;
    if (items == null) return;
    state = AsyncData([for (final p in items) p.id == id ? p.copyWith(lastPage: page) : p]);
  }
}

/// Page-1 thumbnail PNG. Cached for the session (thumbnails never change).
final thumbnailProvider = FutureProvider.family<Uint8List, String>(
  (ref, id) => ref.watch(pdfRepositoryProvider).thumbnail(id),
);

// Upload

/// Opens the platform file picker for a single PDF. A provider so widget tests can fake it.
final pdfPickerProvider = Provider<Future<PickedPdf?> Function()>((ref) => () async {
      final files = await FilePicker.pickFiles(type: FileType.custom, allowedExtensions: ['pdf']);
      if (files.isEmpty) return null;
      final f = files.first;
      final size = f.lengthSync() ?? await f.length() ?? 0;
      return PickedPdf(name: f.name, size: size, openRead: f.readAsByteStream);
    });

enum UploadPhase { idle, uploading, success, failure }

class UploadState {
  const UploadState({this.phase = UploadPhase.idle, this.file, this.sent = 0, this.total = 0, this.error, this.pdfId});

  final UploadPhase phase;
  final PickedPdf? file;
  final int sent;
  final int total;
  final String? error;
  final String? pdfId;

  double? get progress => total > 0 ? sent / total : null;
}

final uploadProvider = NotifierProvider.autoDispose<UploadController, UploadState>(UploadController.new);

class UploadController extends Notifier<UploadState> {
  CancelToken? _cancel;

  @override
  UploadState build() {
    ref.onDispose(() => _cancel?.cancel());
    return const UploadState();
  }

  /// Pick a file and upload it. Returns false if the user cancelled the picker.
  Future<bool> pickAndUpload() async {
    final file = await ref.read(pdfPickerProvider)();
    if (file == null || !ref.mounted) return false;
    await upload(file);
    return true;
  }

  Future<void> upload(PickedPdf file) async {
    if (!file.name.toLowerCase().endsWith('.pdf')) {
      state = UploadState(phase: UploadPhase.failure, file: file, error: 'Only PDF files can be uploaded.');
      return;
    }
    if (file.size > maxUploadBytes) {
      state = UploadState(
        phase: UploadPhase.failure,
        file: file,
        error: 'This file is ${formatBytes(file.size)}. The limit is ${formatBytes(maxUploadBytes)}.',
      );
      return;
    }
    _cancel = CancelToken();
    state = UploadState(phase: UploadPhase.uploading, file: file, total: file.size);
    try {
      final id = await ref.read(pdfRepositoryProvider).upload(
            file,
            cancelToken: _cancel,
            onProgress: (sent, total) {
              if (ref.mounted) state = UploadState(phase: UploadPhase.uploading, file: file, sent: sent, total: total);
            },
          );
      if (!ref.mounted) return;
      state = UploadState(phase: UploadPhase.success, file: file, pdfId: id, sent: file.size, total: file.size);
      unawaited(ref.read(pdfListProvider.notifier).refresh().catchError((_) {}));
    } on ApiException catch (e) {
      if (!ref.mounted) return;
      state = e.code == 'CANCELLED'
          ? const UploadState()
          : UploadState(phase: UploadPhase.failure, file: file, error: e.message);
    }
  }

  void cancel() => _cancel?.cancel();

  void reset() => state = const UploadState();
}
