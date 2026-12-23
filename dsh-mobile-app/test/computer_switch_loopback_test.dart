import 'dart:convert';
import 'dart:io';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/connection_manager.dart';
import 'package:dsh_mobile_app/credential_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('两台独立 HTTP 主机共用会话名，迁移、往返切换与删除均隔离', () async {
    final original = HttpOverrides.current;
    HttpOverrides.global = null;
    addTearDown(() => HttpOverrides.global = original);
    final received = <String>[];
    Future<String> start(String label, String path) async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      server.listen((request) async {
        final body = await utf8.decoder.bind(request).join();
        expect(request.headers.value('x-mobile-token'), 'test-$label');
        expect(request.uri.path.startsWith('$path/api/'), isTrue);
        if (request.uri.path.endsWith('/send')) {
          received.add('$label:${jsonDecode(body)['text']}');
        }
        request.response.headers.contentType = ContentType.json;
        request.response.write(
          jsonEncode({
            'ok': true,
            'plugin': {'hostId': label},
            'reply': label,
          }),
        );
        await request.response.close();
      });
      return 'http://127.0.0.1:${server.port}';
    }

    final home = await start('home', '/m');
    final office = await start('office', '/office');
    SharedPreferences.setMockInitialValues({
      'dsh_mr_base': '$home/m/',
      'dsh_mr_token': 'test-home',
    });
    final api = Api();
    final creds = MemoryCredentialStore();
    final manager = ConnectionManager(api: api, credentials: creds);
    await manager.load();
    final a = manager.active!;
    expect(a.displayName, '默认电脑');
    expect(a.primaryBase, home);
    expect(a.path, '/m');
    final b = await manager.addProfile(
      displayName: '公司',
      baseUrl: office,
      path: '/office',
      token: 'test-office',
      note: '2 楼',
      insecureConfirmed: true,
    );
    expect(manager.matchEndpoint('$office/office/')?.id, b.id);
    expect(manager.matchEndpoint('$office/m'), isNull);
    await manager.moveProfile(b.id, -1);
    expect(manager.profiles.first.id, b.id);
    for (final item in [(b, 'office'), (a, 'home')]) {
      final timer = Stopwatch()..start();
      await manager.commitSwitch(await manager.stageSwitch(item.$1.id));
      final reply = await api.postJson('/api/send', {
        'sessionId': 'same',
        'text': item.$2,
      });
      expect(reply['reply'], item.$2);
      expect(timer.elapsed, lessThan(const Duration(seconds: 3)));
    }
    expect(received, ['office:office', 'home:home']);
    final reloaded = ConnectionManager(api: Api(), credentials: creds);
    await reloaded.load();
    expect(reloaded.profiles.first.note, '2 楼');
    expect(reloaded.active?.id, a.id);
    await reloaded.deleteProfile(b.id);
    expect(await creds.readToken(b.id), isNull);
    expect(await creds.readToken(a.id), 'test-home');
  });
}
