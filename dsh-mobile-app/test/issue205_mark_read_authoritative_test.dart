// issue #205（审查 P2）：进会话标已读仍被旧缓存短路。
//
// 根因：`AppStore.markSessionNotifsRead` 把「缓存里有没有该会话未读」当作是否需要
// 刷新服务端列表的判据。缓存里留着一条**旧未读**时 `ids` 非空 → 直接标旧 ID 返回 →
// 后台期间新到的未读永远不会被标。
//
// 修复：每次进会话都先取权威列表；结果带连接代次（profile/host/epoch/identity）守卫，
// 代次变化时旧响应丢弃，不得写缓存、不得据它标已读。
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/store.dart';

Map<String, dynamic> _notifJson(
  String id,
  String sessionId, {
  bool unread = true,
}) => {
  'id': id,
  'kind': 'turn',
  'sessionId': sessionId,
  'title': '标题 $id',
  'detail': '',
  'time': 1,
  'unread': unread,
};

void main() {
  late HttpServer server;
  late List<String> events; // 'GET' | 'POST:<ids>'
  late List<Map<String, dynamic>> served;
  Completer<void>? getGate;

  setUp(() async {
    // TestWidgetsFlutterBinding 默认把所有 HTTP 请求短路成 400——这里是本机
    // loopback 假服务端，必须显式恢复真实 HttpClient（与 issue96 用例同款）。
    HttpOverrides.global = null;
    SharedPreferences.setMockInitialValues({});
    events = [];
    served = [];
    getGate = null;
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((req) async {
      if (req.method == 'GET' && req.uri.path.endsWith('/notifications')) {
        events.add('GET');
        final gate = getGate;
        if (gate != null) await gate.future;
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode({'items': served}))
          ..close();
        return;
      }
      if (req.method == 'POST' &&
          req.uri.path.endsWith('/notifications/read')) {
        final body = await utf8.decoder.bind(req).join();
        final ids = ((jsonDecode(body) as Map)['ids'] as List).cast<String>();
        events.add('POST:${ids.join(',')}');
        req.response
          ..statusCode = HttpStatus.ok
          ..headers.contentType = ContentType.json
          ..write(jsonEncode({'ok': true}))
          ..close();
        return;
      }
      req.response
        ..statusCode = HttpStatus.ok
        ..headers.contentType = ContentType.json
        ..write(jsonEncode({'ok': true}))
        ..close();
    });
    api.baseUrl = 'http://127.0.0.1:${server.port}';
    api.token = '';
  });

  tearDown(() async {
    await server.close(force: true);
  });

  test('旧缓存已有该会话未读 + 宿主另有新未读 → 两条都标已读', () async {
    final store = AppStore();
    // 缓存里只有一条「进后台之前」的旧未读：旧实现到这里 ids 非空就返回了。
    store.notifs = [AppNotification.fromJson(_notifJson('n-old', 'session-1'))];
    // 权威列表：旧未读仍在 + 后台新到一条。
    served = [
      _notifJson('n-other', 'session-2'),
      _notifJson('n-old', 'session-1'),
      _notifJson('n-new', 'session-1'),
    ];

    await store.markSessionNotifsRead('session-1');

    expect(events.first, 'GET', reason: '不能以缓存里有未读为跳过依据，必须先取权威列表');
    expect(
      events.where((e) => e.startsWith('POST:')).toList(),
      ['POST:n-old,n-new'],
      reason: '旧缓存只给了 n-old；新到的 n-new 也必须标已读',
    );
  });

  test('权威列表里该会话无未读 → 不发 mark 请求', () async {
    final store = AppStore();
    store.notifs = [AppNotification.fromJson(_notifJson('n-old', 'session-1'))];
    served = [
      _notifJson('n-old', 'session-1', unread: false),
      _notifJson('n-other', 'session-2'),
    ];

    await store.markSessionNotifsRead('session-1');

    expect(events.where((e) => e.startsWith('POST:')), isEmpty);
    expect(store.notifs.length, 2, reason: '权威列表仍要落到缓存');
  });

  test('请求期间连接代次变化 → 旧响应被丢弃，不写缓存、不标已读', () async {
    final store = AppStore();
    store.notifs = [AppNotification.fromJson(_notifJson('n-old', 'session-1'))];
    served = [_notifJson('n-new', 'session-1')];

    final gate = Completer<void>();
    getGate = gate;
    final future = store.markSessionNotifsRead('session-1');
    // 等 GET 真正发出（handler 里已记事件并在 gate 上挂起），再模拟连接切换。
    final deadline = DateTime.now().add(const Duration(seconds: 5));
    while (!events.contains('GET') && DateTime.now().isBefore(deadline)) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(events, contains('GET'));
    api.invalidateConnection(); // 代次递增：这份响应属于上一个连接
    gate.complete();

    await future;

    expect(
      events.where((e) => e.startsWith('POST:')),
      isEmpty,
      reason: '代次已变，旧列表不得据以标已读',
    );
    expect(
      store.notifs.map((n) => n.id).toList(),
      ['n-old'],
      reason: '代次已变，旧列表不得覆盖缓存',
    );
  });
}
