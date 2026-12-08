// App 消费宿主 `capabilities.hold`（离线不超时 / 在线等待档位）。
//
// 覆盖：
//  - 新宿主（bootstrap 带完整 `hold`）→ 语义化访问器，且不影响其它能力位；
//  - 旧宿主（无 `hold`）→ 访问器 null，保持旧行为；
//  - `offlineNoTimeout: false` → 明确声明否（false，不是 null），可回退旧展示；
//  - SSE hello 与 bootstrap 共用 `applyHoldCapabilities`（同判据），切连接后清空；
//  - 容错：`hold` 非对象 → null；单字段类型错/负数/非有限 → 该字段 null，
//    不污染同项其它字段；`offlineMs: 0` 保留为 0（无上限，不是立即取消）。
//
// 本 issue 不做 UI：现有审批/问询卡片没有「等待时长/倒计时」文案，新增一行说明
// 属于新造 UX（明确不要），故只落地解析 + 访问器 + 测试。

import 'package:dsh_mobile_app/api.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

Api _api() => Api(client: MockClient((_) async => http.Response('{}', 200)))
  ..baseUrl = 'http://issue214.test'
  ..path = '/m'
  ..token = '';

const Map<String, dynamic> _fullHold = <String, dynamic>{
  'version': 1,
  'onlineMs': 3600000,
  'offlineMs': 0,
  'offlineNoTimeout': true,
  'offlineTakeover': true,
};

void main() {
  test('新宿主：bootstrap 的 hold 解析为语义化访问器，其它能力位不受影响', () {
    final api = _api();
    api.absorbBootstrap({
      'ok': true,
      'capabilities': {
        'hold': _fullHold,
        'fileRange': {'supported': true},
        'turnTail': {'version': 1, 'presented': true},
      },
    });

    expect(api.holdCapabilities, isNotNull);
    expect(api.holdCapabilities!.available, isTrue);
    expect(api.holdOnlineMs, 3600000);
    expect(api.holdCapabilities!.offlineMs, 0); // 0 = 无上限，不是取消
    expect(api.holdOfflineNoTimeout, isTrue);
    expect(api.holdOfflineTakeover, isTrue);
    // 同一份 capabilities 里的其它能力位照常解析（hold 解析失败也不得牵连）。
    expect(api.fileRangeSupported, isTrue);
    expect(api.turnTailCapabilities.available, isTrue);
  });

  test('旧宿主：无 hold → 访问器 null，保持旧行为；其它能力位仍可解析', () {
    final api = _api();
    api.absorbBootstrap({
      'capabilities': {
        'fileRange': {'supported': true},
      },
    });

    expect(api.holdCapabilities, isNull);
    expect(api.holdOnlineMs, isNull);
    expect(api.holdOfflineNoTimeout, isNull);
    expect(api.holdOfflineTakeover, isNull);
    expect(api.fileRangeSupported, isTrue);
  });

  test('offlineNoTimeout=false：明确声明否 → false（不是 null），保留 offlineMs', () {
    final api = _api();
    api.applyHoldCapabilities({
      'hold': {
        'version': 1,
        'onlineMs': 3600000,
        'offlineMs': 300000,
        'offlineNoTimeout': false,
        'offlineTakeover': false,
      },
    });

    expect(api.holdOfflineNoTimeout, isFalse);
    expect(api.holdOfflineTakeover, isFalse);
    expect(api.holdCapabilities!.offlineMs, 300000);
    expect(api.holdOnlineMs, 3600000);
    // 与旧宿主可区分：false = 宿主明确声明离线仍会超时。
    expect(api.holdOfflineNoTimeout == null, isFalse);
  });

  test('SSE hello 与 bootstrap 同判据；切换连接（清空）不残留 hold', () {
    final api = _api();
    // hello 帧的 capabilities 载荷与 bootstrap 共用 applyHoldCapabilities。
    api.applyHoldCapabilities({'hold': _fullHold});
    expect(api.holdOfflineNoTimeout, isTrue);
    expect(api.holdOnlineMs, 3600000);

    api.applyHoldCapabilities(null);
    expect(api.holdCapabilities, isNull);
    expect(api.holdOnlineMs, isNull);
    expect(api.holdOfflineNoTimeout, isNull);
    expect(api.holdOfflineTakeover, isNull);
  });

  test('容错：hold 非对象 / null → 整项 null；空对象 → available=false', () {
    final api = _api();
    for (final raw in <Object?>[
      'v1',
      <int>[1, 2],
      null,
      42,
    ]) {
      api.applyHoldCapabilities({'hold': raw});
      expect(api.holdCapabilities, isNull, reason: 'hold=$raw');
      expect(api.holdOnlineMs, isNull);
      expect(api.holdOfflineNoTimeout, isNull);
    }

    api.applyHoldCapabilities({'hold': <String, dynamic>{}});
    expect(api.holdCapabilities, isNotNull);
    expect(api.holdCapabilities!.available, isFalse);
    expect(api.holdOnlineMs, isNull);
    expect(api.holdOfflineNoTimeout, isNull);
  });

  test('容错：单字段类型错/负数/非有限 → 该字段 null，不污染同项其它字段', () {
    final api = _api();
    api.applyHoldCapabilities({
      'hold': {
        'version': 1,
        'onlineMs': -1,
        'offlineMs': double.infinity,
        'offlineNoTimeout': 'true',
        'offlineTakeover': 1,
      },
    });
    expect(api.holdCapabilities!.available, isTrue); // version 合法
    expect(api.holdOnlineMs, isNull);
    expect(api.holdCapabilities!.offlineMs, isNull);
    expect(api.holdOfflineNoTimeout, isNull);
    expect(api.holdOfflineTakeover, isNull);

    // 单个字段坏掉不影响同项其它字段。
    api.applyHoldCapabilities({
      'hold': {
        'version': 1,
        'onlineMs': 60000,
        'offlineNoTimeout': 'bad',
        'offlineTakeover': true,
      },
    });
    expect(api.holdOnlineMs, 60000);
    expect(api.holdOfflineNoTimeout, isNull);
    expect(api.holdOfflineTakeover, isTrue);

    // version 类型错 → available=false，但已声明的语义字段仍可读。
    api.applyHoldCapabilities({
      'hold': {'version': '1', 'onlineMs': 60000},
    });
    expect(api.holdCapabilities!.available, isFalse);
    expect(api.holdOnlineMs, 60000);
  });

  test('hold 解析不影响旧宿主已有能力：capabilities 缺失时全部回退旧行为', () {
    final api = _api()
      ..applyHoldCapabilities({'hold': _fullHold})
      ..applyHoldCapabilities(null);
    expect(api.holdCapabilities, isNull);
    expect(api.holdOfflineNoTimeout, isNull);
  });
}
