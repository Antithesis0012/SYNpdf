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

    ThemeData theme(Brightness b) => ThemeData(
          colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF3F51B5), brightness: b),
          useMaterial3: true,
          inputDecorationTheme: const InputDecorationTheme(border: OutlineInputBorder()),
        );

    return MaterialApp(
      title: 'SYNpdf',
      debugShowCheckedModeBanner: false,
      theme: theme(Brightness.light),
      darkTheme: theme(Brightness.dark),
      navigatorKey: _navigatorKey,
      scaffoldMessengerKey: ref.watch(messengerProvider).key,
      home: const AuthGate(),
    );
  }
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
