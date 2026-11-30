// issue #96 第 1 条：App 内提醒（横幅）策略。
//
// 设计（docs/11-notification-reliability.md）：
// - 系统通知与 App 内横幅由**同一条**判据 decideAttention 决定，不再有第二条触发路径；
// - 默认 auto = 跟随系统通知：系统通知可用时不弹横幅（这就是"提醒两遍"的来源），
//   系统通知不可用时横幅兜底；
// - on = 用户显式要求两边都弹；off = 连兜底也不要（只剩通知中心记录）。
import 'package:dsh_mobile_app/attention.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

AttentionEvent _event({String sessionId = 's1'}) => AttentionEvent(
  kind: AttentionKind.approval,
  sessionId: sessionId,
  identity: 'a1',
  at: DateTime(2026, 11, 30, 10),
);

AttentionSnapshot _snap({
  AppPhase phase = AppPhase.foreground,
  String? visible,
  bool permission = true,
  bool channel = true,
  InAppAlertsMode mode = InAppAlertsMode.auto,
}) => AttentionSnapshot(
  phase: phase,
  permissionGranted: permission,
  channelEnabled: channel,
  visibleSession: visible,
  inAppAlerts: mode,
);

void main() {
  group('InAppAlertsMode.fromWire', () {
    test('已知值精确解析，未知/空回退 auto', () {
      expect(InAppAlertsMode.fromWire('auto'), InAppAlertsMode.auto);
      expect(InAppAlertsMode.fromWire('on'), InAppAlertsMode.on);
      expect(InAppAlertsMode.fromWire('off'), InAppAlertsMode.off);
      expect(InAppAlertsMode.fromWire(null), InAppAlertsMode.auto);
      expect(InAppAlertsMode.fromWire(''), InAppAlertsMode.auto);
      expect(InAppAlertsMode.fromWire('ON'), InAppAlertsMode.auto);
    });
  });

  group('判据矩阵 × App 内提醒策略', () {
    test('默认 auto：系统通知可用时不再叠横幅（第 1 条的核心）', () {
      final decision = decideAttention(
        _event(),
        _snap(visible: 'other'),
        seenRecently: false,
      );
      expect(decision.system, isTrue);
      expect(decision.banner, isFalse);
    });

    test('auto：系统通知不可用时横幅兜底', () {
      final decision = decideAttention(
        _event(),
        _snap(permission: false),
        seenRecently: false,
      );
      expect(decision.system, isFalse);
      expect(decision.banner, isTrue);
      expect(decision.reason, 'no-permission');
    });

    test('on：两边都弹（用户显式选择重复提醒）', () {
      final decision = decideAttention(
        _event(),
        _snap(visible: 'other', mode: InAppAlertsMode.on),
        seenRecently: false,
      );
      expect(decision.system, isTrue);
      expect(decision.banner, isTrue);
    });

    test('on 在后台仍不弹横幅（横幅看不见，只是浪费）', () {
      final decision = decideAttention(
        _event(),
        _snap(phase: AppPhase.background, mode: InAppAlertsMode.on),
        seenRecently: false,
      );
      expect(decision.system, isTrue);
      expect(decision.banner, isFalse);
    });

    test('off：无权限时连兜底也不要', () {
      final decision = decideAttention(
        _event(),
        _snap(permission: false, mode: InAppAlertsMode.off),
        seenRecently: false,
      );
      expect(decision.any, isFalse);
      expect(decision.reason, 'no-permission-banner-off');
    });

    test('off 不影响系统通知本身', () {
      final decision = decideAttention(
        _event(),
        _snap(visible: 'other', mode: InAppAlertsMode.off),
        seenRecently: false,
      );
      expect(decision.system, isTrue);
      expect(decision.banner, isFalse);
    });

    test('正看着该会话 / 去重优先于策略：任何模式都不弹', () {
      for (final mode in InAppAlertsMode.values) {
        final viewing = decideAttention(
          _event(),
          _snap(visible: 's1', mode: mode),
          seenRecently: false,
        );
        expect(viewing.any, isFalse, reason: '$mode viewing');
        final dedupe = decideAttention(
          _event(),
          _snap(visible: 'other', mode: mode),
          seenRecently: true,
        );
        expect(dedupe.any, isFalse, reason: '$mode dedupe');
      }
    });
  });

  group('持久化', () {
    test('setInAppAlerts 写入 prefs 并通知监听者', () async {
      SharedPreferences.setMockInitialValues({});
      final store = AppStore();
      var notified = 0;
      store.addListener(() => notified++);
      await store.setInAppAlerts(InAppAlertsMode.off);
      expect(store.inAppAlerts, InAppAlertsMode.off);
      expect(notified, 1);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('dsh_mr_in_app_alerts'), 'off');
      // 同值重复设置不重复通知/写盘。
      await store.setInAppAlerts(InAppAlertsMode.off);
      expect(notified, 1);
    });
  });
}
