import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:synpdf/src/app.dart';
import 'package:synpdf/src/core/secure_store.dart';
import 'package:synpdf/src/state/providers.dart';
import 'package:synpdf/src/ui/screens/settings_screen.dart';

import 'helpers.dart';

void main() {
  ThemeMode appMode(WidgetTester t) => t.widget<MaterialApp>(find.byType(MaterialApp)).themeMode!;
  Brightness shown(WidgetTester t) => Theme.of(t.element(find.byType(Scaffold).first)).brightness;

  Widget app(MemoryStore store, {ThemeMode initial = ThemeMode.system}) => ProviderScope(
        retry: (retryCount, error) => null,
        overrides: [
          storeProvider.overrideWithValue(store),
          initialBaseUrlProvider.overrideWithValue('http://test.invalid'),
          initialThemeModeProvider.overrideWithValue(initial),
          authRepositoryProvider.overrideWithValue(FakeAuthRepository()),
          pdfRepositoryProvider.overrideWithValue(FakePdfRepository()..respond([])),
        ],
        child: const SynPdfApp(),
      );

  testWidgets('follows the system by default', (tester) async {
    tester.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
    addTearDown(tester.platformDispatcher.clearPlatformBrightnessTestValue);
    await tester.pumpWidget(app(MemoryStore()));
    await tester.pumpAndSettle();
    expect(appMode(tester), ThemeMode.system);
    expect(shown(tester), Brightness.dark);
  });

  testWidgets('choosing Dark on the login screen applies it and saves it', (tester) async {
    tester.platformDispatcher.platformBrightnessTestValue = Brightness.light;
    addTearDown(tester.platformDispatcher.clearPlatformBrightnessTestValue);
    final store = MemoryStore();
    await tester.pumpWidget(app(store));
    await tester.pumpAndSettle();
    expect(shown(tester), Brightness.light);

    await tester.tap(find.byTooltip('Appearance'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Dark'));
    await tester.pumpAndSettle();

    expect(appMode(tester), ThemeMode.dark);
    expect(shown(tester), Brightness.dark);
    expect(await store.read(StoreKeys.themeMode), 'dark');
  });

  testWidgets('a saved choice is used from the first frame; Settings can change it', (tester) async {
    final store = loggedInStore();
    await tester.pumpWidget(app(store, initial: ThemeMode.dark));
    await tester.pumpAndSettle();
    expect(shown(tester), Brightness.dark);

    await tester.tap(find.byTooltip('Settings'));
    await tester.pumpAndSettle();
    expect(find.byType(SettingsScreen), findsOneWidget);
    await tester.tap(find.text('Light'));
    await tester.pumpAndSettle();

    expect(appMode(tester), ThemeMode.light);
    expect(shown(tester), Brightness.light);
    expect(await store.read(StoreKeys.themeMode), 'light');
  });

  test('every screen gets its colors from one generated scheme per brightness', () {
    final light = buildTheme(Brightness.light);
    final dark = buildTheme(Brightness.dark);
    expect(light.colorScheme.brightness, Brightness.light);
    expect(dark.colorScheme.brightness, Brightness.dark);
    expect(dark.scaffoldBackgroundColor, dark.colorScheme.surface);
    expect(light.colorScheme.primary, isNot(dark.colorScheme.primary));
  });
}
