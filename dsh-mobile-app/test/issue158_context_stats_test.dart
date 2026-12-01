// issue #158：输入区上下文统计抽屉（入口 / 三 Tab / 旧宿主降级 / 失败重试 /
// 切会话关闭 / 320+深色+1.5×+2.0×）。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/context_stats.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/chat_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/theme.dart';
import 'package:dsh_mobile_app/widgets/context_stats_sheet.dart';
import 'package:dsh_mobile_app/turn_process.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _session = 'session-158';

http.Response _json(Map<String, dynamic> body, [int status = 200]) =>
    http.Response(
      jsonEncode(body),
      status,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

List<Map<String, dynamic>> _history() => [
  {
    'seq': 1,
    'type': 'turn/start',
    'data': {'turn': 1},
    'time': 1000,
  },
  {
    'seq': 2,
    'type': 'user/message',
    'data': {'messageId': 'u1', 'text': '看看上下文', 'sourceKind': 'user'},
    'time': 1010,
  },
  {
    'seq': 3,
    'type': 'assistant/message',
    'data': {'messageId': 'a1', 'turn': 1, 'text': '好的，已统计。'},
    'time': 1020,
  },
  {
    'seq': 4,
    'type': 'turn/end',
    'data': {'turn': 1},
    'time': 1030,
  },
];

Map<String, dynamic> _fullStats() => {
  'ok': true,
  'sessionId': _session,
  'pressure': {
    'pressureTokens': 1000,
    'projectedTokens': 2400,
    'contextWindow': 8000,
    'percent': 30,
  },
  'breakdown': {
    'systemTokens': 400,
    'toolsTokens': 600,
    'messageTokens': 800,
    'estimated': true,
  },
  'tokenUsage': {
    'uncachedInput': 100,
    'output': 50,
    'cacheRead': 300,
    'cacheWrite': 100,
    'cacheHitRate': 0.6,
  },
  'timing': {
    'turns': 2,
    'steps': 4,
    'llmMs': 1000,
    'toolMs': 500,
    'ttftMs': 400,
    'decodeMs': 2000,
    'avgTtftMs': 200,
    'tps': 50,
  },
  'sources': {
    'pressure': 'provider',
    'breakdown': 'heuristic',
    'tokenUsage': 'provider',
    'timing': 'session-stats',
  },
  'asOfSeq': 4,
};

Map<String, dynamic> _statsMissingToken(int projected, int asOfSeq) => {
  'ok': true,
  'sessionId': _session,
  'pressure': {
    'pressureTokens': 1000,
    'projectedTokens': projected,
    'contextWindow': 8000,
    'percent': (projected / 8000 * 100).round(),
  },
  'timing': {
    'turns': 1,
    'steps': 1,
    'llmMs': 10,
    'toolMs': 20,
    'ttftMs': 30,
    'decodeMs': 40,
    'avgTtftMs': 30,
    'tps': 2.5,
  },
  'asOfSeq': asOfSeq,
};

Map<String, dynamic> _statsWithProjected(int projected, int asOfSeq) => {
  'ok': true,
  'sessionId': _session,
  'pressure': {
    'pressureTokens': 1000,
    'projectedTokens': projected,
    'contextWindow': 8000,
    'percent': (projected / 8000 * 100).round(),
  },
  'breakdown': {
    'systemTokens': 400,
    'toolsTokens': 600,
    'messageTokens': 800,
    'estimated': true,
  },
  'tokenUsage': {
    'uncachedInput': 100,
    'output': 50,
    'cacheRead': 300,
    'cacheWrite': 100,
    'cacheHitRate': 0.6,
  },
  'timing': {
    'turns': 1,
    'steps': 1,
    'llmMs': 10,
    'toolMs': 20,
    'ttftMs': 30,
    'decodeMs': 40,
    'avgTtftMs': 30,
    'tps': 2.5,
  },
  'asOfSeq': asOfSeq,
};

Map<String, dynamic> _legacyUsage() => {
  'ok': true,
  'usage': {
    'inputTokens': 100,
    'outputTokens': 50,
    'cacheReadTokens': 300,
    'cacheWriteTokens': 100,
    'pressureTokens': 2000,
  },
  'contextWindow': 8000,
};

class _Backend {
  _Backend({
    this.statsStatus = 200,
    this.statsBody,
    Map<String, dynamic>? usage,
  }) : usage = usage ?? _legacyUsage();

  int statsStatus;
  int usageStatus = 200;
  Map<String, dynamic>? statsBody;
  Map<String, dynamic> usage;
  int statsCalls = 0;
  int usageCalls = 0;
  Completer<void>? statsGate;
  final List<Completer<void>> statsGates = [];
  final List<Map<String, dynamic>> statsResponses = [];

  late final Api api =
      Api(
          client: MockClient((request) async {
            final path = request.url.path;
            if (path == '/m/api/history') {
              return _json({
                'ok': true,
                'events': _history(),
                'hasMore': false,
              });
            }
            if (path == '/m/api/usage') {
              usageCalls++;
              if (usageStatus != 200) {
                return _json({'error': 'usage-boom'}, usageStatus);
              }
              return _json(usage);
            }
            if (path == '/m/api/context-stats') {
              final index = statsCalls++;
              final gate = statsGate;
              if (gate != null) await gate.future;
              if (index < statsGates.length) {
                await statsGates[index].future;
              }
              if (statsStatus != 200) {
                return _json({'error': 'boom'}, statsStatus);
              }
              final body = index < statsResponses.length
                  ? statsResponses[index]
                  : (statsBody ?? _fullStats());
              return _json(body);
            }
            if (path == '/m/api/event-detail') {
              return _json({'ok': true, 'event': null});
            }
            return _json({'ok': true, 'subagents': <Object>[]});
          }),
        )
        ..baseUrl = 'http://issue158.test'
        ..path = '/m'
        ..token = ''
        ..timelineCapabilities = const TimelineCapabilities(
          version: 1,
          live: true,
          history: true,
          detail: true,
          unknownEvents: true,
          callCorrelation: true,
        );
}

Future<AppStore> _pumpChat(
  WidgetTester tester,
  _Backend backend, {
  Size size = const Size(390, 844),
  TextScaler textScaler = TextScaler.noScaling,
  ThemeData? theme,
  String tag = '',
}) async {
  final store = AppStore()
    ..sessionId = _session
    ..sessions = [Session(id: _session, title: 'S', cwd: null, createdAt: 1)]
    ..stepDisplayMode = WorkStepDisplayMode.expanded;
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  addTearDown(() async {
    await tester.pump(const Duration(seconds: 1));
  });
  await tester.pumpWidget(
    MaterialApp(
      theme: theme ?? DshTheme.light(),
      home: Builder(
        builder: (context) => MediaQuery(
          data: MediaQueryData(size: size, textScaler: textScaler),
          child: ChatScreen(
            key: ValueKey<String>('issue158-$tag'),
            store: store,
            apiClient: backend.api,
            onTitleChanged: () {},
          ),
        ),
      ),
    ),
  );
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pumpAndSettle();
  return store;
}

Future<void> _openSheet(WidgetTester tester) async {
  expect(
    find.byKey(const ValueKey<String>('context-stats-trigger')),
    findsOneWidget,
  );
  await tester.tap(find.byKey(const ValueKey<String>('context-stats-trigger')));
  await tester.pumpAndSettle();
}

Future<AppStore> _pumpSheet(
  WidgetTester tester,
  _Backend backend, {
  Map<String, dynamic> fallbackUsage = const <String, dynamic>{},
  DateTime? fallbackCapturedAt,
  ValueChanged<ContextStatsSnapshot>? onSnapshot,
}) async {
  final store = AppStore()
    ..sessionId = _session
    ..sessions = [Session(id: _session, title: 'S', cwd: null, createdAt: 1)];
  await tester.binding.setSurfaceSize(const Size(390, 844));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  addTearDown(() async {
    await tester.pump(const Duration(seconds: 1));
  });
  await tester.pumpWidget(
    MaterialApp(
      theme: DshTheme.light(),
      home: Scaffold(
        body: ContextStatsSheet(
          api: backend.api,
          store: store,
          sessionId: _session,
          model: 'M',
          fallbackUsage: fallbackUsage,
          fallbackCapturedAt: fallbackCapturedAt,
          onSnapshot: onSnapshot,
        ),
      ),
    ),
  );
  await tester.pump();
  return store;
}

void main() {
  setUp(() => L10n.lang = 'zh');
  tearDown(() => L10n.lang = 'zh');

  testWidgets('入口 44dp + 三 Tab 完整数据：构成/Token/会话统计', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, backend);
    final trigger = find.byKey(const ValueKey<String>('context-stats-trigger'));
    expect(trigger, findsOneWidget);
    expect(tester.getSize(trigger), const Size(44, 44));
    expect(tester.getSemantics(trigger).label, contains('点按查看明细'));

    await _openSheet(tester);
    final percent = tester.widget<Text>(
      find.byKey(const ValueKey<String>('context-stats-percent')),
    );
    expect(percent.data, '30%');
    expect(find.text('~2.4k / 8.0k'), findsOneWidget);
    expect(find.text('系统提示'), findsOneWidget);
    expect(find.text('工具定义'), findsOneWidget);
    expect(find.text('会话消息'), findsOneWidget);
    expect(find.textContaining('不保证相加'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
    );
    await tester.pumpAndSettle();
    expect(find.text('未缓存输入'), findsOneWidget);
    expect(find.text('缓存命中率'), findsOneWidget);
    expect(find.text('60%'), findsOneWidget);
    expect(find.text('本会话累计用量（不是当前上下文占用）'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-stats')),
    );
    await tester.pumpAndSettle();
    expect(find.text('轮次'), findsOneWidget);
    expect(find.text('步数'), findsOneWidget);
    expect(find.text('200ms'), findsOneWidget);
    expect(find.text('50.0 tok/s'), findsOneWidget);
    expect(find.textContaining('整份会话累计'), findsOneWidget);

    expect(find.textContaining('不显示对话正文'), findsOneWidget);
    expect(tester.takeException(), isNull);

    await tester.tap(find.byKey(const ValueKey<String>('context-stats-close')));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-percent')),
      findsNothing,
    );
  });

  testWidgets('pressure 缺失：累计量>窗口也不显示 100%，入口仍可点且三 Tab 独立降级', (tester) async {
    final backend = _Backend(
      usage: {
        'ok': true,
        'usage': {
          'inputTokens': 10000,
          'outputTokens': 10,
          'cacheReadTokens': 5000,
          'cacheWriteTokens': 0,
        },
        'contextWindow': 8000,
      },
      statsBody: {
        'ok': true,
        'sessionId': _session,
        'tokenUsage': {
          'uncachedInput': 10000,
          'output': 10,
          'cacheRead': 5000,
          'cacheWrite': 0,
        },
        'timing': {
          'turns': 1,
          'steps': 2,
          'llmMs': 100,
          'toolMs': 20,
          'ttftMs': 30,
          'decodeMs': 40,
          'avgTtftMs': 30,
          'tps': 2.5,
        },
      },
    );
    await _pumpChat(tester, backend);
    final trigger = find.byKey(const ValueKey<String>('context-stats-trigger'));
    expect(trigger, findsOneWidget);
    expect(tester.getSize(trigger), const Size(44, 44));
    expect(
      find.byKey(const ValueKey<String>('context-stats-unknown')),
      findsOneWidget,
    );
    expect(find.textContaining('100%'), findsNothing);

    await _openSheet(tester);
    final percent = tester.widget<Text>(
      find.byKey(const ValueKey<String>('context-stats-percent')),
    );
    expect(percent.data, '--');
    expect(find.text('当前电脑端未提供构成'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
    );
    await tester.pumpAndSettle();
    expect(find.text('未缓存输入'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-stats')),
    );
    await tester.pumpAndSettle();
    expect(find.text('轮次'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('无数据：上下文 -- 仍可点，三 Tab 各自空态', (tester) async {
    final backend = _Backend(
      usage: {'ok': true, 'usage': <String, dynamic>{}},
      statsBody: {'ok': true, 'sessionId': _session},
    );
    await _pumpChat(tester, backend);
    final trigger = find.byKey(const ValueKey<String>('context-stats-trigger'));
    expect(trigger, findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('context-stats-unknown')),
      findsOneWidget,
    );
    await _openSheet(tester);
    expect(find.text('等待首次请求后生成构成估算'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
    );
    await tester.pumpAndSettle();
    expect(find.text('等待首次用量'), findsWidgets);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-stats')),
    );
    await tester.pumpAndSettle();
    expect(find.text('等待首次用量'), findsWidgets);
    expect(tester.takeException(), isNull);
  });

  testWidgets('旧宿主：context-stats 404 → /usage 回退，构成/统计明确降级', (tester) async {
    final backend = _Backend(statsStatus: 404);
    await _pumpChat(tester, backend);
    await _openSheet(tester);

    expect(find.textContaining('旧版 /usage'), findsWidgets);
    expect(find.text('当前电脑端未提供构成'), findsOneWidget);
    expect(find.text('~2.0k / 8.0k'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
    );
    await tester.pumpAndSettle();
    expect(find.text('未缓存输入'), findsOneWidget);
    expect(find.text('60%'), findsOneWidget);
    expect(find.textContaining('旧版 /usage'), findsWidgets);

    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-stats')),
    );
    await tester.pumpAndSettle();
    expect(find.text('当前电脑端未提供会话统计'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('加载中：请求未完成时 sheet 显示 spinner', (tester) async {
    final backend = _Backend()..statsGate = Completer<void>();
    await _pumpChat(tester, backend);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-trigger')),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.byType(CircularProgressIndicator), findsWidgets);
    backend.statsGate!.complete();
    await tester.pumpAndSettle();
    expect(find.text('系统提示'), findsOneWidget);
  });

  testWidgets('失败：错误 + 重试成功后恢复', (tester) async {
    final backend = _Backend(statsStatus: 500);
    await _pumpChat(tester, backend);
    await _openSheet(tester);
    expect(find.text('上下文统计加载失败'), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('context-stats-retry')),
      findsOneWidget,
    );

    backend.statsStatus = 200;
    await tester.tap(find.byKey(const ValueKey<String>('context-stats-retry')));
    await tester.pumpAndSettle();
    expect(find.text('系统提示'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('部分数据：构成/统计各自降级，Token 仍可用', (tester) async {
    final backend = _Backend(
      statsBody: {
        'ok': true,
        'sessionId': _session,
        'pressure': {
          'projectedTokens': 2400,
          'contextWindow': 8000,
          'percent': 30,
        },
        'tokenUsage': {
          'uncachedInput': 100,
          'output': 50,
          'cacheRead': 300,
          'cacheWrite': 100,
          'cacheHitRate': 0.6,
        },
      },
    );
    await _pumpChat(tester, backend);
    await _openSheet(tester);

    expect(find.text('当前电脑端未提供构成'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
    );
    await tester.pumpAndSettle();
    expect(find.text('未缓存输入'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-stats')),
    );
    await tester.pumpAndSettle();
    expect(find.text('当前电脑端未提供会话统计'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('SSE：当前会话 turn/end 刷新 sheet；别的会话事件不刷新', (tester) async {
    final backend = _Backend();
    final store = await _pumpChat(tester, backend);
    await _openSheet(tester);
    final before = backend.statsCalls;

    store.injectFrame({
      'type': 'session/event',
      'sessionId': _session,
      'event': {
        'seq': 5,
        'type': 'turn/end',
        'data': {'turn': 1},
      },
    });
    await tester.pump(const Duration(milliseconds: 800));
    await tester.pumpAndSettle();
    expect(backend.statsCalls, greaterThan(before), reason: '当前会话事件应触发刷新');

    final afterCurrent = backend.statsCalls;
    store.injectFrame({
      'type': 'session/event',
      'sessionId': 'session-other',
      'event': {
        'seq': 6,
        'type': 'turn/end',
        'data': {'turn': 1},
      },
    });
    await tester.pump(const Duration(milliseconds: 800));
    await tester.pumpAndSettle();
    expect(backend.statsCalls, afterCurrent, reason: '别的会话不得刷新/串数据');
    expect(tester.takeException(), isNull);
  });

  testWidgets('刷新失败：保留旧值但显示过期提示 + 重试', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, backend);
    await _openSheet(tester);
    expect(find.text('系统提示'), findsOneWidget);

    backend.statsStatus = 500;
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-refresh')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-stale-notice')),
      findsOneWidget,
    );
    expect(find.textContaining('数据可能已过期'), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('context-stats-stale-retry')),
      findsOneWidget,
    );
    expect(find.text('系统提示'), findsOneWidget, reason: '旧值仍保留');

    backend.statsStatus = 200;
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-stale-retry')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-stale-notice')),
      findsNothing,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('切换会话：打开中的 sheet 自动关闭，不串数据', (tester) async {
    final backend = _Backend();
    final store = await _pumpChat(tester, backend);
    await _openSheet(tester);
    expect(find.text('系统提示'), findsOneWidget);

    store.sessionId = 'session-other';
    (store as dynamic).notifyListeners();
    await tester.pumpAndSettle();
    expect(find.text('系统提示'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('320 / 深色 / 1.5×：抽屉不溢出、三 Tab 可读', (tester) async {
    final backend = _Backend();
    await _pumpChat(
      tester,
      backend,
      size: const Size(320, 640),
      textScaler: const TextScaler.linear(1.5),
      theme: DshTheme.dark(),
      tag: '320-1.5',
    );
    await _openSheet(tester);
    expect(tester.takeException(), isNull);
    expect(
      tester.getSize(
        find.byKey(const ValueKey<String>('context-stats-trigger')),
      ),
      const Size(44, 44),
    );
    expect(find.text('系统提示'), findsOneWidget);
    expect(find.text('上下文构成'), findsOneWidget);
    expect(find.text('Token 用量'), findsOneWidget);
    expect(find.text('会话统计'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('320 / 2.0×：TabBar 可滚动且抽屉不横向溢出', (tester) async {
    final backend = _Backend();
    await _pumpChat(
      tester,
      backend,
      size: const Size(320, 640),
      textScaler: const TextScaler.linear(2),
      theme: DshTheme.dark(),
      tag: '320-2.0',
    );
    await _openSheet(tester);
    expect(tester.takeException(), isNull);
    expect(find.text('上下文构成'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('在途刷新合并：轮末事件扣住 pending，旧响应后补发并展示新快照', (tester) async {
    final firstGate = Completer<void>();
    final secondGate = Completer<void>();
    final backend = _Backend();
    backend.statsGates.addAll([firstGate, secondGate]);
    backend.statsResponses.addAll([
      _statsWithProjected(1600, 4), // 20%
      _statsWithProjected(3200, 9), // 40%
    ]);
    final store = await _pumpSheet(tester, backend);
    expect(backend.statsCalls, 1, reason: '打开即发第一次请求（已挂起）');

    // 在途期间到达轮末事件：debounce 到点不能直接丢弃，只能登记 pending。
    store.injectFrame({
      'type': 'session/event',
      'sessionId': _session,
      'event': {
        'seq': 5,
        'type': 'turn/end',
        'data': {'turn': 1},
      },
    });
    await tester.pump(const Duration(milliseconds: 800));
    expect(backend.statsCalls, 1, reason: '在途时不得并发第二请求');

    firstGate.complete();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(backend.statsCalls, 2, reason: '旧请求完成后必须补发一次 pending 刷新');

    secondGate.complete();
    await tester.pumpAndSettle();
    final percent = tester.widget<Text>(
      find.byKey(const ValueKey<String>('context-stats-percent')),
    );
    expect(percent.data, '40%', reason: '最终展示新快照而不是旧响应');
    expect(tester.takeException(), isNull);
  });

  testWidgets('旧宿主 404→/usage 成功→刷新 /usage 失败：保留旧值+原采集时间+过期提示', (tester) async {
    final fallback = Map<String, dynamic>.from(_legacyUsage()['usage'] as Map)
      ..['contextWindow'] = 8000;
    final capturedAt = DateTime(2026, 11, 22, 10, 0, 0);
    final backend = _Backend(statsStatus: 404);
    await _pumpSheet(
      tester,
      backend,
      fallbackUsage: fallback,
      fallbackCapturedAt: capturedAt,
    );
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey<String>('context-stats-percent')),
          )
          .data,
      '25%',
    );

    backend.usageStatus = 500;
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-refresh')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-stale-notice')),
      findsOneWidget,
    );
    expect(find.textContaining('数据可能已过期'), findsOneWidget);
    final staleTime = tester.widget<Text>(find.textContaining('上次更新'));
    expect(
      staleTime.data,
      isNot(contains('10:00:00')),
      reason: '应保留最近一次成功 /usage 的采样时间，而不是更旧 fallback 时间',
    );
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey<String>('context-stats-percent')),
          )
          .data,
      '25%',
      reason: '保留旧值',
    );

    backend.usageStatus = 200;
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-stale-retry')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-stale-notice')),
      findsNothing,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('legacy 10%→/usage 成功 60%→下次失败：保持 60 与成功采样时间，不回退 10%', (
    tester,
  ) async {
    final fallback = Map<String, dynamic>.from(_legacyUsage()['usage'] as Map)
      ..['pressureTokens'] = 800
      ..['contextWindow'] = 8000;
    final capturedAt = DateTime(2026, 11, 22, 10, 0, 0);
    final backend = _Backend(statsStatus: 404)..usageStatus = 500;
    backend.usage = {
      'ok': true,
      'usage': {
        'inputTokens': 4800,
        'outputTokens': 10,
        'cacheReadTokens': 0,
        'cacheWriteTokens': 0,
        'pressureTokens': 4800,
      },
      'contextWindow': 8000,
    };
    final emitted = <ContextStatsSnapshot>[];
    await _pumpSheet(
      tester,
      backend,
      fallbackUsage: fallback,
      fallbackCapturedAt: capturedAt,
      onSnapshot: emitted.add,
    );
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey<String>('context-stats-percent')),
          )
          .data,
      '10%',
    );

    backend.usageStatus = 200;
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-refresh')),
    );
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey<String>('context-stats-percent')),
          )
          .data,
      '60%',
    );
    final successAt = DateTime.now();
    expect(emitted.last.pressure?.effectivePercent, 60);

    backend.usageStatus = 500;
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-refresh')),
    );
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey<String>('context-stats-percent')),
          )
          .data,
      '60%',
      reason: '失败不得回落到更旧 fallback 的 10%',
    );
    expect(emitted.last.pressure?.effectivePercent, 60);
    final stale = tester.widget<Text>(find.textContaining('上次更新'));
    expect(stale.data, isNot(contains('10:00:00')));
    expect(
      successAt.difference(capturedAt).inHours,
      greaterThan(0),
      reason: '成功采样晚于 fallback 采集时间',
    );
    expect(
      find.byKey(const ValueKey<String>('context-stats-stale-notice')),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('全成功→单 unit 失败：健康块按各自 cut 更新，失败块保留并标记', (tester) async {
    final first = _fullStats();
    final second = {
      'ok': true,
      'sessionId': _session,
      'pressure': {
        'pressureTokens': 1000,
        'projectedTokens': 4000,
        'contextWindow': 8000,
        'percent': 50,
      },
      'tokenUsage': {
        'uncachedInput': 999,
        'output': 1,
        'cacheRead': 0,
        'cacheWrite': 0,
        'cacheHitRate': 0,
      },
      'timing': {
        'turns': 9,
        'steps': 9,
        'llmMs': 90,
        'toolMs': 90,
        'ttftMs': 90,
        'decodeMs': 90,
        'avgTtftMs': 90,
        'tps': 9,
      },
      'asOfSeqByBlock': {'pressure': 9, 'tokenUsage': 9, 'timing': 9},
    };
    final backend = _Backend()..statsResponses.addAll([first, second]);
    await _pumpSheet(tester, backend);
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey<String>('context-stats-percent')),
          )
          .data,
      '30%',
    );

    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-refresh')),
    );
    await tester.pumpAndSettle();

    // 健康块更新（pressure/token/timing），不因缺 breakdown/全局 asOfSeq 拒绝整包。
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey<String>('context-stats-percent')),
          )
          .data,
      '50%',
    );
    expect(
      find.byKey(const ValueKey<String>('context-stats-partial-notice')),
      findsOneWidget,
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
    );
    await tester.pumpAndSettle();
    expect(find.text('999'), findsOneWidget);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-stats')),
    );
    await tester.pumpAndSettle();
    expect(find.text('9'), findsWidgets);
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-composition')),
    );
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-stale-block-breakdown')),
      findsOneWidget,
    );
    expect(find.text('系统提示'), findsOneWidget, reason: '失败块保留上次值');
    expect(tester.takeException(), isNull);
  });

  testWidgets('新宿主缺 tokenUsage：usage 补块，pressure seq10→11 更新圆环与 sheet', (
    tester,
  ) async {
    final backend = _Backend();
    backend.statsResponses.addAll([
      _statsMissingToken(2400, 10), // 30%
      _statsMissingToken(3200, 11), // 40%
      _statsMissingToken(3200, 11),
    ]);
    final store = await _pumpChat(tester, backend);
    final visual = find.byKey(const ValueKey<String>('context-stats-visual'));
    expect(
      find.descendant(of: visual, matching: find.text('30%')),
      findsOneWidget,
    );

    store.injectFrame({
      'type': 'session/event',
      'sessionId': _session,
      'event': {
        'seq': 5,
        'type': 'turn/end',
        'data': {'turn': 1},
      },
    });
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: visual, matching: find.text('40%')),
      findsOneWidget,
      reason: '新宿主 pressure 更新不得被 legacy token 块阻止',
    );

    await _openSheet(tester);
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey<String>('context-stats-percent')),
          )
          .data,
      '40%',
    );
    await tester.tap(
      find.byKey(const ValueKey<String>('context-stats-tab-tokens')),
    );
    await tester.pumpAndSettle();
    expect(find.text('未缓存输入'), findsOneWidget);
    expect(find.textContaining('旧版 /usage'), findsWidgets);
    expect(tester.takeException(), isNull);
  });

  testWidgets('P2：A→B 切会话立即清空旧快照，迟到回应不得写回（世代隔离）', (tester) async {
    final backend = _Backend();
    backend.statsResponses.addAll([
      _statsMissingToken(2400, 10), // A 会话 30%
    ]);
    final store = await _pumpChat(tester, backend);
    final visual = find.byKey(const ValueKey<String>('context-stats-visual'));
    expect(
      find.descendant(of: visual, matching: find.text('30%')),
      findsOneWidget,
      reason: 'A 会话应有可用占用',
    );

    // 切到 B 会话：旧快照必须立刻丢弃（不显示 A 的 30%）。
    backend.statsGate = Completer<void>();
    store.sessionId = 'session-B';
    store.sessions = [
      ...store.sessions,
      Session(id: 'session-B', title: 'B', cwd: null, createdAt: 2),
    ];
    store.notifyListeners();
    await tester.pump();

    expect(
      find.descendant(of: visual, matching: find.text('30%')),
      findsNothing,
      reason: '切换后不得继续显示 A 会话的占用',
    );
    expect(
      find.descendant(of: visual, matching: find.text('上下文 --')),
      findsOneWidget,
      reason: 'B 会话尚未取到数据 → 显示未知（不是 A 的值）',
    );

    // 放行在途请求：即使 B 的响应迟到，也不得把 A 的数据带回来。
    backend.statsGate?.complete();
    backend.statsGate = null;
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: visual, matching: find.text('30%')),
      findsNothing,
      reason: '迟到回应不得写回旧会话占用',
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('P2：pop 动画期间旧 sheet 的迟到回调不得写回（可观察请求已发出）', (tester) async {
    // 首屏 30% 正常；sheet 刷新被 gate 扣住；切会话让 sheet 自身 maybePop()，
    // 在 pop 动画尚未结束时放行旧请求（80% 标记）。守卫必须拦住写回。
    final sheetGate = Completer<void>();
    final backend = _Backend()
      ..statsGates.addAll([Completer<void>()..complete(), sheetGate])
      ..statsResponses.addAll([
        _statsMissingToken(2400, 10),
        _statsMissingToken(6400, 11), // 80% 标记
      ]);
    final store = await _pumpChat(tester, backend);
    final visual = find.byKey(const ValueKey<String>('context-stats-visual'));
    expect(
      find.descendant(of: visual, matching: find.text('30%')),
      findsOneWidget,
    );

    await _openSheet(tester);
    final beforeSwitch = backend.statsCalls;
    expect(beforeSwitch, greaterThanOrEqualTo(2), reason: 'sheet 打开必须真的发出刷新请求');

    // 切到 B：ContextStatsSheet._onStoreChanged 会 maybePop()；只 pump 一帧，
    // 保持 pop 动画进行中（sheet 仍 mounted）。
    store.sessionId = 'session-B';
    store.sessions = [
      ...store.sessions,
      Session(id: 'session-B', title: 'B', cwd: null, createdAt: 2),
    ];
    store.notifyListeners();
    await tester.pump();

    // pop 期间放行旧 sheet 的迟到响应。
    sheetGate.complete();
    await tester.pump(const Duration(milliseconds: 100)); // 动画中，不 pumpAndSettle
    expect(
      find.descendant(of: visual, matching: find.text('80%')),
      findsNothing,
      reason: 'pop 期间旧 sheet 回调不得把标记值写回聊天页',
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('P2：已知 0 占用显示 0%（不是「上下文 --」）', (tester) async {
    final backend = _Backend();
    backend.statsResponses.addAll([
      {
        'ok': true,
        'sessionId': _session,
        'pressure': {
          'pressureTokens': 0,
          'projectedTokens': 0,
          'contextWindow': 128000,
          'percent': 0,
        },
        'asOfSeq': 3,
      },
    ]);
    await _pumpChat(tester, backend);
    final visual = find.byKey(const ValueKey<String>('context-stats-visual'));
    expect(
      find.descendant(of: visual, matching: find.text('0%')),
      findsOneWidget,
      reason: '真实合法的零占用必须显示 0%',
    );
    expect(
      find.descendant(of: visual, matching: find.text('上下文 --')),
      findsNothing,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('P2：A→B→A 后旧 sheet 的迟到回调不得写回（sheet generation）', (tester) async {
    // 聊天页首屏请求（index 0）正常完成显示 30%；sheet 打开时的刷新（index 1）
    // 被 gate 扣住，A→B→A 之后才放行，响应带标记值 80%。
    // 旧回调若只比较 _mySessionId，A→B→A 会重新相等，80% 会被写回聊天页圆环。
    final sheetGate = Completer<void>();
    final backend = _Backend()
      ..statsGates.addAll([Completer<void>()..complete(), sheetGate])
      ..statsResponses.addAll([
        _statsMissingToken(2400, 10), // 聊天页首屏 30%
        _statsMissingToken(6400, 11), // 旧 sheet 迟到响应 80%（标记值）
      ]);
    final store = await _pumpChat(tester, backend);
    final visual = find.byKey(const ValueKey<String>('context-stats-visual'));
    expect(
      find.descendant(of: visual, matching: find.text('30%')),
      findsOneWidget,
      reason: '聊天页首屏应有可用占用',
    );

    // 打开 sheet（捕获 generation N），随后 A→B→A，两次切换都会递增世代。
    await _openSheet(tester);
    store.sessionId = 'session-B';
    store.notifyListeners();
    await tester.pump();
    store.sessionId = _session; // 回到 A（_mySessionId 仍指向 A）
    store.notifyListeners();
    await tester.pump();

    // 放行旧 sheet 的在途刷新：请求时 generation=N，回调时 generation 已变；
    // 三重守卫必须拦住 onSnapshot，标记值 80% 不得出现在聊天页圆环。
    sheetGate.complete();
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: visual, matching: find.text('80%')),
      findsNothing,
      reason: 'A→B→A 后旧 sheet 的迟到回调不得写回标记值',
    );
    expect(
      find.descendant(of: visual, matching: find.text('上下文 --')),
      findsOneWidget,
      reason: '会话切换已清空旧快照；旧回调被拦住，不应恢复 30% 或写入 80%',
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('可观察：迟到 onSnapshot 确实发生且带标记值，但不得写回聊天页', (tester) async {
    // 证明 A→B→A 负例不是被 dispose/timeout 假阴性：用独立 sheet 的 spy
    // 断言请求真的发出、gate 放行后 onSnapshot 确实被调用并收到标记值。
    final gate = Completer<void>();
    final backend = _Backend()
      ..statsGates.addAll([Completer<void>()..complete(), gate])
      ..statsResponses.addAll([
        _statsMissingToken(2400, 10),
        _statsMissingToken(6400, 11), // 80% 标记值
      ]);
    var callbackCount = 0;
    ContextStatsSnapshot? lastSnapshot;
    final store = await _pumpSheet(
      tester,
      backend,
      onSnapshot: (snapshot) {
        callbackCount += 1;
        lastSnapshot = snapshot;
      },
    );
    await tester.pumpAndSettle();
    final before = callbackCount;

    store.injectFrame({
      'type': 'session/event',
      'sessionId': _session,
      'event': {
        'seq': 5,
        'type': 'turn/end',
        'data': {'turn': 1},
      },
    });
    await tester.pump(const Duration(milliseconds: 800));
    expect(backend.statsCalls, greaterThanOrEqualTo(2), reason: '刷新请求必须真的发出');
    expect(callbackCount, before, reason: 'gate 未放行前不得回调');

    gate.complete();
    await tester.pumpAndSettle();
    expect(callbackCount, greaterThan(before), reason: 'onSnapshot 必须真实发生');
    expect(lastSnapshot, isNotNull);
    expect(
      lastSnapshot!.pressure?.percent,
      80,
      reason: 'spy 必须收到标记值，证明迟到请求真的完成',
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('P2：切会话后旧占用不残留（_usage 与 _contextStats 同时清空）', (tester) async {
    final backend = _Backend();
    backend.statsResponses.addAll([_statsMissingToken(2400, 10)]);
    final store = await _pumpChat(tester, backend);
    final visual = find.byKey(const ValueKey<String>('context-stats-visual'));
    expect(
      find.descendant(of: visual, matching: find.text('30%')),
      findsOneWidget,
    );

    // 切到新会话（B 无数据）→ 必须显示未知，而不是 A 的 30%。
    backend.statsGate = Completer<void>();
    store.sessionId = 'session-B';
    store.sessions = [
      ...store.sessions,
      Session(id: 'session-B', title: 'B', cwd: null, createdAt: 2),
    ];
    store.notifyListeners();
    await tester.pump();

    expect(
      find.descendant(of: visual, matching: find.text('30%')),
      findsNothing,
      reason: '旧会话占用必须清空',
    );
    expect(
      find.descendant(of: visual, matching: find.text('上下文 --')),
      findsOneWidget,
    );
    backend.statsGate?.complete();
    backend.statsGate = null;
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  // ── #185 复审：44×44 命中区必须真正可命中 ──
  // Flutter 命中测试不越过父容器边界：命中层不能只挂在 44×32 的壳里靠 top:-6 溢出，
  // 否则矩形是 44×44、实际只有中间 44×32 能点。命中层必须叠在 composer 的
  // Stack(clipBehavior: Clip.none) 上，且与圆环视觉横向对齐。
  testWidgets('命中区 44×44 且横向完整覆盖圆环视觉', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, backend);
    final trigger = find.byKey(const ValueKey<String>('context-stats-trigger'));
    final visual = find.byKey(const ValueKey<String>('context-stats-visual'));
    expect(trigger, findsOneWidget);
    expect(visual, findsOneWidget);
    final triggerRect = tester.getRect(trigger);
    final visualRect = tester.getRect(visual);
    expect(triggerRect.size, const Size(44, 44), reason: '命中区必须是 44×44');
    expect(
      triggerRect.left,
      moreOrLessEquals(visualRect.left, epsilon: 0.01),
      reason: '命中区左缘必须与圆环视觉对齐',
    );
    expect(
      triggerRect.right,
      moreOrLessEquals(visualRect.right, epsilon: 0.01),
      reason: '命中区右缘必须与圆环视觉对齐',
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('命中区上边缘点击能打开抽屉', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, backend);
    final rect = tester.getRect(
      find.byKey(const ValueKey<String>('context-stats-trigger')),
    );
    await tester.tapAt(Offset(rect.center.dx, rect.top + 2));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-percent')),
      findsOneWidget,
      reason: '触发区上边缘（超出 composer 行高的部分）必须可点开抽屉',
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('命中区下边缘点击能打开抽屉', (tester) async {
    final backend = _Backend();
    await _pumpChat(tester, backend);
    final rect = tester.getRect(
      find.byKey(const ValueKey<String>('context-stats-trigger')),
    );
    await tester.tapAt(Offset(rect.center.dx, rect.bottom - 2));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('context-stats-percent')),
      findsOneWidget,
      reason: '触发区下边缘必须可点开抽屉',
    );
    expect(tester.takeException(), isNull);
  });
}
