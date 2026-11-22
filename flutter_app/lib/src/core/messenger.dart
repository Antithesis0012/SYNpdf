import 'package:flutter/material.dart';

/// App-wide snackbars that can be shown from outside the widget tree
/// (e.g. from the HTTP interceptor). Rate-limit and outage messages are
/// throttled so a burst of failing requests shows one message, not ten.
class AppMessenger {
  AppMessenger({DateTime Function()? clock}) : _now = clock ?? DateTime.now;

  final GlobalKey<ScaffoldMessengerState> key = GlobalKey<ScaffoldMessengerState>();
  final DateTime Function() _now;
  final Map<String, DateTime> _lastShown = {};

  void show(String message, {bool isError = false, String? throttleKey, Duration throttle = const Duration(seconds: 4)}) {
    if (throttleKey != null) {
      final last = _lastShown[throttleKey];
      if (last != null && _now().difference(last) < throttle) return;
      _lastShown[throttleKey] = _now();
    }
    final messenger = key.currentState;
    if (messenger == null) return;
    final colors = Theme.of(messenger.context).colorScheme;
    messenger
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(
        content: Text(message),
        behavior: SnackBarBehavior.floating,
        backgroundColor: isError ? colors.error : null,
      ));
  }

  void rateLimited(Duration? retryAfter) {
    final seconds = retryAfter?.inSeconds;
    show(
      seconds == null || seconds <= 0
          ? "Whoa, slow down a little! Please try again in a moment."
          : 'Whoa, slow down a little! Please try again in $seconds second${seconds == 1 ? '' : 's'}.',
      throttleKey: '429',
    );
  }

  void unavailable() {
    show('Service temporarily unavailable. Please try again shortly.', isError: true, throttleKey: '503');
  }
}
