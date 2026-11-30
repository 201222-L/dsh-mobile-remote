// v3.4：智能体团队（Team）开关——模型/推理菜单里的当前会话开关。
//
// 契约（docs/03-api.md §6.29）：
// - `config.teamMode == null` 表示宿主不支持（或该会话没有投影）→ 隐藏开关；
// - `enabled` 只认插件回传值，App 不做乐观更新；
// - 新建会话草稿不提供团队开关（内核在创建时决定默认）。
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/sheets.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final catalog = Catalog.fromJson({
    'defaults': {'provider': 'a', 'model': 'alpha'},
    'models': [
      {'provider': 'a', 'id': 'alpha', 'name': 'Alpha'},
    ],
  });

  test('SessionConfig 解析 teamMode：缺失与 null 都是"不支持"', () {
    expect(SessionConfig.fromJson({}).teamMode, isNull);
    expect(SessionConfig.fromJson({'teamMode': null}).teamMode, isNull);
    // 旧插件把字段省略/给 null 时不能抛，也不能伪造一个"已关闭"的开关。
    expect(SessionConfig.fromJson({'teamMode': 'oops'}).teamMode, isNull);
  });

  test('SessionConfig 解析 teamMode：enabled/tasks/failure/source', () {
    final mode = SessionConfig.fromJson({
      'teamMode': {
        'supported': true,
        'enabled': true,
        'tasks': 3,
        'failure': 'TEAM_TASK_STALE_REVISION',
        'source': 'projection',
      },
    }).teamMode;
    expect(mode, isNotNull);
    expect(mode!.enabled, isTrue);
    expect(mode.tasks, 3);
    expect(mode.failure, 'TEAM_TASK_STALE_REVISION');
    expect(mode.source, 'projection');
  });

  test('teamMode 空 failure 与脏 tasks 归一，不把空串当真错误', () {
    final mode = SessionConfig.fromJson({
      'teamMode': {'enabled': false, 'tasks': 'x', 'failure': ''},
    }).teamMode;
    expect(mode!.enabled, isFalse);
    expect(mode.tasks, 0);
    expect(mode.failure, isNull);
  });

  testWidgets('支持时菜单显示团队开关，状态取自服务端', (tester) async {
    final store = AppStore()
      ..catalog = catalog
      ..sessionConfig = SessionConfig(
        provider: 'a',
        model: 'alpha',
        teamMode: const SessionTeamMode(enabled: true, tasks: 2),
      );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => showModelSheet(context, store),
              child: const Text('Open picker'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open picker'));
    await tester.pumpAndSettle();
    expect(find.text('启用智能体团队协作'), findsOneWidget);
    expect(find.text('共享任务板 · 2 个任务'), findsOneWidget);
    final toggle = tester.widget<Switch>(find.byType(Switch));
    expect(toggle.value, isTrue);
  });

  testWidgets('宿主不支持（teamMode 为 null）时不渲染开关', (tester) async {
    final store = AppStore()
      ..catalog = catalog
      ..sessionConfig = SessionConfig(provider: 'a', model: 'alpha');
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => showModelSheet(context, store),
              child: const Text('Open picker'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open picker'));
    await tester.pumpAndSettle();
    expect(find.text('启用智能体团队协作'), findsNothing);
    expect(find.byType(Switch), findsNothing);
  });

  test('currentSessionIsSubagent 只认 origin：fork（仅 parentSession）仍是新的根', () {
    final store = AppStore()
      ..sessionId = 'sub'
      ..sessions = [
        Session(id: 'sub', createdAt: 0, origin: 'subagent', parentSession: 'root'),
        Session(id: 'fork', createdAt: 0, parentSession: 'root'),
        Session(id: 'root', createdAt: 0),
      ];
    expect(store.currentSessionIsSubagent, isTrue);
    store.sessionId = 'fork';
    expect(store.currentSessionIsSubagent, isFalse);
    store.sessionId = 'missing';
    expect(store.currentSessionIsSubagent, isFalse);
    store.sessionId = null;
    expect(store.currentSessionIsSubagent, isFalse);
  });

  testWidgets('子代理会话不显示团队开关（即使宿主下发了 teamMode）', (tester) async {
    final store = AppStore()
      ..catalog = catalog
      ..sessionId = 'sub'
      ..sessions = [Session(id: 'sub', createdAt: 0, origin: 'subagent')]
      ..sessionConfig = SessionConfig(
        provider: 'a',
        model: 'alpha',
        teamMode: const SessionTeamMode(enabled: true),
      );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => showModelSheet(context, store),
              child: const Text('Open picker'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open picker'));
    await tester.pumpAndSettle();
    expect(find.text('启用智能体团队协作'), findsNothing);
  });

  testWidgets('新建会话草稿不显示团队开关', (tester) async {
    final store = AppStore()
      ..catalog = catalog
      ..sessionConfig = SessionConfig(
        provider: 'a',
        model: 'alpha',
        teamMode: const SessionTeamMode(enabled: false),
      );
    final draft = NewSessionModelDraft();
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              onPressed: () => showModelSheet(context, store, draft: draft),
              child: const Text('Open picker'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Open picker'));
    await tester.pumpAndSettle();
    expect(find.text('启用智能体团队协作'), findsNothing);
  });
}
