import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'state/providers.dart';
import 'ui/screens/login_screen.dart';
import 'ui/screens/pdf_list_screen.dart';

class SynPdfApp extends ConsumerStatefulWidget {
  const SynPdfApp({super.key});

  @override
  ConsumerState<SynPdfApp> createState() => _SynPdfAppState();
}

class _SynPdfAppState extends ConsumerState<SynPdfApp> {
  final _navigatorKey = GlobalKey<NavigatorState>();

  @override
  Widget build(BuildContext context) {
    // Logged out (manually or by a 401): close every open screen (viewer,
    // settings, ...) so the login screen is what's visible.
    ref.listen(sessionProvider.select((s) => s.value?.user.id), (prev, next) {
      if (prev != null && next == null) {
        _navigatorKey.currentState?.popUntil((route) => route.isFirst);
      }
    });

    return MaterialApp(
      title: 'SYNpdf',
      debugShowCheckedModeBanner: false,
      theme: buildTheme(Brightness.light),
      darkTheme: buildTheme(Brightness.dark),
      themeMode: ref.watch(themeModeProvider),
      navigatorKey: _navigatorKey,
      scaffoldMessengerKey: ref.watch(messengerProvider).key,
      home: const AuthGate(),
    );
  }
}

/// One seed color, two generated palettes: every widget takes its colors from
/// the ColorScheme, so light and dark stay consistent (and contrast-checked by
/// Material) without per-screen dark-mode code.
ThemeData buildTheme(Brightness brightness) {
  final scheme = ColorScheme.fromSeed(seedColor: const Color(0xFF3F51B5), brightness: brightness);
  return ThemeData(
    colorScheme: scheme,
    useMaterial3: true,
    scaffoldBackgroundColor: scheme.surface,
    inputDecorationTheme: const InputDecorationTheme(border: OutlineInputBorder()),
    snackBarTheme: const SnackBarThemeData(behavior: SnackBarBehavior.floating),
    appBarTheme: AppBarTheme(backgroundColor: scheme.surface, surfaceTintColor: scheme.surfaceTint),
  );
}

/// Splash while reading the saved session, then login or the library.
class AuthGate extends ConsumerWidget {
  const AuthGate({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final session = ref.watch(sessionProvider);
    if (session.isLoading && !session.hasValue) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    return session.value == null ? const LoginScreen() : const PdfListScreen();
  }
}
