// GitHub #113：OpenCode Go 0.7.3 停用账号（disabled）在用量页的展示与交互。
// 受控测试：fake API，不访问真实宿主/网络。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/usage_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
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

Map<String, dynamic> _goAccount({
  required String id,
  required String label,
  bool active = false,
  bool disabled = false,
  bool available = true,
  String? failure,
  int? percent,
  List<Map<String, dynamic>>? windows,
}) => {
  'id': id,
  'label': label,
  'active': active,
  if (disabled) 'disabled': true,
  'available': disabled ? false : available,
  if (!disabled && failure != null) 'failure': failure,
  if (!disabled && available)
    'windows': windows ??
        [
          {'window': '5h', 'remainingPercent': percent ?? 80},
          {'window': 'weekly', 'remainingPercent': 60},
        ],
};

Map<String, dynamic> _opencodeSource({
  required List<Map<String, dynamic>> accounts,
  List<Map<String, dynamic>>? topWindows,
}) => {
  'id': 'opencode-go',
  'title': 'OpenCode Go',
  'kind': 'quota',
  'windows': ?topWindows,
  'accounts': accounts,
};

Map<String, dynamic> _body({
  required List<Map<String, dynamic>> sources,
  int failedCount = 0,
}) => {
  'ok': true,
  'fetchedAt': '2030-01-01T00:00:00Z',
  'availableCount': sources.length,
  'failedCount': failedCount,
  'sources': sources,
};

class _UsageBackend {
  _UsageBackend(this.body);
  Map<String, dynamic> body;
  int requests = 0;

  late final Api api = Api(
    client: MockClient((request) async {
      if (request.url.path.endsWith('/api/account-usage')) {
        requests += 1;
        return _json(body);
      }
      return _json({'ok': true});
    }),
  )..baseUrl = 'http://issue235.test'
    ..path = '/m'
    ..token = '';
}

int _pumpSeq = 0;

Finder _trigger(String sourceId) =>
    find.byKey(ValueKey('usage-account-trigger-$sourceId'));
Finder _panel(String sourceId) =>
    find.byKey(ValueKey('usage-account-panel-$sourceId'));
Finder _option(String sourceId, String accountId) =>
    find.byKey(ValueKey('usage-account-option-$sourceId-$accountId'));
Finder _identity(String sourceId) =>
    find.byKey(ValueKey('usage-account-identity-$sourceId'));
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

  test('#113 模型解析：disabled 仅 JSON true 生效、默认 false，旧字段兼容', () {
    final disabled = UsageSourceAccount.fromJson({
      'id': 'a',
      'label': 'Archived',
      'disabled': true,
      'active': true,
      'available': true,
      'failure': 'timeout',
      'windows': [
        {'window': '5h', 'remainingPercent': 10},
      ],
    });
    expect(disabled.disabled, isTrue);
    // 模型原样保留其它字段，UI 以 disabled 为最高优先（防御矛盾数据）。
    expect(disabled.active, isTrue);
    expect(disabled.available, isTrue);
    expect(disabled.failure, 'timeout');
    expect(disabled.windows, isNotEmpty);

    for (final raw in <Object?>[null, false, 'true', 1, 0, <String, dynamic>{}]) {
      final account = UsageSourceAccount.fromJson({
        'id': 'b',
        'label': 'B',
        'disabled': ?raw,
      });
      expect(account.disabled, isFalse, reason: 'disabled=$raw 不应视为 true');
    }
    // 旧响应无 disabled / 无 accounts[] 不破坏既有模型。
    final source = UsageSource.fromJson({
      'id': 'opencode-go',
      'title': 'OpenCode Go',
      'kind': 'quota',
      'accounts': [
        {'id': 'old', 'label': 'Old', 'active': true, 'available': true},
      ],
    });
    expect(source.accounts.single.disabled, isFalse);
    final legacy = UsageSource.fromJson({
      'id': 'codex',
      'kind': 'quota',
      'windows': [
        {'window': '5h', 'remainingPercent': 50},
      ],
    });
    expect(legacy.accounts, isEmpty);
  });

  // ── A. 停用状态与标记 ────────────────────────────────────────────────

  testWidgets('#113 混合启用/停用：默认选活动启用；列表当前+已停用；停用可选并显示中性块+只读提示', (
    tester,
  ) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: [
              _goAccount(id: 'work', label: 'work-main', active: true, percent: 88),
              _goAccount(id: 'archive', label: 'team-archive', disabled: true),
              _goAccount(id: 'lab', label: 'personal-lab', percent: 38),
            ],
            topWindows: [
              {'window': '5h', 'remainingPercent': 88},
              {'window': 'weekly', 'remainingPercent': 60},
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    expect(backend.requests, 1);

    // 默认选中活动启用账号：字段显示 label +「当前」，无停用徽标/只读提示。
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('88% 剩余'), findsOneWidget);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsNothing);

    // 展开列表：活动行「当前」，停用行「已停用」（无当前/查询失败），其余照常。
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);
    expect(_inOption('opencode-go', 'work', '当前'), findsOneWidget);
    expect(_inOption('opencode-go', 'archive', '已停用'), findsOneWidget);
    expect(_inOption('opencode-go', 'archive', '当前'), findsNothing);
    expect(_inOption('opencode-go', 'archive', '查询失败'), findsNothing);
    expect(_inOption('opencode-go', 'lab', '已停用'), findsNothing);
    expect(
      find.descendant(of: _option('opencode-go', 'archive'), matching: find.byType(InkWell)),
      findsOneWidget,
      reason: '停用账号仍可点选（不是按钮禁用）',
    );

    // 选中停用账号：字段换「已停用」+ label（无当前），只读提示点名活动账号，正文中性信息块。
    await _tapVisible(tester, _option('opencode-go', 'archive'));
    expect(_panel('opencode-go'), findsNothing);
    expect(_inTrigger('opencode-go', 'team-archive'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(find.text('当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsOneWidget);
    expect(find.textContaining('电脑端的当前账号仍为 work-main。'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-disabled-body')), findsOneWidget);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsOneWidget);
    // 停用正文无窗口/额度/进度条，无失败/不可用/partial 视觉。
    expect(find.textContaining('% 剩余'), findsNothing);
    expect(find.byType(LinearProgressIndicator), findsNothing);
    expect(find.text('查询失败'), findsNothing);
    expect(find.text('暂不可查看'), findsNothing);
    expect(find.text('不可用'), findsNothing);
    expect(find.textContaining('部分额度来源刷新失败'), findsNothing);
    expect(backend.requests, 1, reason: '选择停用账号仅为视图状态，不触发网络/查询');
    expect(tester.takeException(), isNull);
  });

  testWidgets('#113 全部停用（多账号）：卡片保留、无当前、无只读提示、列表全已停用、默认选首项', (
    tester,
  ) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: [
              _goAccount(id: 'off-a', label: 'archive-a', disabled: true),
              _goAccount(id: 'off-b', label: 'archive-b', disabled: true),
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    expect(find.text('OpenCode Go'), findsOneWidget);
    // 默认选中首个停用账号：字段徽标「已停用」、无「当前」、无只读提示。
    expect(_inTrigger('opencode-go', 'archive-a'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(find.text('当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsOneWidget);
    expect(find.text('不可用'), findsNothing);
    expect(find.textContaining('部分额度来源刷新失败'), findsNothing);

    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);
    expect(_inOption('opencode-go', 'off-a', '已停用'), findsOneWidget);
    expect(_inOption('opencode-go', 'off-b', '已停用'), findsOneWidget);
    expect(_inOption('opencode-go', 'off-a', '当前'), findsNothing);
    expect(_inOption('opencode-go', 'off-b', '当前'), findsNothing);
    expect(_inOption('opencode-go', 'off-a', '查询失败'), findsNothing);
    // 选中第二个停用账号：仍无只读提示（无活动账号可点名），正文保持中性块。
    await _tapVisible(tester, _option('opencode-go', 'off-b'));
    expect(_inTrigger('opencode-go', 'archive-b'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsOneWidget);
    expect(find.text('当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('#113 单一停用账号：无选择器/下拉，标题下非交互身份行 label+已停用徽标+中性块', (
    tester,
  ) async {
    final handle = tester.ensureSemantics();
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: [
              _goAccount(id: 'solo', label: 'solo-archive', disabled: true),
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    expect(_trigger('opencode-go'), findsNothing, reason: '单账号不显示选择器/下拉');
    expect(_panel('opencode-go'), findsNothing);
    expect(_identity('opencode-go'), findsOneWidget);
    expect(
      find.descendant(of: _identity('opencode-go'), matching: find.text('solo-archive')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: _identity('opencode-go'), matching: find.text('已停用')),
      findsOneWidget,
    );
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsOneWidget);
    expect(find.text('当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('不可用'), findsNothing);
    expect(find.textContaining('部分额度来源刷新失败'), findsNothing);
    expect(find.textContaining('% 剩余'), findsNothing);
    // 身份行为静态文本 + 徽标语义，不可点击/非 button。
    final identitySemantics = tester.getSemantics(_identity('opencode-go'));
    expect(identitySemantics.flagsCollection.isButton, isFalse);
    expect(identitySemantics.getSemanticsData().hasAction(SemanticsAction.tap), isFalse);
    expect(identitySemantics.label, 'solo-archive，已停用');
    // 无 chevron。
    expect(find.byIcon(Icons.expand_more), findsNothing);
    expect(find.byIcon(Icons.expand_less), findsNothing);
    expect(tester.takeException(), isNull);
    handle.dispose();
  });

  testWidgets('#113 单一停用账号空 label 防御：身份行显示占位符 —', (tester) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: [
              _goAccount(id: 'solo', label: '', disabled: true),
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    expect(_identity('opencode-go'), findsOneWidget);
    expect(
      find.descendant(of: _identity('opencode-go'), matching: find.text('—')),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('#113 停用优先于矛盾字段（active/available/failure/windows）：只呈现已停用+中性块、不作为活动账号', (
    tester,
  ) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          {
            'id': 'opencode-go',
            'title': 'OpenCode Go',
            'kind': 'quota',
            'windows': [
              {'window': '5h', 'remainingPercent': 55},
            ],
            'accounts': [
              {
                'id': 'work',
                'label': 'work-main',
                'active': true,
                'available': true,
                'windows': [
                  {'window': '5h', 'remainingPercent': 88},
                ],
              },
              {
                'id': 'bad',
                'label': 'contradictory-archive',
                'active': true,
                'disabled': true,
                'available': true,
                'failure': 'needs-relogin',
                'windows': [
                  {'window': '5h', 'remainingPercent': 12},
                ],
              },
            ],
          },
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    // 停用账号不作为活动账号：默认选中真正启用的活动账号 work-main。
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_inOption('opencode-go', 'work', '当前'), findsOneWidget);
    expect(_inOption('opencode-go', 'bad', '已停用'), findsOneWidget);
    expect(_inOption('opencode-go', 'bad', '当前'), findsNothing);
    expect(_inOption('opencode-go', 'bad', '查询失败'), findsNothing);

    // 选中矛盾停用账号：只显示已停用 + 中性文案，不显示当前/失败/额度。
    await _tapVisible(tester, _option('opencode-go', 'bad'));
    expect(_inTrigger('opencode-go', 'contradictory-archive'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-disabled-body')), findsOneWidget);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsOneWidget);
    expect(find.text('查询失败'), findsNothing);
    expect(find.textContaining('登录已失效'), findsNothing);
    expect(find.textContaining('12% 剩余'), findsNothing);
    expect(find.textContaining('55% 剩余'), findsNothing);
    expect(find.byType(LinearProgressIndicator), findsNothing);
    // 存在启用活动账号 work-main → 仍显示只读提示点名它。
    expect(find.textContaining('电脑端的当前账号仍为 work-main。'), findsOneWidget);
    // 不出现停用引发的失败「不可用」徽标与 partial 横幅。
    expect(find.text('不可用'), findsNothing);
    expect(find.textContaining('部分额度来源刷新失败'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('#113 全部停用且来源 available:false 防御：不显示来源「不可用」/partial，仍无当前与只读提示', (
    tester,
  ) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          {
            'id': 'opencode-go',
            'title': 'OpenCode Go',
            'kind': 'quota',
            'available': false,
            'accounts': [
              {
                'id': 'off',
                'label': 'only-off',
                'active': true,
                'disabled': true,
                'available': true,
                'failure': 'timeout',
                'windows': [
                  {'window': '5h', 'remainingPercent': 10},
                ],
              },
            ],
          },
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    expect(_trigger('opencode-go'), findsNothing);
    expect(_identity('opencode-go'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(find.text('当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('不可用'), findsNothing);
    expect(find.textContaining('部分额度来源刷新失败'), findsNothing);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsOneWidget);
    expect(find.textContaining('% 剩余'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  // ── B. 默认与刷新 ────────────────────────────────────────────────────

  testWidgets('#113 刷新：选中停用保持（含开合）；活动变化更新只读提示；消失回退并收起；全部停用无提示', (
    tester,
  ) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: [
              _goAccount(id: 'work', label: 'work-main', active: true, percent: 88),
              _goAccount(id: 'archive', label: 'team-archive', disabled: true),
              _goAccount(id: 'lab', label: 'personal-lab', percent: 38),
            ],
            topWindows: [
              {'window': '5h', 'remainingPercent': 88},
              {'window': 'weekly', 'remainingPercent': 60},
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'archive'));
    expect(_inTrigger('opencode-go', 'team-archive'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsOneWidget);
    expect(find.textContaining('电脑端的当前账号仍为 work-main。'), findsOneWidget);
    // 重新展开面板，验证刷新保持面板开合。
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);

    // 新快照：archive 仍存在且停用；活动账号变为 lab（启用）。
    backend.body = _body(
      sources: [
        _opencodeSource(
          accounts: [
            _goAccount(id: 'work', label: 'work-main', disabled: true),
            _goAccount(id: 'archive', label: 'team-archive', disabled: true),
            _goAccount(id: 'lab', label: 'personal-lab', active: true, percent: 38),
          ],
          topWindows: [
            {'window': '5h', 'remainingPercent': 38},
            {'window': 'weekly', 'remainingPercent': 60},
          ],
        ),
      ],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(backend.requests, 2);
    expect(_panel('opencode-go'), findsOneWidget, reason: '刷新保持面板开合');
    expect(_inTrigger('opencode-go', 'team-archive'), findsOneWidget, reason: '刷新保持选中（停用仍存在）');
    expect(_inTrigger('opencode-go', '已停用'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    // 活动变化：列表中 lab 标当前，只读提示点名 lab。
    expect(_inOption('opencode-go', 'lab', '当前'), findsOneWidget);
    expect(_inOption('opencode-go', 'archive', '已停用'), findsOneWidget);
    expect(find.textContaining('电脑端的当前账号仍为 personal-lab。'), findsOneWidget);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsOneWidget);

    // 选中停用账号消失：回退到活动账号 lab，面板收起。
    backend.body = _body(
      sources: [
        _opencodeSource(
          accounts: [
            _goAccount(id: 'work', label: 'work-main', disabled: true),
            _goAccount(id: 'lab', label: 'personal-lab', active: true, percent: 38),
          ],
          topWindows: [
            {'window': '5h', 'remainingPercent': 38},
            {'window': 'weekly', 'remainingPercent': 60},
          ],
        ),
      ],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_panel('opencode-go'), findsNothing, reason: '选中消失回退时收起面板');
    expect(_inTrigger('opencode-go', 'personal-lab'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('38% 剩余'), findsOneWidget);

    // 无 active、仅剩停用账号：回退首项（停用），无当前、无只读提示、无 partial/不可用。
    backend.body = _body(
      sources: [
        _opencodeSource(
          accounts: [
            _goAccount(id: 'work', label: 'work-main', disabled: true),
            _goAccount(id: 'fresh', label: 'fresh-off', disabled: true),
          ],
        ),
      ],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_inTrigger('opencode-go', 'work-main'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsOneWidget);
    expect(find.text('当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsOneWidget);
    expect(find.text('不可用'), findsNothing);
    expect(find.textContaining('部分额度来源刷新失败'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('#113 刷新：选中启用账号变为停用仍保持选中并切换停用展示；停用重新启用恢复额度展示', (
    tester,
  ) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: [
              _goAccount(id: 'work', label: 'work-main', active: true, percent: 88),
              _goAccount(id: 'archive', label: 'team-archive', percent: 38),
            ],
            topWindows: [
              {'window': '5h', 'remainingPercent': 88},
              {'window': 'weekly', 'remainingPercent': 60},
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'archive'));
    expect(_inTrigger('opencode-go', 'team-archive'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(find.text('38% 剩余'), findsOneWidget);
    expect(find.textContaining('电脑端的当前账号仍为 work-main。'), findsOneWidget);

    // 启用→停用：仍选中同一账号，展示切换为停用状态。
    backend.body = _body(
      sources: [
        _opencodeSource(
          accounts: [
            _goAccount(id: 'work', label: 'work-main', active: true, percent: 88),
            _goAccount(id: 'archive', label: 'team-archive', disabled: true),
          ],
          topWindows: [
            {'window': '5h', 'remainingPercent': 88},
            {'window': 'weekly', 'remainingPercent': 60},
          ],
        ),
      ],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_inTrigger('opencode-go', 'team-archive'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-disabled-body')), findsOneWidget);
    expect(find.text('38% 剩余'), findsNothing);
    expect(find.textContaining('电脑端的当前账号仍为 work-main。'), findsOneWidget);

    // 停用→启用并成为活动账号：保持选中，恢复额度展示与「当前」。
    backend.body = _body(
      sources: [
        _opencodeSource(
          accounts: [
            _goAccount(id: 'work', label: 'work-main', percent: 88),
            _goAccount(id: 'archive', label: 'team-archive', active: true, percent: 38),
          ],
          topWindows: [
            {'window': '5h', 'remainingPercent': 38},
            {'window': 'weekly', 'remainingPercent': 60},
          ],
        ),
      ],
    );
    await tester.tap(find.byTooltip('刷新全部'));
    await tester.pumpAndSettle();
    expect(_inTrigger('opencode-go', 'team-archive'), findsOneWidget);
    expect(_inTrigger('opencode-go', '当前'), findsOneWidget);
    expect(_inTrigger('opencode-go', '已停用'), findsNothing);
    expect(find.byKey(const ValueKey('usage-account-disabled-body')), findsNothing);
    expect(find.text('38% 剩余'), findsOneWidget);
    expect(find.byKey(const ValueKey('usage-account-readonly-opencode-go')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  // ── C. 语义 / 主题 / 响应式 / 英文 ────────────────────────────────────

  testWidgets('#113 无障碍语义：停用项可选、selected/expanded、liveRegion、触发区已停用且不读当前账号', (
    tester,
  ) async {
    final handle = tester.ensureSemantics();
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: [
              _goAccount(id: 'work', label: 'work-main', active: true, percent: 88),
              _goAccount(id: 'archive', label: 'team-archive', disabled: true),
              _goAccount(id: 'lab', label: 'personal-lab', percent: 38),
            ],
            topWindows: [
              {'window': '5h', 'remainingPercent': 88},
              {'window': 'weekly', 'remainingPercent': 60},
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    final triggerNode = tester.getSemantics(_trigger('opencode-go'));
    expect(triggerNode.flagsCollection.isButton, isTrue);
    expect(triggerNode.flagsCollection.isExpanded.toBoolOrNull(), isFalse);
    expect(triggerNode.label, contains('正在查看 work-main'));
    expect(triggerNode.label, contains('当前账号'));
    expect(tester.getSize(_trigger('opencode-go')).height, greaterThanOrEqualTo(48));

    await _tapVisible(tester, _trigger('opencode-go'));
    expect(
      tester.getSemantics(_trigger('opencode-go')).flagsCollection.isExpanded.toBoolOrNull(),
      isTrue,
    );
    final archiveNode = tester.getSemantics(_option('opencode-go', 'archive'));
    expect(archiveNode.flagsCollection.isButton, isTrue, reason: '停用账号不是按钮禁用');
    expect(archiveNode.flagsCollection.isSelected.toBoolOrNull(), isFalse);
    expect(archiveNode.label, 'team-archive，已停用');
    expect(archiveNode.label.contains('当前账号'), isFalse);
    expect(archiveNode.label.contains('查询失败'), isFalse);
    expect(archiveNode.getSemanticsData().hasAction(SemanticsAction.tap), isTrue);
    expect(tester.getSize(_option('opencode-go', 'archive')).height, greaterThanOrEqualTo(48));

    await _tapVisible(tester, _option('opencode-go', 'archive'));
    // 重开面板确认选中停用项 selected=true，且仍不读「当前账号」。
    await _tapVisible(tester, _trigger('opencode-go'));
    final selectedArchive = tester.getSemantics(_option('opencode-go', 'archive'));
    expect(selectedArchive.flagsCollection.isSelected.toBoolOrNull(), isTrue);
    expect(selectedArchive.label, 'team-archive，已停用');
    expect(_inOption('opencode-go', 'work', '当前'), findsOneWidget);
    await _tapVisible(tester, _trigger('opencode-go'));

    final triggerDisabled = tester.getSemantics(_trigger('opencode-go'));
    expect(triggerDisabled.label, contains('已停用'));
    expect(triggerDisabled.label.contains('当前账号'), isFalse);
    expect(triggerDisabled.label.contains('当前'), isFalse);
    final disabledBody = tester.getSemantics(find.byKey(const ValueKey('usage-account-disabled-body')));
    expect(disabledBody.flagsCollection.isLiveRegion, isTrue);
    expect(tester.takeException(), isNull);
    handle.dispose();
  });

  testWidgets('#113 深色主题：已停用徽标/中性信息块走 DshColors token，无新增硬编码色', (
    tester,
  ) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: [
              _goAccount(id: 'work', label: 'work-main', active: true, percent: 88),
              _goAccount(id: 'archive', label: 'team-archive', disabled: true),
            ],
            topWindows: [
              {'window': '5h', 'remainingPercent': 88},
              {'window': 'weekly', 'remainingPercent': 60},
            ],
          ),
        ],
      ),
    );
    await _pumpUsage(tester, backend, theme: DshTheme.dark());
    await _tapVisible(tester, _trigger('opencode-go'));
    await _tapVisible(tester, _option('opencode-go', 'archive'));
    final palette = DshPalette.of(DshSkin.dsh, Brightness.dark);
    final badge = tester.widget<Text>(find.text('已停用'));
    expect(badge.style?.color, palette.ink2);
    final block = tester.widget<Container>(
      find
          .descendant(
            of: find.byKey(const ValueKey('usage-account-disabled-body')),
            matching: find.byType(Container),
          )
          .first,
    );
    final decoration = block.decoration! as BoxDecoration;
    expect(decoration.color, palette.bg);
    expect((decoration.border! as Border).top.color, palette.line);
    final bodyText = tester.widget<Text>(find.text('此账号已在电脑端停用，不查询额度。'));
    expect(bodyText.style?.color, palette.ink2);
    expect(tester.takeException(), isNull);
  });

  testWidgets('#113 英文文案/320px+1.5×与2.0×大字号无溢出：Disabled/中性说明，徽标大字号移至标签下方', (
    tester,
  ) async {
    L10n.lang = 'en';
    final longDisabled = 'team-archive-${'x' * 50}';
    final accounts = [
      _goAccount(id: 'work', label: 'Personal Workspace', active: true, percent: 88),
      _goAccount(id: 'archive', label: longDisabled, disabled: true),
      _goAccount(id: 'lab', label: 'personal-lab', percent: 38),
    ];
    final backend = _UsageBackend(
      _body(
        sources: [
          _opencodeSource(
            accounts: accounts,
            topWindows: [
              {'window': '5h', 'remainingPercent': 88},
              {'window': 'weekly', 'remainingPercent': 60},
            ],
          ),
        ],
      ),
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
    expect(_panel('opencode-go'), findsOneWidget);
    expect(_inOption('opencode-go', 'archive', 'Disabled'), findsOneWidget);
    expect(_inOption('opencode-go', 'archive', 'Query failed'), findsNothing);
    // 大字号：状态徽标换行到标签下方（列表项内使用 Wrap）。
    expect(
      find.descendant(of: _option('opencode-go', 'archive'), matching: find.byType(Wrap)),
      findsOneWidget,
    );
    await _tapVisible(tester, _option('opencode-go', 'archive'));
    expect(_inTrigger('opencode-go', 'Disabled'), findsOneWidget);
    expect(_inTrigger('opencode-go', 'Current'), findsNothing);
    expect(
      find.text('This account is disabled on your computer; its quota is not queried.'),
      findsOneWidget,
    );
    expect(
      find.text(
        'Viewing this account only; the active account on your computer is still Personal Workspace.',
      ),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);

    // 2.0× 同样无溢出。
    await _pumpUsage(
      tester,
      backend,
      size: const Size(320, 700),
      textScaler: const TextScaler.linear(2.0),
    );
    await _tapVisible(tester, _trigger('opencode-go'));
    expect(_panel('opencode-go'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('#113 回归：legacy（无 accounts[]）与单账号启用不出现停用 UI；DeepSeek/Codex 不变', (
    tester,
  ) async {
    final backend = _UsageBackend(
      _body(
        sources: [
          _deepseekSource(),
          {
            'id': 'opencode-go',
            'title': 'OpenCode Go',
            'kind': 'quota',
            'windows': [
              {'window': '5h', 'remainingPercent': 77},
            ],
          },
          {
            'id': 'codex',
            'title': 'Codex',
            'kind': 'quota',
            'windows': [
              {'window': '5h', 'remainingPercent': 72},
            ],
            'accounts': [
              {
                'id': 'codex-personal',
                'label': 'Personal',
                'active': true,
                'available': true,
                'windows': [
                  {'window': '5h', 'remainingPercent': 72},
                ],
              },
              {
                'id': 'codex-work',
                'label': 'Work',
                'active': false,
                'available': false,
                'failure': 'unsupported-multi-account',
              },
            ],
          },
        ],
      ),
    );
    await _pumpUsage(tester, backend);
    expect(find.text('DeepSeek'), findsOneWidget);
    expect(find.text('12.50'), findsOneWidget);
    // legacy OpenCode Go（无 accounts[]）不显示停用 UI/选择器，沿用既有正文。
    expect(find.text('已停用'), findsNothing);
    expect(find.text('此账号已在电脑端停用，不查询额度。'), findsNothing);
    expect(_identity('opencode-go'), findsNothing);
    expect(_trigger('opencode-go'), findsNothing);
    expect(find.text('77% 剩余'), findsOneWidget);
    // Codex 多账号：单账号停用 UI 不串入；启用/占位行为不变。
    expect(_trigger('codex'), findsOneWidget);
    expect(find.text('已停用'), findsNothing);
    expect(tester.takeException(), isNull);
  });
}
