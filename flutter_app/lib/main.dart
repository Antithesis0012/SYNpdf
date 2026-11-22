import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:pdfrx/pdfrx.dart';

import 'src/app.dart';
import 'src/config/api_config.dart';
import 'src/core/secure_store.dart';
import 'src/state/providers.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  pdfrxFlutterInitialize(dismissPdfiumWasmWarnings: true);

  // Restore a server address saved in Settings before the first request.
  final store = SecureStore();
  String? savedUrl;
  String? savedTheme;
  try {
    savedUrl = await store.read(StoreKeys.baseUrl);
    savedTheme = await store.read(StoreKeys.themeMode);
  } catch (_) {
    // unreadable storage: fall back to the defaults
  }

  runApp(ProviderScope(
    // Screens show errors with their own "Try again" button, so turn off
    // Riverpod's automatic retry of failed providers.
    retry: (retryCount, error) => null,
    overrides: [
      storeProvider.overrideWithValue(store),
      initialBaseUrlProvider.overrideWithValue(savedUrl ?? defaultBaseUrl()),
      initialThemeModeProvider.overrideWithValue(ThemeModeController.parse(savedTheme)),
    ],
    child: const SynPdfApp(),
  ));
}
