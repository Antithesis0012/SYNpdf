import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:synpdf/src/core/api_exception.dart';
import 'package:synpdf/src/core/secure_store.dart';
import 'package:synpdf/src/models/user.dart';
import 'package:synpdf/src/ui/screens/register_screen.dart';

import 'helpers.dart';

void main() {
  late MemoryStore store;
  late FakeAuthRepository auth;
  late FakePdfRepository pdfs;

  setUp(() {
    store = MemoryStore();
    auth = FakeAuthRepository();
    pdfs = FakePdfRepository()..respond([]);
  });

  Future<void> fillAndSubmit(WidgetTester tester, {String email = 'ada@example.com', String password = 'secret123'}) async {
    await tester.enterText(find.byKey(const Key('login-email')), email);
    await tester.enterText(find.descendant(of: find.byKey(const Key('login-password')), matching: find.byType(TextField)), password);
    await tester.tap(find.byKey(const Key('login-submit')));
  }

  testWidgets('shows the login form when nobody is logged in', (tester) async {
    await tester.pumpWidget(testApp(store: store, auth: auth, pdfs: pdfs));
    await tester.pumpAndSettle();

    expect(find.text('Welcome back'), findsOneWidget);
    expect(find.byKey(const Key('login-email')), findsOneWidget);
    expect(find.text('Server: http://test.invalid'), findsOneWidget);
  });

  testWidgets('validates the form before calling the server', (tester) async {
    await tester.pumpWidget(testApp(store: store, auth: auth, pdfs: pdfs));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('login-submit')));
    await tester.pump();
    expect(find.text('Enter your email'), findsOneWidget);
    expect(find.text('Enter your password'), findsOneWidget);

    await fillAndSubmit(tester, email: 'not-an-email');
    await tester.pump();
    expect(find.text('Enter a valid email address'), findsOneWidget);
    expect(auth.calls, isEmpty);
  });

  testWidgets('shows a spinner while logging in, then opens the library and saves the session', (tester) async {
    final completer = Completer<Session>();
    auth.pending = completer;
    await tester.pumpWidget(testApp(store: store, auth: auth, pdfs: pdfs));
    await tester.pumpAndSettle();

    await fillAndSubmit(tester);
    await tester.pump();
    expect(find.byType(CircularProgressIndicator), findsOneWidget, reason: 'busy button');
    expect(auth.calls, ['login:ada@example.com']);

    completer.complete(Session(token: fakeJwt(), user: testUser));
    await tester.pumpAndSettle();

    expect(find.text('My PDFs'), findsOneWidget);
    expect(find.text('No PDFs yet'), findsOneWidget);
    expect(await store.read(StoreKeys.token), isNotNull);
  });

  testWidgets('shows the server error message and lets the user try again', (tester) async {
    auth.failWith = const ApiException(code: 'INVALID_CREDENTIALS', statusCode: 401, message: 'Invalid email or password');
    await tester.pumpWidget(testApp(store: store, auth: auth, pdfs: pdfs));
    await tester.pumpAndSettle();

    await fillAndSubmit(tester);
    await tester.pumpAndSettle();
    expect(find.text('Invalid email or password'), findsOneWidget);
    expect(find.text('Welcome back'), findsOneWidget, reason: 'still on the login screen');

    // Retry succeeds.
    auth.failWith = null;
    await tester.tap(find.byKey(const Key('login-submit')));
    await tester.pumpAndSettle();
    expect(find.text('My PDFs'), findsOneWidget);
    expect(auth.calls.length, 2);
  });

  testWidgets('a network error is explained', (tester) async {
    auth.failWith = const ApiException(code: 'NETWORK', message: "Can't reach the server.");
    await tester.pumpWidget(testApp(store: store, auth: auth, pdfs: pdfs));
    await tester.pumpAndSettle();
    await fillAndSubmit(tester);
    await tester.pumpAndSettle();
    expect(find.text("Can't reach the server."), findsOneWidget);
  });

  testWidgets('links to the registration screen', (tester) async {
    await tester.pumpWidget(testApp(store: store, auth: auth, pdfs: pdfs));
    await tester.pumpAndSettle();
    await tester.tap(find.text("Don't have an account? Create one"));
    await tester.pumpAndSettle();
    expect(find.byType(RegisterScreen), findsOneWidget);
    expect(find.text('Create your account'), findsOneWidget);
  });

  testWidgets('an expired saved session goes to login and is cleared', (tester) async {
    final expired = MemoryStore({
      StoreKeys.token: fakeJwt(validFor: const Duration(hours: -1)),
      StoreKeys.user: '{"id":"65f0000000000000000000aa","email":"a@b.co","name":"A"}',
    });
    await tester.pumpWidget(testApp(store: expired, auth: auth, pdfs: pdfs));
    await tester.pumpAndSettle();
    expect(find.text('Welcome back'), findsOneWidget);
    expect(await expired.read(StoreKeys.token), isNull);
  });
}
