import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../state/providers.dart';

const _modes = [
  (ThemeMode.system, 'System', Icons.brightness_auto_outlined),
  (ThemeMode.light, 'Light', Icons.light_mode_outlined),
  (ThemeMode.dark, 'Dark', Icons.dark_mode_outlined),
];

/// System / Light / Dark segmented control (Settings).
class ThemeModeSelector extends ConsumerWidget {
  const ThemeModeSelector({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) => SegmentedButton<ThemeMode>(
        segments: [
          for (final (mode, label, icon) in _modes)
            ButtonSegment(value: mode, label: Text(label), icon: Icon(icon)),
        ],
        selected: {ref.watch(themeModeProvider)},
        onSelectionChanged: (s) => ref.read(themeModeProvider.notifier).set(s.first),
      );
}

/// Compact icon menu for screens without Settings (login, register).
class ThemeModeMenuButton extends ConsumerWidget {
  const ThemeModeMenuButton({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final current = ref.watch(themeModeProvider);
    return PopupMenuButton<ThemeMode>(
      tooltip: 'Appearance',
      icon: Icon(_modes.firstWhere((m) => m.$1 == current).$3),
      initialValue: current,
      onSelected: (m) => ref.read(themeModeProvider.notifier).set(m),
      itemBuilder: (_) => [
        for (final (mode, label, icon) in _modes)
          CheckedPopupMenuItem(value: mode, checked: mode == current, child: Row(children: [
            Icon(icon, size: 20),
            const SizedBox(width: 12),
            Text(label),
          ])),
      ],
    );
  }
}
