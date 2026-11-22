import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../config/api_config.dart';
import '../../state/providers.dart';

/// Edit the API base URL and test it against the gateway's /health/live.
/// Used in Settings and on the login screen (before anyone can log in).
class ServerSettingsForm extends ConsumerStatefulWidget {
  const ServerSettingsForm({super.key, this.onSaved});
  final VoidCallback? onSaved;

  @override
  ConsumerState<ServerSettingsForm> createState() => _ServerSettingsFormState();
}

class _ServerSettingsFormState extends ConsumerState<ServerSettingsForm> {
  final _formKey = GlobalKey<FormState>();
  late final TextEditingController _url = TextEditingController(text: ref.read(baseUrlProvider));
  bool _testing = false;
  String? _testResult;
  bool _testOk = false;

  @override
  void dispose() {
    _url.dispose();
    super.dispose();
  }

  Future<void> _test() async {
    if (!_formKey.currentState!.validate()) return;
    setState(() {
      _testing = true;
      _testResult = null;
    });
    final url = normalizeBaseUrl(_url.text);
    try {
      // A bare client: no auth, no global snackbars, short timeout.
      final r = await Dio(BaseOptions(connectTimeout: const Duration(seconds: 5), receiveTimeout: const Duration(seconds: 5)))
          .get<dynamic>('$url/health/live');
      _testOk = r.statusCode == 200;
      _testResult = _testOk ? 'Connected to the SYNpdf gateway.' : 'Unexpected answer (${r.statusCode}).';
    } on DioException catch (e) {
      _testOk = false;
      _testResult = e.type == DioExceptionType.connectionError || e.type == DioExceptionType.connectionTimeout
          ? "Can't reach $url."
          : 'The server answered ${e.response?.statusCode ?? 'with an error'}.';
    }
    if (mounted) setState(() => _testing = false);
  }

  Future<void> _save() async {
    if (!_formKey.currentState!.validate()) return;
    await ref.read(baseUrlProvider.notifier).set(_url.text);
    widget.onSaved?.call();
  }

  Future<void> _reset() async {
    await ref.read(baseUrlProvider.notifier).reset();
    _url.text = ref.read(baseUrlProvider);
    setState(() => _testResult = null);
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Form(
      key: _formKey,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          TextFormField(
            controller: _url,
            keyboardType: TextInputType.url,
            autocorrect: false,
            decoration: const InputDecoration(
              labelText: 'Server address',
              hintText: 'http://192.168.1.20:8080',
              helperText: 'Android emulator: http://10.0.2.2:8080 · phone: your computer\'s LAN IP',
              helperMaxLines: 2,
              prefixIcon: Icon(Icons.dns_outlined),
            ),
            validator: validateBaseUrl,
          ),
          if (_testResult != null) ...[
            const SizedBox(height: 8),
            Row(children: [
              Icon(_testOk ? Icons.check_circle : Icons.error, size: 18, color: _testOk ? colors.primary : colors.error),
              const SizedBox(width: 8),
              Expanded(child: Text(_testResult!)),
            ]),
          ],
          const SizedBox(height: 16),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            alignment: WrapAlignment.end,
            children: [
              TextButton(onPressed: _reset, child: const Text('Reset to default')),
              OutlinedButton.icon(
                onPressed: _testing ? null : _test,
                icon: _testing
                    ? const SizedBox.square(dimension: 16, child: CircularProgressIndicator(strokeWidth: 2))
                    : const Icon(Icons.network_check),
                label: const Text('Test'),
              ),
              FilledButton(onPressed: _save, child: const Text('Save')),
            ],
          ),
        ],
      ),
    );
  }
}

Future<void> showServerSettingsSheet(BuildContext context) => showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (ctx) => Padding(
        padding: EdgeInsets.fromLTRB(24, 0, 24, 24 + MediaQuery.viewInsetsOf(ctx).bottom),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text('Server', style: Theme.of(ctx).textTheme.titleLarge),
            const SizedBox(height: 16),
            ServerSettingsForm(onSaved: () => Navigator.of(ctx).pop()),
          ],
        ),
      ),
    );
