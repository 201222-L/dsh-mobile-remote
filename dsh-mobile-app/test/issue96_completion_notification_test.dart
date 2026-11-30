// issue #96 第 3 条：任务完成/失败系统通知。
//
// 边界（与 docs/03-api.md §6.6、docs/11-notification-reliability.md 对齐）：
// - 只认插件 `mobile/notify` 里 `completed` / `failed`（「真结束」判定产物），
//   不在 App 侧按 `turn/end` 直接弹；
// - 判据复用 `decideAttention`（正看该会话不弹、后台只系统通知、无权限回退横幅）；
// - 按会话合并：同一会话同类结果共用 key 与通知 id，后一条原地替换；
// - 终态通知不参与 pending 快照对账，进入会话时一次性撤销。
import 'package:dsh_mobile_app/attention.dart';
import 'package:dsh_mobile_app/local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';

AttentionSnapshot _snap({
  AppPhase phase = AppPhase.foreground,
  String? visible,
  bool permission = true,
  bool channel = true,
}) => AttentionSnapshot(
  phase: phase,
  permissionGranted: permission,
  channelEnabled: channel,
  visibleSession: visible,
);

AttentionEvent _done(
  AttentionKind kind, {
  String sessionId = 's1',
  DateTime? at,
  String? summary = '任务完成（轮次 3）',
  String source = 'host',
}) => AttentionEvent(
  kind: kind,
  sessionId: sessionId,
  identity: terminalAttentionIdentity,
  at: at ?? DateTime(2026, 11, 30, 10),
  summary: summary,
  source: source,
);

void main() {
  group('completionAttentionFromNotify', () {
    test('completed / failed 都构造终态事件，带上插件给的时间与 detail', () {
      final at = DateTime.fromMillisecondsSinceEpoch(1764500000000);
      final completed = completionAttentionFromNotify({
        'kind': 'completed',
        'sessionId': 'session-a',
        'time': 1764500000000,
        'detail': '任务完成（轮次 4）',
      }, source: 'host');
      expect(completed, isNotNull);
      expect(completed!.kind, AttentionKind.completed);
      expect(completed.sessionId, 'session-a');
      expect(completed.at, at);
      expect(completed.summary, '任务完成（轮次 4）');
      expect(completed.identity, terminalAttentionIdentity);
      expect(completed.source, 'host');

      final failed = completionAttentionFromNotify({
        'kind': 'failed',
        'sessionId': 'session-a',
        'time': 1764500000000,
        'detail': '任务失败：模型返回 500',
      }, source: 'host');
      expect(failed!.kind, AttentionKind.failed);
      expect(failed.summary, '任务失败：模型返回 500');
    });

    test('待办类与未知 kind 不走这条链路', () {
      for (final kind in ['approval', 'question', 'needs-answer', 'summary', '']) {
        expect(
          completionAttentionFromNotify({
            'kind': kind,
            'sessionId': 'session-a',
          }, source: 'host'),
          isNull,
          reason: kind,
        );
      }
    });

    test('缺 sessionId / 非 Map 字段时放弃，不猜会话', () {
      expect(
        completionAttentionFromNotify({'kind': 'completed'}, source: 'host'),
        isNull,
      );
      expect(
        completionAttentionFromNotify({
          'kind': 'completed',
          'sessionId': '',
        }, source: 'host'),
        isNull,
      );
      expect(
        completionAttentionFromNotify({'kind': 1, 'sessionId': 'x'}, source: 'host'),
        isNull,
      );
    });

    test('没有 time 时用当前时间兜底，detail 空白不带 summary', () {
      final now = DateTime(2026, 11, 30, 12);
      final event = completionAttentionFromNotify({
        'kind': 'completed',
        'sessionId': 'session-b',
        'detail': '   ',
      }, source: 'host', now: now);
      expect(event!.at, now);
      expect(event.summary, isNull);
    });
  });

  group('判据（与审批同一条 decideAttention）', () {
    test('正看着该会话 → 两通道都不弹', () {
      final decision = decideAttention(
        _done(AttentionKind.completed),
        _snap(visible: 's1'),
        seenRecently: false,
      );
      expect(decision.system, isFalse);
      expect(decision.banner, isFalse);
      expect(decision.reason, 'viewing-session');
    });

    test('前台其它页面 → 只系统通知', () {
      final decision = decideAttention(
        _done(AttentionKind.failed),
        _snap(visible: 'other'),
        seenRecently: false,
      );
      expect(decision.system, isTrue);
      expect(decision.banner, isFalse);
    });

    test('后台 → 只系统通知；无权限 → 前台横幅兜底', () {
      final background = decideAttention(
        _done(AttentionKind.completed),
        _snap(phase: AppPhase.background),
        seenRecently: false,
      );
      expect(background.system, isTrue);
      expect(background.banner, isFalse);

      final noPermission = decideAttention(
        _done(AttentionKind.completed),
        _snap(permission: false),
        seenRecently: false,
      );
      expect(noPermission.system, isFalse);
      expect(noPermission.banner, isTrue);
      expect(noPermission.reason, 'no-permission');

      final backgroundNoPermission = decideAttention(
        _done(AttentionKind.completed),
        _snap(phase: AppPhase.background, permission: false),
        seenRecently: false,
      );
      expect(backgroundNoPermission.any, isFalse);
    });
  });

  group('按会话合并', () {
    test('窗口内重复完成只提醒一次，窗口外复用同一个 key 与 id', () {
      final ledger = AttentionLedger();
      final base = DateTime(2026, 11, 30, 10);
      final first = _done(AttentionKind.completed, at: base);
      expect(ledger.reserve(first), isTrue);
      final id = first.notificationId;

      final repeated = _done(
        AttentionKind.completed,
        at: base.add(const Duration(minutes: 1)),
      );
      expect(repeated.key, first.key);
      expect(repeated.notificationId, id);
      expect(ledger.reserve(repeated), isFalse, reason: '5 分钟窗口内去重');
      expect(ledger.entries.length, 1);

      final later = _done(
        AttentionKind.completed,
        at: base.add(const Duration(minutes: 6)),
      );
      expect(ledger.reserve(later), isTrue);
      // 同一个 id 原地替换：通知栏里始终只有一条，不在多轮任务后堆一列。
      expect(later.notificationId, id);
      expect(ledger.entries.length, 1);
    });

    test('完成与失败是两个 kind，互不覆盖', () {
      final base = DateTime(2026, 11, 30, 10);
      final completed = _done(AttentionKind.completed, at: base);
      final failed = _done(AttentionKind.failed, at: base);
      expect(completed.key, isNot(failed.key));
      expect(completed.notificationId, isNot(failed.notificationId));
      expect(completed.notificationId, isNot(stableNotificationId('approval|s1|x')));
    });

    test('不同会话互不影响', () {
      final base = DateTime(2026, 11, 30, 10);
      final a = _done(AttentionKind.completed, sessionId: 'a', at: base);
      final b = _done(AttentionKind.completed, sessionId: 'b', at: base);
      expect(a.key, isNot(b.key));
    });
  });

  group('对账与撤销', () {
    test('pending 快照对账不会撤销终态通知', () {
      final ledger = AttentionLedger();
      final done = _done(AttentionKind.completed);
      ledger.reserve(done);
      // attention/snapshot 只列待办帧：完成通知不在其中，但也不该被当成"已结算"。
      expect(ledger.reconcile('host', <String>{}), isEmpty);
      expect(ledger.byKey(done.key)!.status, AttentionStatus.active);
    });

    test('审批仍按原语义参与对账', () {
      final ledger = AttentionLedger();
      final approval = AttentionEvent(
        kind: AttentionKind.approval,
        sessionId: 's1',
        identity: 'approval-1',
        at: DateTime(2026, 11, 30, 10),
        source: 'host',
      );
      ledger.reserve(approval);
      expect(ledger.reconcile('host', <String>{}), [approval.notificationId]);
    });

    test('进入会话撤销该会话终态通知，不动审批与其它会话', () {
      final ledger = AttentionLedger();
      final base = DateTime(2026, 11, 30, 10);
      final done = _done(AttentionKind.completed, sessionId: 's1', at: base);
      final failed = _done(AttentionKind.failed, sessionId: 's1', at: base);
      final other = _done(AttentionKind.completed, sessionId: 's2', at: base);
      final approval = AttentionEvent(
        kind: AttentionKind.approval,
        sessionId: 's1',
        identity: 'approval-1',
        at: base,
        source: 'host',
      );
      for (final e in [done, failed, other, approval]) {
        ledger.reserve(e);
      }
      final cancelled = ledger.resolveTerminalForSession('s1');
      expect(cancelled.toSet(), {
        done.notificationId,
        failed.notificationId,
      });
      expect(ledger.byKey(done.key)!.status, AttentionStatus.resolved);
      expect(ledger.byKey(other.key)!.status, AttentionStatus.active);
      expect(ledger.byKey(approval.key)!.status, AttentionStatus.active);
      // 重复进入会话不再重复撤销。
      expect(ledger.resolveTerminalForSession('s1'), isEmpty);
    });
  });

  group('文案', () {
    test('完成/失败标题固定，正文取 detail 与会话标题', () {
      final completed = attentionCopy(
        kind: 'completed',
        sessionId: 'session-1',
        prompt: '任务完成（轮次 3）',
        sessionTitle: '重构通知链路',
      );
      expect(completed.title, '任务完成');
      expect(completed.body, '任务完成（轮次 3）\n重构通知链路');

      final failed = attentionCopy(
        kind: 'failed',
        sessionId: 'session-1',
        sessionTitle: '重构通知链路',
      );
      expect(failed.title, '任务失败');
      expect(failed.body, '任务未能完成\n重构通知链路');
    });
  });
}
