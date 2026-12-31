// DSH 0.4 工作区缺 path 时 App 的防御与工作区选择/筛选行为。
//
// 覆盖：空路径不保存、缺/空 path 条目仍按 sessionIds 归属/显示标题但不选中、
// 抽屉不误标对勾、会话筛选 chip 不全部高亮、有效工作区正常过滤、refreshWorkspaces
// 回退“全部”且不清空会话/其它状态。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/main.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/sheets.dart';
import 'package:dsh_mobile_app/screens/sessions_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Backend {
  _Backend({this.sessionRows = const []});

  List<Map<String, dynamic>> workspaceRows = [];
  final List<Map<String, dynamic>> sessionRows;
  final List<Map<String, dynamic>> creates = [];

  late final Api api = Api(client: MockClient(_handle))
    ..baseUrl = 'http://issue280.test'
    ..path = '/m'
    ..token = '';

  Future<http.Response> _handle(http.Request request) async {
    if (request.url.path == '/m/api/sessions' && request.method == 'POST') {
      creates.add(jsonDecode(request.body) as Map<String, dynamic>);
      return _json({'ok': true, 'sessionId': 'new-280'});
    }
    return switch (request.url.path) {
      '/m/api/workspaces' => _json({'ok': true, 'workspaces': workspaceRows}),
      '/m/api/sessions' => _json({'ok': true, 'sessions': sessionRows}),
      '/m/api/directories' => _json({
        'ok': true,
        'path': request.url.queryParameters['path'] ?? '',
        'dirs': <String>[],
        'files': <String>[],
        'sep': '/',
      }),
      _ => _json({'ok': true}),
    };
  }

  http.Response _json(Map<String, dynamic> body) => http.Response(
    jsonEncode(body),
    200,
    headers: {'content-type': 'application/json; charset=utf-8'},
  );
}

class _DrawerStore extends AppStore {
  _DrawerStore(Api api) : super(apiClient: api) {
    api.token = 'test';
  }

  @override
  void connect() {}

  @override
  Future<bool> refreshAll() async => false;
}

Map<String, dynamic> _sessionRow(
  String id,
  String title, {
  String? cwd,
  int lastMessageAt = 1000,
}) => {
  'id': id,
  'title': title,
  'cwd': ?cwd,
  'createdAt': 1000,
  'lastMessageAt': lastMessageAt,
};

Session _session(
  String id,
  String title, {
  String? cwd,
  int lastMessageAt = 1000,
}) => Session(
  id: id,
  title: title,
  cwd: cwd,
  createdAt: 1000,
  lastMessageAt: lastMessageAt,
);

Future<void> _pumpDrawer(
  WidgetTester tester,
  AppStore store, {
  Size size = const Size(390, 844),
  TextScaler textScaler = TextScaler.noScaling,
  ThemeData? theme,
}) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await store.markIconMigrationTipShown();
  await tester.pumpWidget(
    MaterialApp(
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: size, textScaler: textScaler),
        child: RootScreen(storeOverride: store, apiOverride: store.api),
      ),
    ),
  );
  await tester.pumpAndSettle();
  final scaffold = tester.state<ScaffoldState>(find.byType(Scaffold).first);
  scaffold.openDrawer();
  await tester.pumpAndSettle();
}

Finder _workspaceCheck(String label) => find.descendant(
  of: find.ancestor(of: find.text(label), matching: find.byType(InkWell)),
  matching: find.byIcon(Icons.check),
);

Color? _chipColor(WidgetTester tester, String label) {
  final containers = tester.widgetList<Container>(
    find.ancestor(of: find.text(label), matching: find.byType(Container)),
  );
  for (final container in containers) {
    final decoration = container.decoration;
    if (decoration is BoxDecoration &&
        decoration.borderRadius == BorderRadius.circular(999)) {
      return decoration.color;
    }
  }
  return null;
}

Future<void> _pumpSessions(
  WidgetTester tester,
  AppStore store, {
  Size size = const Size(390, 844),
  TextScaler textScaler = TextScaler.noScaling,
  ThemeData? theme,
}) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(
    MaterialApp(
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: size, textScaler: textScaler),
        child: Scaffold(
          body: SessionsScreen(store: store, onOpenSession: () {}),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('AppStore：空 path 不保存/按全部处理；缺 path 仍按 sessionIds 归属并显示标题', () async {
    SharedPreferences.setMockInitialValues({'dsh_mr_workspace': ''});
    final backend = _Backend();
    final store = AppStore(apiClient: backend.api);
    addTearDown(store.disposeBridge);
    await store.loadPrefs();
    expect(store.workspacePath, isNull);
    expect(store.hasWorkspaceSelection, isFalse);

    store.workspaces = [
      {
        'id': 'w1',
        'path': '/work/a',
        'title': '项目一',
        'sessionIds': ['s1'],
      },
      {
        'id': 'w2',
        'path': '/work/b',
        'title': '项目二',
        'sessionIds': ['s2'],
      },
      {
        'id': 'w3',
        'title': '无路径',
        'sessionIds': ['s3'],
      },
      {
        'id': 'w4',
        'path': '',
        'title': '空路径',
        'sessionIds': ['s4'],
      },
    ];
    store.sessions = [
      // cwd 与 sessionIds 故意不一致：归属仍以 sessionIds 优先。
      _session('s1', '会话一', cwd: '/other/one', lastMessageAt: 4000),
      _session('s2', '会话二', cwd: '/work/a', lastMessageAt: 3000),
      _session('s3', '会话三', cwd: '/work/a', lastMessageAt: 2000),
      _session('s4', '会话四', cwd: '/work/a', lastMessageAt: 1000),
    ];

    expect(store.workspaceLabelOf(store.sessions[2]), '无路径');
    expect(store.workspaceLabelOf(store.sessions[3]), '空路径');
    expect(store.activeSessions.map((s) => s.id).toSet(), {
      's1',
      's2',
      's3',
      's4',
    });

    // 空路径不能保存为选中；没有有效选中时保持“全部”。
    await store.setWorkspace('');
    expect(store.workspacePath, isNull);
    expect(store.hasWorkspaceSelection, isFalse);

    await store.setWorkspace('/work/a');
    expect(store.workspacePath, AppStore.normPath('/work/a'));
    expect(store.hasWorkspaceSelection, isTrue);
    expect(store.workspaceTitle, '项目一');
    // s2/s3 虽 cwd 等于 /work/a，但内核成员关系 sessionIds 优先。
    expect(store.activeSessions.map((s) => s.id), ['s1']);

    // 无效空选择不清掉已有有效选中。
    await store.setWorkspace('');
    expect(store.workspacePath, AppStore.normPath('/work/a'));
    expect(store.activeSessions.map((s) => s.id), ['s1']);

    // 刷新后服务端返回缺少/空 path 的条目：旧选中不再存在 → 回退“全部”，其它状态保留。
    backend.workspaceRows = [
      {
        'id': 'w3',
        'title': '无路径',
        'sessionIds': ['s3'],
      },
      {
        'id': 'w4',
        'path': '',
        'title': '空路径',
        'sessionIds': ['s4'],
      },
    ];
    await store.refreshWorkspaces();
    expect(store.workspacePath, isNull);
    expect(store.workspaces.length, 2);
    expect(store.sessions.length, 4);
    expect(store.activeSessions.map((s) => s.id).toSet(), {
      's1',
      's2',
      's3',
      's4',
    });

    // 标题缺失时回退路径，不崩。
    store.workspaces = [
      {'path': '/work/e'},
    ];
    await store.setWorkspace('/work/e');
    expect(store.workspaceTitle, '/work/e');
    expect(store.activeSessions, isEmpty);
    expect(store.workspaceTitle, isNotNull);
  });

  testWidgets('抽屉：缺/空 path 显示标题但不可选中、不误标对勾；有效工作区正常打勾/选择', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final backend = _Backend();
    final store = _DrawerStore(backend.api);
    addTearDown(store.disposeBridge);
    store.workspaces = [
      {
        'id': 'w1',
        'title': '无路径一',
        'sessionIds': ['s1'],
      },
      {
        'id': 'w2',
        'path': '',
        'title': '空路径二',
        'sessionIds': ['s2'],
      },
      {
        'id': 'w3',
        'path': '/work/three',
        'title': '有效三',
        'sessionIds': ['s3'],
      },
    ];
    await _pumpDrawer(tester, store);
    final scaffold = tester.state<ScaffoldState>(find.byType(Scaffold));

    expect(find.text('全部工作区'), findsOneWidget);
    expect(find.text('无路径一'), findsOneWidget);
    expect(find.text('空路径二'), findsOneWidget);
    expect(find.text('有效三'), findsOneWidget);
    expect(find.byIcon(Icons.check), findsOneWidget);
    expect(_workspaceCheck('全部工作区'), findsOneWidget);
    expect(_workspaceCheck('无路径一'), findsNothing);
    expect(_workspaceCheck('空路径二'), findsNothing);
    expect(_workspaceCheck('有效三'), findsNothing);

    // 缺/空 path 条目点击不选中、不关闭抽屉。
    await tester.tap(find.text('无路径一'));
    await tester.pumpAndSettle();
    expect(store.workspacePath, isNull);
    expect(scaffold.isDrawerOpen, isTrue);
    await tester.tap(find.text('空路径二'));
    await tester.pumpAndSettle();
    expect(store.workspacePath, isNull);
    expect(scaffold.isDrawerOpen, isTrue);

    // 有效路径可选中：抽屉关闭；重开后只有它和“全部”之间仅它打勾。
    await tester.tap(find.text('有效三'));
    await tester.pumpAndSettle();
    expect(store.workspacePath, AppStore.normPath('/work/three'));
    expect(scaffold.isDrawerOpen, isFalse);
    scaffold.openDrawer();
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.check), findsOneWidget);
    expect(_workspaceCheck('有效三'), findsOneWidget);
    expect(_workspaceCheck('全部工作区'), findsNothing);
    expect(_workspaceCheck('无路径一'), findsNothing);
    expect(_workspaceCheck('空路径二'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('会话筛选：缺/空 path 时“全部”高亮、工作区项不高亮也不可误选', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final backend = _Backend(
      sessionRows: [
        _sessionRow('s1', '会话一', cwd: '/one', lastMessageAt: 2000),
        _sessionRow('s2', '会话二', cwd: '/two', lastMessageAt: 1000),
      ],
    );
    final store = AppStore(apiClient: backend.api);
    addTearDown(store.disposeBridge);
    store.workspaces = [
      {
        'id': 'w1',
        'title': '缺路径',
        'sessionIds': ['s1'],
      },
      {
        'id': 'w2',
        'path': '',
        'title': '空路径',
        'sessionIds': ['s2'],
      },
    ];
    await _pumpSessions(tester, store);
    final context = tester.element(find.byType(SessionsScreen));
    final brandSoft = DshColors.brandSoft(context);
    final surface = DshColors.surface(context);

    expect(store.workspacePath, isNull);
    expect(find.text('会话一'), findsOneWidget);
    expect(find.text('会话二'), findsOneWidget);
    expect(_chipColor(tester, '全部'), brandSoft);
    expect(_chipColor(tester, '缺路径'), surface);
    expect(_chipColor(tester, '空路径'), surface);

    await tester.tap(find.text('缺路径'));
    await tester.pumpAndSettle();
    expect(store.workspacePath, isNull);
    expect(find.text('会话一'), findsOneWidget);
    expect(find.text('会话二'), findsOneWidget);
    expect(_chipColor(tester, '全部'), brandSoft);
    expect(_chipColor(tester, '缺路径'), surface);
    expect(_chipColor(tester, '空路径'), surface);

    await tester.tap(find.text('空路径'));
    await tester.pumpAndSettle();
    expect(store.workspacePath, isNull);
    expect(find.text('会话一'), findsOneWidget);
    expect(find.text('会话二'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('会话筛选：有效 path 选择后只显示对应 sessionIds 会话，全部恢复', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final backend = _Backend(
      sessionRows: [
        _sessionRow('s1', '会话一', cwd: '/work/a', lastMessageAt: 2000),
        _sessionRow('s2', '会话二', cwd: '/work/b', lastMessageAt: 1000),
      ],
    );
    final store = AppStore(apiClient: backend.api);
    addTearDown(store.disposeBridge);
    store.workspaces = [
      {
        'id': 'w1',
        'path': '/work/a',
        'title': '项目一',
        'sessionIds': ['s1'],
      },
      {
        'id': 'w2',
        'path': '/work/b',
        'title': '项目二',
        'sessionIds': ['s2'],
      },
    ];
    await _pumpSessions(tester, store);
    final context = tester.element(find.byType(SessionsScreen));
    final brandSoft = DshColors.brandSoft(context);
    final surface = DshColors.surface(context);

    expect(_chipColor(tester, '全部'), brandSoft);
    expect(find.text('会话一'), findsOneWidget);
    expect(find.text('会话二'), findsOneWidget);

    await tester.tap(find.text('项目二'));
    await tester.pumpAndSettle();
    expect(store.workspacePath, AppStore.normPath('/work/b'));
    expect(_chipColor(tester, '项目二'), brandSoft);
    expect(_chipColor(tester, '项目一'), surface);
    expect(_chipColor(tester, '全部'), surface);
    expect(find.text('会话一'), findsNothing);
    expect(find.text('会话二'), findsOneWidget);

    await tester.tap(find.text('全部'));
    await tester.pumpAndSettle();
    expect(store.workspacePath, isNull);
    expect(find.text('会话一'), findsOneWidget);
    expect(find.text('会话二'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('目录选择器：缺/空 path 不可选/不崩/不发送空 cwd；320dp/2.0x/深色/英文无溢出', (
    tester,
  ) async {
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    SharedPreferences.setMockInitialValues({});
    final backend = _Backend();
    backend.workspaceRows = [
      {'id': 'w1', 'title': 'NoPath'},
      {'id': 'w2', 'path': '', 'title': 'EmptyPath'},
      {'id': 'w3', 'path': '/work/valid', 'title': 'Valid'},
    ];
    final store = AppStore(apiClient: backend.api);
    addTearDown(store.disposeBridge);
    final picked = <String>[];

    await tester.binding.setSurfaceSize(const Size(320, 640));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.dark(),
        home: MediaQuery(
          data: const MediaQueryData(
            size: Size(320, 640),
            textScaler: TextScaler.linear(2.0),
          ),
          child: Scaffold(
            body: Builder(
              builder: (context) => ElevatedButton(
                key: const Key('open-dir-picker'),
                onPressed: () => showDirPicker(
                  context,
                  store,
                  picked.add,
                  apiClient: backend.api,
                ),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.byKey(const Key('open-dir-picker')));
    await tester.pumpAndSettle();

    expect(find.text('Registered Workspaces'), findsOneWidget);
    expect(find.text('NoPath'), findsOneWidget);
    expect(find.text('EmptyPath'), findsOneWidget);
    expect(find.text('Valid'), findsOneWidget);
    expect(find.text('/work/valid'), findsOneWidget);

    // 缺/空 path 行不可选：不回调、不关闭弹层、不抛强转异常。
    await tester.tap(find.text('NoPath'));
    await tester.pumpAndSettle();
    expect(picked, isEmpty);
    expect(find.text('Choose Working Directory'), findsOneWidget);
    await tester.tap(find.text('EmptyPath'));
    await tester.pumpAndSettle();
    expect(picked, isEmpty);
    expect(find.text('Choose Working Directory'), findsOneWidget);
    expect(tester.takeException(), isNull);

    // 有效 path 才回调，且是非空字符串。
    await tester.tap(find.text('Valid'));
    await tester.pumpAndSettle();
    expect(picked, ['/work/valid']);
    expect(find.text('Choose Working Directory'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('新建会话默认目录：缺/空 path 跳过并回退首个有效 path；320dp/2.0x/深色/英文', (
    tester,
  ) async {
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    SharedPreferences.setMockInitialValues({});
    final backend = _Backend();
    final store = AppStore(apiClient: backend.api)
      ..catalog = Catalog.fromJson(const {
        'providers': [
          {'id': 'deepseek', 'name': 'DeepSeek', 'dormant': false},
        ],
        'models': [
          {'provider': 'deepseek', 'id': 'm1', 'name': 'Model 1'},
        ],
        'permissionPresets': [
          {
            'id': 'workspace-write',
            'name': 'Workspace Write',
            'description': 'Workspace only',
          },
        ],
        'defaults': {'permissionPreset': 'workspace-write'},
      })
      ..workspaces = [
        {'id': 'w1', 'title': 'NoPath'},
        {'id': 'w2', 'path': '', 'title': 'EmptyPath'},
        {'id': 'w3', 'path': '/work/valid', 'title': 'Valid'},
      ];
    addTearDown(store.disposeBridge);

    await tester.binding.setSurfaceSize(const Size(320, 640));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: DshTheme.dark(),
        home: MediaQuery(
          data: const MediaQueryData(
            size: Size(320, 640),
            textScaler: TextScaler.linear(2.0),
          ),
          child: Scaffold(
            body: Builder(
              builder: (context) => ElevatedButton(
                key: const Key('open-new-session'),
                onPressed: () =>
                    showNewSessionSheet(context, store, (_) async {}),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.byKey(const Key('open-new-session')));
    await tester.pumpAndSettle();

    expect(find.text('New Session'), findsOneWidget);
    expect(find.text('/work/valid'), findsOneWidget);
    expect(find.text('NoPath'), findsNothing);
    expect(tester.takeException(), isNull);

    await tester.ensureVisible(find.text('Create Session'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Create Session'));
    await tester.pumpAndSettle();
    expect(backend.creates, hasLength(1));
    expect(backend.creates.single['cwd'], '/work/valid');
    expect(tester.takeException(), isNull);
  });

  testWidgets('320dp/2.0x/深色/英文：会话筛选在缺/空 path 下无溢出', (tester) async {
    L10n.lang = 'en';
    addTearDown(() => L10n.lang = 'zh');
    SharedPreferences.setMockInitialValues({});
    final backend = _Backend(
      sessionRows: [
        _sessionRow('s1', 'Session One', cwd: '/one', lastMessageAt: 2000),
        _sessionRow('s2', 'Session Two', cwd: '/two', lastMessageAt: 1000),
      ],
    );
    final store = AppStore(apiClient: backend.api);
    addTearDown(store.disposeBridge);
    store.workspaces = [
      {
        'id': 'w1',
        'title': 'NoPath',
        'sessionIds': ['s1'],
      },
      {
        'id': 'w2',
        'path': '',
        'title': 'EmptyPath',
        'sessionIds': ['s2'],
      },
      {'id': 'w3', 'path': '/work/valid', 'title': 'Valid', 'sessionIds': []},
    ];

    await _pumpSessions(
      tester,
      store,
      size: const Size(320, 640),
      textScaler: const TextScaler.linear(2.0),
      theme: DshTheme.dark(),
    );
    expect(find.text('All'), findsOneWidget);
    expect(find.text('NoPath'), findsOneWidget);
    expect(find.text('EmptyPath'), findsOneWidget);
    expect(find.text('Valid'), findsOneWidget);
    expect(find.text('Session One'), findsOneWidget);
    expect(find.text('Session Two'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

}
