// GitHub #113：用量查看适配多账号（模型解析 + Widget 行为 + 响应式/主题/语言/语义）。
// 受控测试：fake API，不访问真实宿主/网络。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/usage_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

http.Response _json(Map<String, dynamic> body, [int status = 200]) =>
    http.Response(
      jsonEncode(body),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

Map<String, dynamic> _deepseekSource() => {
  'id': 'deepseek',
  'title': 'DeepSeek',
  'kind': 'balance',
  'amount': '12.50',
  'currency': 'CNY',
  'available': true,
};

Map<String, dynamic> _codexSource({
  List<Map<String, dynamic>>? accounts,
  Map<String, dynamic>? account,
}) => {
  'id': 'codex',
  'title': 'Codex',
  'kind': 'quota',
  'windows': [
    {'window': '5h', 'remainingPercent': 72},
  ],
  'account': account ??
      {'displayName': 'Personal', 'maskedEmail': 'p***@example.com'},
  'accounts': accounts ?? _codexAccounts(),
};

List<Map<String, dynamic>> _codexAccounts() => [
  {
    'id': 'codex-personal',
    'label': 'Personal',
    'maskedEmail': 'p***@example.com',
    'active': true,
    'available': true,
    'windows': [
      {'window': '5h', 'remainingPercent': 72},
    ],
    'credits': {'unlimited': false, 'balance': '8.00'},
    'individualLimit': {
      'limit': '100',
      'used': '28',
      'remaining': '72',
      'remainingPercent': 72,
    },
  },
  {
    'id': 'codex-work',
    'label': 'Work',
    'maskedEmail': 'w***@example.com',
    'active': false,
    'available': false,
    'failure': 'unsupported-multi-account',
  },
  {
    'id': 'codex-studio',
    'label': 'Studio',
    'active': false,
    'available': false,
    'failure': 'unsupported-multi-account',
  },
];

Map<String, dynamic> _opencodeSource({
  List<Map<String, dynamic>>? accounts,
  List<Map<String, dynamic>>? topWindows,
}) => {
  'id': 'opencode-go',
  'title': 'OpenCode Go',
  'kind': 'quota',
  'windows': topWindows ??
      [
        {'window': '5h', 'remainingPercent': 88},
        {'window': 'weekly', 'remainingPercent': 60},
        {'window': 'monthly', 'remainingPercent': 50},
      ],
  'accounts': accounts ?? _opencodeAccounts(),
};

Map<String, dynamic> _goAccount({
  required String id,
  required String label,
  required bool active,
  bool available = true,
  String? failure,
  int? percent,
  String? maskedEmail,
}) => {
  'id': id,
  'label': label,
  'maskedEmail': ?maskedEmail,
  'active': active,
  'available': available,
  'failure': ?failure,
  if (available && percent != null)
    'windows': [
      {'window': '5h', 'remainingPercent': percent},
      {'window': 'weekly', 'remainingPercent': 60},
      {'window': 'monthly', 'remainingPercent': 50},
    ],
};

List<Map<String, dynamic>> _opencodeAccounts() => [
  _goAccount(id: 'go-work', label: 'work-main', active: true, percent: 88),
  _goAccount(id: 'go-personal', label: 'personal-lab', active: false, percent: 38),
  _goAccount(
    id: 'go-team',
    label: 'team-shared',
    active: false,
    available: false,
    failure: 'needs-relogin',
  ),
];

Map<String, dynamic> _body({
  List<Map<String, dynamic>>? sources,
  int failedCount = 0,
}) {
  final list = sources ??
      [_deepseekSource(), _codexSource(), _opencodeSource()];
  return {
    'ok': true,
    'fetchedAt': '2030-01-01T00:00:00Z',
    'availableCount': list.length,
    'failedCount': failedCount,
    'sources': list,
  };
}

class _UsageBackend {
  _UsageBackend([Map<String, dynamic>? body]) : body = body ?? _body();
  Map<String, dynamic> body;
  int status = 200;
  int requests = 0;
  Completer<void>? gate;

  late final Api api = Api(
    client: MockClient((request) async {
      if (request.url.path.endsWith('/api/account-usage')) {
        requests += 1;
        final g = gate;
        if (g != null) {
          gate = null;
          await g.future;
        }
        if (status != 200) {
          return _json({'error': 'usage-boom'}, status);
        }
        return _json(body);
      }
      return _json({'ok': true});
    }),
  )..baseUrl = 'http://issue230.test'
    ..path = '/m'
    ..token = '';
}

Finder _trigger(String sourceId) =>
    find.byKey(ValueKey('usage-account-trigger-$sourceId'));
Finder _panel(String sourceId) =>
    find.byKey(ValueKey('usage-account-panel-$sourceId'));
Finder _option(String sourceId, String accountId) =>
    find.byKey(ValueKey('usage-account-option-$sourceId-$accountId'));
Finder _inTrigger(String sourceId, String text) =>
    find.descendant(of: _trigger(sourceId), matching: find.text(text));
Finder _inOption(String sourceId, String accountId, String text) =>
    find.descendant(of: _option(sourceId, accountId), matching: find.text(text));

Future<void> _pumpUsage(
  WidgetTester tester,
  _UsageBackend backend, {
  Size size = const Size(390, 844),
  TextScaler textScaler = TextScaler.noScaling,
  ThemeData? theme,
  Object? viewKey,
}) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  addTearDown(() async {
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });
  final view = UsageScreen(
    key: ValueKey(viewKey ?? 'usage-view-${_pumpSeq++}'),
    store: AppStore(),
    apiClient: backend.api,
  );
  await tester.pumpWidget(
    MaterialApp(
      theme: theme ?? DshTheme.light(),
      home: MediaQuery(
        data: MediaQueryData(size: size, textScaler: textScaler),
        child: view,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

int _pumpSeq = 0;

Future<void> _tapVisible(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pumpAndSettle();
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

void main() {
  setUp(() {
    L10n.lang = 'zh';
  });
  tearDown(() {
    L10n.lang = 'zh';
  });

  // ── 模型解析 ──────────────────────────────────────────────────────────

  test('模型解析：UsageSource.accounts 字段完整、缺省与坏类型降级', () {
    final snapshot = UsageSnapshot.fromJson(_body());
    final codex = snapshot.sourceOf('codex')!;
    expect(codex.accounts.length, 3);
    expect(codex.accounts[0].id, 'codex-personal');
    expect(codex.accounts[0].label, 'Personal');
    expect(codex.accounts[0].maskedEmail, 'p***@example.com');
    expect(codex.accounts[0].active, isTrue);
    expect(codex.accounts[0].available, isTrue);
    expect(codex.accounts[0].failure, isNull);
    expect(codex.accounts[0].windows.first.remainingPercent, 72);
    expect(codex.accounts[0].credits?.balance, '8.00');
    expect(codex.accounts[0].individualLimit?.remaining, '72');
    expect(codex.accounts[1].failure, 'unsupported-multi-account');
    expect(codex.accounts[1].available, isFalse);
    expect(codex.accounts[1].windows, isEmpty);
    // 旧响应无 accounts[]、坏类型、空字符串字段。
    final legacy = UsageSource.fromJson({
      'id': 'codex',
      'title': 'Codex',
      'kind': 'quota',
      'windows': [
        {'window': '5h', 'remainingPercent': 64},
      ],
    });
    expect(legacy.accounts, isEmpty);
    final bad = UsageSource.fromJson({
      'id': 'opencode-go',
      'kind': 'quota',
      'accounts': 'unexpected',
    });
    expect(bad.accounts, isEmpty);
    final partial = UsageSourceAccount.fromJson({
      'id': 'a',
      'label': 'A',
      'active': 'yes',
      'available': false,
      'failure': '  ',
      'maskedEmail': '  ',
      'windows': {'bad': true},
      'credits': 'bad',
      'individualLimit': 'bad',
    });
    expect(partial.active, isFalse);
    expect(partial.available, isFalse);
    expect(partial.failure, isNull);
    expect(partial.maskedEmail, isNull);
    expect(partial.windows, isEmpty);
    expect(partial.credits, isNull);
    expect(partial.individualLimit, isNull);
    final failureWithoutAvailable = UsageSourceAccount.fromJson({
      'id': 'b',
      'label': 'B',
      'failure': 'timeout',
    });
    expect(failureWithoutAvailable.available, isFalse);
    expect(failureWithoutAvailable.failure, 'timeout');
  });

  // ── A. 显隐与兼容 ────────────────────────────────────────────────────

  testWidgets('A：多账号 >1 显示选择器；单账号/无 accounts/DeepSeek 不显示且旧 UI 不变', (
    tester,
  ) async {
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend);
    expect(_trigger('codex'), findsOneWidget);
    expect(_trigger('opencode-go'), findsOneWidget);
    expect(_trigger('deepseek'), findsNothing);
    expect(find.text('¥'), findsOneWidget);
    expect(find.text('12.50'), findsOneWidget);
    expect(tester.takeException(), isNull);

    // 单账号 Codex 保留既有账号行；OpenCode 无 accounts[] 无新行/无选择器。
    final single = _UsageBackend(
      _body(
        sources: [
          _deepseekSource(),
          _codexSource(accounts: [_codexAccounts().first]),
          _opencodeSource(
            accounts: const [],
            topWindows: [
              {'window': '5h', 'remainingPercent': 77},
              {'window': 'weekly', 'remainingPercent': 66},
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, single);
    expect(_trigger('codex'), findsNothing);
    expect(_trigger('opencode-go'), findsNothing);
    expect(_trigger('deepseek'), findsNothing);
    expect(find.text('Personal · p***@example.com'), findsOneWidget);
    expect(find.text('72% 剩余'), findsOneWidget);
    expect(find.text('77% 剩余'), findsOneWidget);
    expect(tester.takeException(), isNull);

    // 旧版插件：完全无 accounts 字段。
    final legacyBody = _body(
      sources: [
        {
          'id': 'codex',
          'title': 'Codex',
          'kind': 'quota',
          'windows': [
            {'window': 'weekly', 'remainingPercent': 55},
          ],
          'account': {'displayName': 'Old', 'maskedEmail': 'o***@example.com'},
        },
        {
          'id': 'opencode-go',
          'title': 'OpenCode Go',
          'kind': 'quota',
          'windows': [
            {'window': 'monthly', 'remainingPercent': 44},
          ],
        },
      ],
    );
    await _pumpUsage(tester, _UsageBackend(legacyBody));
    expect(_trigger('codex'), findsNothing);
    expect(_trigger('opencode-go'), findsNothing);
    expect(find.text('Old · o***@example.com'), findsOneWidget);
    expect(find.text('55% 剩余'), findsOneWidget);
    expect(find.text('44% 剩余'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  // ── B. 默认、选择与活动语义 ──────────────────────────────────────────

  testWidgets('B/C：默认选活动账号、内联展开、切换非活动账号、只读提示与活动标记', (
    tester,
  ) async {
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend);
    expect(backend.requests, 1);

    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('88% 剩余'), findsOneWidget);
    expect(find.text('38% 剩余'), findsNothing);

    // 点击字段展开：仅内联面板出现、边框 brand、chevron expand_less。
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);
    final panelDecoration = tester.widget<Container>(_panel('opencode-go')).decoration! as BoxDecoration;
    expect(panelDecoration.boxShadow, DshTheme.shadow, reason: '面板阴影复用卡片主题 token');
    expect(
      find.descendant(
        of: _trigger('opencode-go'),
        matching: find.byIcon(Icons.expand_less),
      ),
      findsOneWidget,
    );
    final triggerContainer = tester.widget<Container>(
      find
          .descendant(of: _trigger('opencode-go'), matching: find.byType(Container))
          .first,
    );
    final triggerDecoration = triggerContainer.decoration! as BoxDecoration;
    expect(triggerDecoration.border!.top.color, DshColors.brand(tester.element(find.byType(UsageScreen))));
    expect(triggerDecoration.border!.top.width, 1.5);
    // 列表顺序 = accounts[] 顺序；活动项「当前」，失败项「查询失败」。
    expect(_option('opencode-go', 'go-work'), findsOneWidget);
    expect(_option('opencode-go', 'go-personal'), findsOneWidget);
    expect(_option('opencode-go', 'go-team'), findsOneWidget);
    expect(
      tester.getTopLeft(_option('opencode-go', 'go-work')).dy,
      lessThan(tester.getTopLeft(_option('opencode-go', 'go-personal')).dy),
    );
    expect(
      tester.getTopLeft(_option('opencode-go', 'go-personal')).dy,
      lessThan(tester.getTopLeft(_option('opencode-go', 'go-team')).dy),
    );
    expect(_inOption('opencode-go', 'go-work', '当前'), findsOneWidget);
    expect(_inOption('opencode-go', 'go-team', '查询失败'), findsOneWidget);
    expect(backend.requests, 1, reason: '展开面板不发起网络请求');

    // 选中非活动账号：立即应用、面板收起、不改变 active、显示只读提示。
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    expect(_panel('opencode-go'), findsNothing);
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(_inTrigger('opencode-go', 'work-main'), findsNothing);
    expect(find.text('38% 剩余'), findsOneWidget);
    expect(find.text('88% 剩余'), findsNothing);
    final hint = find.byKey(
      const ValueKey('usage-account-readonly-opencode-go'),
    );
    expect(hint, findsOneWidget);
    expect(find.textContaining('电脑端的当前账号仍为 work-main。'), findsOneWidget);
    expect(backend.requests, 1, reason: '切换账号仅为视图状态，不调用网络/写接口');

    // 重开面板：活动项仍标「当前」，查看中的项被选中，面板底部提示点名活动账号。
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_inOption('opencode-go', 'go-work', '当前'), findsOneWidget);
    expect(_inOption('opencode-go', 'go-personal', '当前'), findsNothing);
    expect(find.textContaining('电脑端的当前账号仍为 work-main。'), findsOneWidget);
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    expect(_panel('opencode-go'), findsNothing);
    expect(_trigger('opencode-go'), findsOneWidget);

    // 选回活动账号：只读提示消失，触发区恢复「当前」。
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-work'));
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('88% 剩余'), findsOneWidget);
    expect(backend.requests, 1);
    expect(tester.takeException(), isNull);
  });

  testWidgets('C：同一时间仅一个面板展开；点击已选项等同收起；不触发网络', (
    tester,
  ) async {
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend);
    await _tapVisible(tester, _trigger('codex'));
    expect(_panel('codex'), findsOneWidget);
    expect(_panel('opencode-go'), findsNothing);
    // 打开 OpenCode Go 时 Codex 面板收起。
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('codex'), findsNothing);
    expect(_panel('opencode-go'), findsOneWidget);
    // 再点字段收起。
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsNothing);
    // 点击当前已选项：收起且选择不变。
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-work'));
    expect(_panel('opencode-go'), findsNothing);
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(backend.requests, 1);
    expect(tester.takeException(), isNull);
  });

  // ── E. 失败与 Codex 占位 ─────────────────────────────────────────────

  testWidgets('E：Codex 非活动占位为中性信息块；OpenCode 失败账号显示稳定文案', (
    tester,
  ) async {
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend);
    expect(_inTrigger('codex', 'Personal'), findsOneWidget);
    expect(_inTrigger('codex', 'p***@example.com'), findsOneWidget);
    expect(_inTrigger('codex', '当前'), findsOneWidget);

    await _tapVisible(tester, _trigger('codex'));
    expect(_inOption('codex', 'codex-personal', '当前'), findsOneWidget);
    expect(_inOption('codex', 'codex-work', '暂不可查看'), findsOneWidget);
    expect(_inOption('codex', 'codex-studio', '暂不可查看'), findsOneWidget);
    expect(_inOption('codex', 'codex-work', '查询失败'), findsNothing);
    await _tapVisible(tester, _option('codex', 'codex-work'));
    expect(_inTrigger('codex', 'Work'), findsOneWidget);
    expect(_inTrigger('codex', 'w***@example.com'), findsOneWidget);
    expect(_inTrigger('codex', '当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-unsupported')), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-codex')), findsOneWidget);
    expect(find.textContaining('电脑端的当前账号仍为 Personal。'), findsOneWidget);
    expect(find.textContaining('暂不可查看此账号的用量。'), findsOneWidget);
    expect(find.text('Credits'), findsNothing);
    expect(find.text('72% 剩余'), findsNothing);
    expect(tester.takeException(), isNull);

    // OpenCode 失败账号。
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-team'));
    expect(_inTrigger('opencode-go', 'team-shared'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-failure-needs-relogin')), findsOneWidget);
    expect(find.text('此账号登录已失效，请在电脑端重新登录后刷新。'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsOneWidget);
    expect(find.text('88% 剩余'), findsNothing);
    expect(find.text('38% 剩余'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('E：活动账号失败但其它可用无来源级横幅/不可用徽标，仍可切换账号', (
    tester,
  ) async {
    final accounts = [
      _goAccount(
        id: 'go-work',
        label: 'work-main',
        active: true,
        available: false,
        failure: 'provider-unavailable',
      ),
      _goAccount(id: 'go-personal', label: 'personal-lab', active: false, percent: 38),
      _goAccount(id: 'go-team', label: 'team-shared', active: false, percent: 61),
    ];
    final backend = _UsageBackend(
      _body(
        sources: [
          _deepseekSource(),
          _opencodeSource(accounts: accounts, topWindows: const []),
        ],
        failedCount: 0,
      ),
    );
    await _pumpUsage(tester, backend);
    expect(find.textContaining('部分额度来源刷新失败'), findsNothing);
    expect(find.text('不可用'), findsNothing);
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('usage-account-failure-provider-unavailable')),
      findsOneWidget,
    );
    expect(find.text('此账号的提供方暂时不可用，请稍后刷新重试。'), findsOneWidget);

    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_inOption('opencode-go', 'go-work', '当前'), findsOneWidget);
    expect(_inOption('opencode-go', 'go-work', '查询失败'), findsOneWidget);
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(find.text('38% 剩余'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('E/边界：各失败码文案、未知码兜底、failure 优先于半截 windows、无数据占位', (
    tester,
  ) async {
    final accounts = [
      _goAccount(id: 'go-active', label: 'current-acc', active: true, percent: 70),
      _goAccount(
        id: 'go-missing',
        label: 'missing-acc',
        active: false,
        available: false,
        failure: 'missing-credential',
      ),
      _goAccount(
        id: 'go-timeout',
        label: 'timeout-acc',
        active: false,
        available: false,
        failure: 'timeout',
      ),
      _goAccount(
        id: 'go-unknown',
        label: 'unknown-acc',
        active: false,
        available: false,
        failure: 'mystery-code',
      ),
      {
        'id': 'go-nodata',
        'label': 'no-data-acc',
        'active': false,
        'available': true,
        'windows': const [],
      },
      {
        'id': 'go-half',
        'label': 'half-acc',
        'active': false,
        'available': false,
        'failure': 'timeout',
        // 契约外防御：failure 与 windows 同时存在时以 failure 为准。
        'windows': [
          {'window': '5h', 'remainingPercent': 12},
        ],
      },
    ];
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(accounts: accounts, topWindows: [
            {'window': '5h', 'remainingPercent': 70},
          ]),
        ],
      ),
    );
    await _pumpUsage(tester, backend);

    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-missing'));
    expect(find.text('此账号缺少可用凭据，无法查询额度。请在电脑端重新配置后刷新。'), findsOneWidget);

    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-timeout'));
    expect(find.text('查询此账号超时，请稍后刷新重试。'), findsOneWidget);

    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-unknown'));
    expect(find.text('此账号的额度暂时无法查询，请稍后刷新重试。'), findsOneWidget);

    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-nodata'));
    expect(find.text('此账号暂无额度数据'), findsOneWidget);

    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-half'));
    expect(find.text('查询此账号超时，请稍后刷新重试。'), findsOneWidget);
    expect(find.text('12% 剩余'), findsNothing, reason: 'failure 优先，不展示半截数据');
    expect(tester.takeException(), isNull);
  });

  // ── D. 刷新与回退 ────────────────────────────────────────────────────

  testWidgets('D：刷新中保持选中与面板开合；活动账号变化后徽标/提示跟随', (
    tester,
  ) async {
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend);
    // 选中非活动账号并展开面板。
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    expect(find.textContaining('电脑端的当前账号仍为 work-main。'), findsOneWidget);
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);
    expect(backend.requests, 1);

    final gate = Completer<void>();
    backend.gate = gate;
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pump();
    // 刷新中：卡片、选中与面板开合保持。
    expect(_panel('opencode-go'), findsOneWidget);
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget);

    // 新快照：宿主活动账号变为 personal-lab，而当前查看账号仍是 personal-lab（变为活动）。
    backend.body = _body(
      sources: [
        _deepseekSource(),
        _opencodeSource(accounts: [
          _goAccount(id: 'go-work', label: 'work-main', active: false, percent: 88),
          _goAccount(id: 'go-personal', label: 'personal-lab', active: true, percent: 38),
          _goAccount(
            id: 'go-team',
            label: 'team-shared',
            active: false,
            available: false,
            failure: 'needs-relogin',
          ),
        ]),
      ],
    );
    gate.complete();
    await tester.pumpAndSettle();
    expect(backend.requests, 2);
    expect(_panel('opencode-go'), findsOneWidget, reason: '刷新保持面板开合');
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget, reason: '刷新保持选中');
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(_inOption('opencode-go', 'go-personal', '当前'), findsOneWidget);
    expect(_inOption('opencode-go', 'go-work', '当前'), findsNothing);
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    expect(_panel('opencode-go'), findsNothing);
    expect(find.text('38% 剩余'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('D：选中消失回退 active→首个无 failure→首个并收起面板；来源级失败保留旧快照', (
    tester,
  ) async {
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend);
    // 选中 personal-lab 并重新展开面板。
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);

    // 刷新后 personal-lab 消失，active 变为 team-shared（即使它带 failure）→ 回退 active 并收起面板。
    backend.body = _body(
      sources: [
        _opencodeSource(accounts: [
          _goAccount(id: 'go-work', label: 'work-main', active: false, percent: 88),
          _goAccount(
            id: 'go-team',
            label: 'team-shared',
            active: true,
            available: false,
            failure: 'provider-unavailable',
          ),
          _goAccount(id: 'go-fresh', label: 'fresh-acc', active: false, percent: 50),
        ]),
      ],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_panel('opencode-go'), findsNothing, reason: '选中消失时收起面板');
    expect(_inTrigger('opencode-go', 'team-shared'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(find.textContaining('此账号的提供方暂时不可用'), findsOneWidget);

    // 再刷新：选中 team-shared 消失，无 active，所有剩余账号都带 failure → 回退首个账号。
    backend.body = _body(
      sources: [
        _opencodeSource(accounts: [
          _goAccount(
            id: 'go-first',
            label: 'first-fail',
            active: false,
            available: false,
            failure: 'timeout',
          ),
          _goAccount(
            id: 'go-second',
            label: 'second-fail',
            active: false,
            available: false,
            failure: 'timeout',
          ),
        ]),
      ],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_inTrigger('opencode-go', 'first-fail'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(find.text('查询此账号超时，请稍后刷新重试。'), findsOneWidget);

    // 无 active 但存在首个无 failure 账号 → 回退该账号。
    backend.body = _body(
      sources: [
        _opencodeSource(accounts: [
          _goAccount(
            id: 'go-fail',
            label: 'fail-first',
            active: false,
            available: false,
            failure: 'timeout',
          ),
          _goAccount(id: 'go-ok', label: 'ok-second', active: false, percent: 44),
        ]),
      ],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_inTrigger('opencode-go', 'ok-second'), findsOneWidget);
    expect(find.text('44% 剩余'), findsOneWidget);

    // 刷新失败：保留旧快照与旧选中，只显示顶部错误提示。
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-ok'));
    backend.status = 500;
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(find.text('额度查询失败，请稍后重试'), findsOneWidget);
    expect(_inTrigger('opencode-go', 'ok-second'), findsOneWidget);
    expect(find.text('44% 剩余'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('D/来源级：partial 横幅仅由来源级 failedCount 触发；来源消失后重新出现恢复默认活动账号', (
    tester,
  ) async {
    final backend = _UsageBackend(_body(failedCount: 1));
    await _pumpUsage(tester, backend);
    expect(find.text('部分额度来源刷新失败，已隐藏不可用来源'), findsOneWidget);
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);

    // 选中非活动账号后，来源从快照消失（来源级失败被隐藏）。
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget);
    backend.body = _body(
      sources: [_deepseekSource()],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_trigger('opencode-go'), findsNothing);
    expect(find.text('部分额度来源刷新失败，已隐藏不可用来源'), findsNothing);

    // 来源重新出现 → 重新默认选活动账号（不保留此前选择）。
    backend.body = _body();
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  // ── F. 响应式、主题、语言与无障碍 ──────────────────────────────────

  testWidgets('F：320px 长账号名 + 大字号 1.5×/2.0× 无溢出；徽标大字号换行到标签下方', (
    tester,
  ) async {
    final longName = 'team-shared-production-workspace-account-${'x' * 48}';
    final accounts = [
      _goAccount(id: 'go-long', label: longName, active: true, percent: 88),
      _goAccount(
        id: 'go-long-fail',
        label: 'failed-${'y' * 55}',
        active: false,
        available: false,
        failure: 'provider-unavailable',
      ),
      _goAccount(
        id: 'go-long-email',
        label: 'codex-account-with-long-name',
        active: false,
        percent: 38,
        maskedEmail: 'long-email-address-${'z' * 30}@example.com',
      ),
    ];
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(accounts: accounts),
          _codexSource(),
        ],
      ),
    );
    await _pumpUsage(
      tester,
      backend,
      size: const Size(320, 700),
      textScaler: const TextScaler.linear(1.5),
    );
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);
    // 大字号：状态徽标移到标签下方（Wrap 呈现）。
    expect(
      find.descendant(
        of: _option('opencode-go', 'go-long'),
        matching: find.byType(Wrap),
      ),
      findsOneWidget,
    );
    await _tapVisible(tester, _option('opencode-go', 'go-long-fail'));
    expect(find.byKey(const ValueKey('usage-account-failure-provider-unavailable')), findsOneWidget);
    expect(tester.takeException(), isNull);

    // 2.0× 也不溢出（标签可截断，语义完整）。
    await _pumpUsage(
      tester,
      backend,
      size: const Size(320, 700),
      textScaler: const TextScaler.linear(2.0),
    );
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);
    expect(tester.takeException(), isNull);

    // 默认字号：徽标在行尾内联（不使用 Wrap）。
    await _pumpUsage(tester, backend, size: const Size(320, 700));
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(
      find.descendant(
        of: _option('opencode-go', 'go-long'),
        matching: find.byType(Wrap),
      ),
      findsNothing,
    );
    // 触发区标签单行省略；列表最长 2 行。
    final triggerLabel = tester.widget<Text>(
      find.descendant(of: _trigger('opencode-go'), matching: find.text(longName)),
    );
    expect(triggerLabel.maxLines, 1);
    expect(triggerLabel.overflow, TextOverflow.ellipsis);
    final optionLabel = tester.widget<Text>(
      find.descendant(
        of: _option('opencode-go', 'go-long'),
        matching: find.text(longName),
      ),
    );
    expect(optionLabel.maxLines, 2);
    expect(optionLabel.overflow, TextOverflow.ellipsis);
    expect(tester.takeException(), isNull);
  });

  testWidgets('F：深色模式走 DshColors token（字段/选中行/边框）', (tester) async {
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend, theme: DshTheme.dark());
    await _tapVisible(tester, _trigger('opencode-go'));
    final darkPanelDecoration = tester.widget<Container>(_panel('opencode-go')).decoration! as BoxDecoration;
    expect(darkPanelDecoration.boxShadow, DshTheme.shadowDark);
    final palette = DshPalette.of(DshSkin.dsh, Brightness.dark);
    final triggerContainer = tester.widget<Container>(
      find
          .descendant(of: _trigger('opencode-go'), matching: find.byType(Container))
          .first,
    );
    final triggerDeco = triggerContainer.decoration! as BoxDecoration;
    expect(triggerDeco.color, palette.bg);
    expect(triggerDeco.border!.top.color, palette.brand);
    final selectedContainer = tester.widget<Container>(
      find
          .descendant(
            of: _option('opencode-go', 'go-work'),
            matching: find.byType(Container),
          )
          .first,
    );
    final selectedDeco = selectedContainer.decoration! as BoxDecoration;
    expect(selectedDeco.color, palette.brandSoft);
    final unselectedContainer = tester.widget<Container>(
      find
          .descendant(
            of: _option('opencode-go', 'go-personal'),
            matching: find.byType(Container),
          )
          .first,
    );
    expect((unselectedContainer.decoration! as BoxDecoration).color, Colors.transparent);
    // 当前/失败徽标使用 ok/warn token。
    final currentChip = tester.widget<Container>(
      find
          .descendant(
            of: _option('opencode-go', 'go-work'),
            matching: find.byType(Container),
          )
          .at(1),
    );
    expect((currentChip.decoration! as BoxDecoration).color, palette.ok.withValues(alpha: 0.12));
    expect(tester.takeException(), isNull);
  });

  testWidgets('F：英文文案、320px 长失败文案/只读提示换行无溢出', (tester) async {
    L10n.lang = 'en';
    final accounts = [
      _goAccount(id: 'go-active', label: 'Personal Workspace', active: true, percent: 70),
      _goAccount(
        id: 'go-fail',
        label: 'team-shared-account',
        active: false,
        available: false,
        failure: 'needs-relogin',
      ),
    ];
    final backend = _UsageBackend(
      _body(sources: [_opencodeSource(accounts: accounts)]),
    );
    await _pumpUsage(
      tester,
      backend,
      size: const Size(320, 700),
      textScaler: const TextScaler.linear(1.5),
    );
    expect(_inTrigger('opencode-go', 'Personal Workspace'), findsOneWidget);
    expect(_inTrigger('opencode-go', 'Current'), findsOneWidget);
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_inOption('opencode-go', 'go-active', 'Current'), findsOneWidget);
    expect(_inOption('opencode-go', 'go-fail', 'Query failed'), findsOneWidget);
    await _tapVisible(tester, _option('opencode-go', 'go-fail'));
    expect(
      find.text("This account's sign-in has expired. Sign in again on your computer, then refresh."),
      findsOneWidget,
    );
    expect(
      find.text(
        'Viewing this account only; the active account on your computer is still Personal Workspace.',
      ),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('F：无障碍语义（button/expanded/selected/liveRegion/标签）与触控目标', (
    tester,
  ) async {
    final handle = tester.ensureSemantics();
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend);

    final triggerNode = tester.getSemantics(_trigger('opencode-go'));
    expect(triggerNode.flagsCollection.isButton, isTrue);
    expect(triggerNode.flagsCollection.isExpanded.toBoolOrNull(), isFalse);
    expect(
      triggerNode.label,
      'OpenCode Go 账号选择器，正在查看 work-main，当前账号。双击展开/收起账号列表。',
    );
    expect(tester.getSize(_trigger('opencode-go')).height, greaterThanOrEqualTo(48));

    await _tapVisible(tester, _trigger('opencode-go'));
    expect(
      tester
          .getSemantics(_trigger('opencode-go'))
          .flagsCollection
          .isExpanded
          .toBoolOrNull(),
      isTrue,
    );
    final workOption = tester.getSemantics(_option('opencode-go', 'go-work'));
    expect(workOption.flagsCollection.isButton, isTrue);
    expect(workOption.flagsCollection.isSelected.toBoolOrNull(), isTrue);
    expect(workOption.label, 'work-main，当前账号');
    expect(tester.getSize(_option('opencode-go', 'go-work')).height, greaterThanOrEqualTo(48));
    final personalOption = tester.getSemantics(_option('opencode-go', 'go-personal'));
    expect(personalOption.flagsCollection.isSelected.toBoolOrNull(), isFalse);
    expect(personalOption.label, 'personal-lab');
    final teamOption = tester.getSemantics(_option('opencode-go', 'go-team'));
    expect(teamOption.label, 'team-shared，查询失败');

    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    expect(
      tester.getSemantics(_trigger('opencode-go')).label,
      'OpenCode Go 账号选择器，正在查看 personal-lab。双击展开/收起账号列表。',
    );
    // 选 Codex 占位账号：中性信息块 liveRegion + 语义标签。
    await _tapVisible(tester, _trigger('codex'));
    expect(
      tester.getSemantics(_option('codex', 'codex-work')).label,
      'Work，w***@example.com，暂不可查看',
    );
    await _tapVisible(tester, _option('codex', 'codex-work'));
    expect(
      tester.getSemantics(_trigger('codex')).label,
      'Codex 账号选择器，正在查看 Work，w***@example.com。双击展开/收起账号列表。',
    );
    expect(
      tester
          .getSemantics(find.byKey(const ValueKey('usage-account-unsupported')))
          .flagsCollection
          .isLiveRegion,
      isTrue,
    );
    // 失败块同样 liveRegion。
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-team'));
    expect(
      tester
          .getSemantics(find.byKey(const ValueKey('usage-account-failure-needs-relogin')))
          .flagsCollection
          .isLiveRegion,
      isTrue,
    );
    expect(tester.takeException(), isNull);
    handle.dispose();
  });

  testWidgets('F：页面保留 AppBar 刷新；顶部刷新触发 accountUsage?refresh=1', (
    tester,
  ) async {
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend);
    expect(find.text('用量与额度'), findsOneWidget);
    expect(find.byTooltip('刷新全部'), findsOneWidget);
    expect(_trigger('opencode-go'), findsOneWidget);
    // 顶部刷新按钮触发 accountUsage?refresh=1。
    await _tapVisible(tester, find.byTooltip('刷新全部'));
    expect(backend.requests, 2);
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('边界：空 label 防御性回退；>5 账号面板限高可滚动', (tester) async {
    final accounts = [
      _goAccount(id: 'go-a', label: '', active: true, percent: 70),
      for (var i = 1; i <= 6; i++)
        _goAccount(id: 'go-$i', label: 'account-$i', active: false, percent: 60),
    ];
    final backend = _UsageBackend(
      _body(sources: [_opencodeSource(accounts: accounts)]),
    );
    await _pumpUsage(tester, backend);
    expect(_inTrigger('opencode-go', '账号 1'), findsOneWidget);
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(
      find.descendant(
        of: _panel('opencode-go'),
        matching: find.byType(SingleChildScrollView),
      ),
      findsOneWidget,
    );
    // 通过滚动可达最后一项并选择。
    final last = _option('opencode-go', 'go-6');
    await tester.ensureVisible(last);
    await tester.pumpAndSettle();
    await tester.tap(last);
    await tester.pumpAndSettle();
    expect(_inTrigger('opencode-go', 'account-6'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('边界：语言切换保持选中与面板开合；离开页面重开回到活动账号', (tester) async {
    // 上游基线 DeepSeek 余额行在英文 390px 下无换行会溢出（与本功能无关）；本用例验证账号选择
    // 在语言切换/重开时的保留语义，使用更宽视口避免被既有布局问题干扰。
    const size = Size(520, 844);
    final backend = _UsageBackend();
    await _pumpUsage(tester, backend, viewKey: 'language', size: size);
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'go-personal'));
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget);
    expect(backend.requests, 1);

    // 切到英文并触发重建：选中 id 与面板开合保持，文案切换。
    L10n.lang = 'en';
    await _pumpUsage(tester, backend, viewKey: 'language', size: size);
    expect(_panel('opencode-go'), findsOneWidget);
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget);
    expect(
      find.text(
        'Viewing this account only; the active account on your computer is still work-main.',
      ),
      findsOneWidget,
    );
    expect(_inOption('opencode-go', 'go-work', 'Current'), findsOneWidget);
    expect(backend.requests, 1);

    // 离开页面重开（新 State）：不持久化选择，回到默认活动账号、面板收起。
    L10n.lang = 'zh';
    await _pumpUsage(tester, backend, viewKey: 'language-reopen', size: size);
    expect(backend.requests, 2);
    expect(_panel('opencode-go'), findsNothing);
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('P2：accountUsage 默认超时 90s（晚于服务端 60s 整体预算），30s 不再提前失败', (tester) async {
    final api = Api(
      client: MockClient((request) => Completer<http.Response>().future),
    )..baseUrl = 'http://issue230-timeout.test'
      ..path = '/m'
      ..token = '';
    Object? error;
    var done = false;
    final future = api.accountUsage().then(
      (_) {
        done = true;
      },
      onError: (Object e) {
        error = e;
      },
    );
    await tester.pump(const Duration(seconds: 30));
    expect(error, isNull, reason: '旧 30s 默认超时不应再先于服务端预算触发');
    expect(done, isFalse);
    await tester.pump(const Duration(seconds: 59));
    expect(error, isNull, reason: '89s 时仍未超时');
    expect(done, isFalse);
    await tester.pump(const Duration(seconds: 2));
    await future;
    expect(error, isA<TimeoutException>());
    expect(done, isFalse);
  });
}
