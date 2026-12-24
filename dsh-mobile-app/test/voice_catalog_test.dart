// 云端 ASR 与宿主 speechToText 解耦后的 App 侧契约测试。
//
// 覆盖：
// - 新 catalog 形状（无 speechToText：云端可用 + host-local 显式不可用 + reason）；
// - 旧宿主形状（没有 available/reason）行为不变；
// - `available:false` 不得被降级成「需准备」；
// - `/voice/catalog` 同一失败只记一条 WARN（重复失败降为 debug），恢复后清除。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_settings.dart';
import 'package:dsh_mobile_app/widgets/voice_input.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// 无 speechToText 的宿主：云端由 Key 决定 configured，host-local 显式不可用。
Map<String, dynamic> degradedCatalog({bool configured = true}) => {
  'ok': true,
  'supported': true,
  'maxAudioBytes': 4 * 1024 * 1024,
  'maxDurationSeconds': 120,
  'providers': [
    {
      'id': 'deepseek-cloud',
      'name': 'DeepSeek ASR (cloud)',
      'location': 'cloud',
      'languages': ['auto', 'zh'],
      'preparation': 'ready',
      'configured': configured,
    },
    {
      'id': 'sensevoice-local',
      'name': 'SenseVoice (host-local)',
      'location': 'host-local',
      'languages': <String>[],
      'preparation': '',
      'available': false,
      'reason': 'speech-service-missing',
    },
  ],
};

Api apiWith(Future<http.Response> Function(http.Request) handler) =>
    Api(client: MockClient(handler))
      ..baseUrl = 'http://voice.test'
      ..path = '/m'
      ..token = 't';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('catalog 新形状', () {
    test('云端 configured:true → 可用；host-local 显式不可用并带原因', () {
      final caps = VoiceCapabilities.fromJson(degradedCatalog());
      expect(caps.supported, isTrue);
      expect(
        caps.availabilityFor(VoiceMethod.deepSeekCloud),
        VoiceAvailability.available,
      );
      expect(
        caps.availabilityFor(VoiceMethod.hostLocal),
        VoiceAvailability.unavailable,
      );

      final local = caps.providerOf(VoiceMethod.hostLocal)!;
      expect(local.available, isFalse);
      expect(local.reason, 'speech-service-missing');
      // 不得把「明确不可用」误判成「需准备模型」。
      expect(
        caps.availabilityFor(VoiceMethod.hostLocal),
        isNot(VoiceAvailability.needsPreparation),
      );
    });

    test('云端 configured:false → 不可用（不发起请求）', () {
      final caps = VoiceCapabilities.fromJson(
        degradedCatalog(configured: false),
      );
      expect(
        caps.availabilityFor(VoiceMethod.deepSeekCloud),
        VoiceAvailability.unavailable,
      );
    });

    test('条件清单与可用性同源：host-local 标明未启用、云端凭据已满足', () {
      final caps = VoiceCapabilities.fromJson(degradedCatalog());
      final localConditions = voiceConditionsFor(
        VoiceMethod.hostLocal,
        capabilities: caps,
        system: const VoiceSystemCapability(),
      );
      final speech = localConditions.firstWhere((c) => c.id == 'host.speech');
      expect(speech.state, VoiceConditionState.unsatisfied);
      expect(speech.detail, 'speech-service-missing');

      final cloudConditions = voiceConditionsFor(
        VoiceMethod.deepSeekCloud,
        capabilities: caps,
        system: const VoiceSystemCapability(),
      );
      expect(
        cloudConditions.firstWhere((c) => c.id == 'cloud.credentials').state,
        VoiceConditionState.satisfied,
      );
    });

    test('宿主不可用文案：电脑端未启用语音服务', () {
      expect(
        voiceAvailabilityLabel(
          VoiceMethod.hostLocal,
          VoiceAvailability.unavailable,
          reason: 'speech-service-missing',
        ),
        '电脑端未启用语音服务',
      );
    });

    test('旧宿主形状（无 available/reason）行为不变：provider ready 即可用', () {
      final caps = VoiceCapabilities.fromJson({
        'ok': true,
        'supported': true,
        'maxAudioBytes': 4 * 1024 * 1024,
        'maxDurationSeconds': 120,
        'providers': [
          {
            'id': 'sensevoice-local',
            'name': 'SenseVoice',
            'location': 'host-local',
            'preparation': 'ready',
          },
          {
            'id': 'deepseek-cloud',
            'name': 'DeepSeek ASR',
            'location': 'cloud',
            'preparation': 'ready',
            'configured': true,
          },
        ],
      });
      expect(caps.providerOf(VoiceMethod.hostLocal)!.available, isNull);
      expect(
        caps.availabilityFor(VoiceMethod.hostLocal),
        VoiceAvailability.available,
      );
      expect(
        caps.availabilityFor(VoiceMethod.deepSeekCloud),
        VoiceAvailability.available,
      );
    });

    test('旧宿主无 catalog 端点 → supported:false，照旧 fail-closed', () async {
      final api = apiWith(
        (_) async => http.Response(
          jsonEncode({'error': 'not-found'}),
          404,
          headers: {'content-type': 'application/json'},
        ),
      );
      final caps = await api.voiceCatalog();
      expect(caps.supported, isFalse);
      expect(api.voiceCatalogFailure, 'not-found');
    });
  });

  group('catalog 失败日志去重', () {
    test('同一失败只记一条 WARN；重复失败降 debug；恢复后清除', () async {
      var fail = true;
      var responseCode = 'speech-service-missing';
      final api = apiWith((_) async {
        if (fail) {
          return http.Response(
            jsonEncode({'error': responseCode}),
            503,
            headers: {'content-type': 'application/json'},
          );
        }
        return http.Response(
          jsonEncode(degradedCatalog()),
          200,
          headers: {'content-type': 'application/json'},
        );
      });

      for (var i = 0; i < 3; i++) {
        await api.voiceCatalog();
      }
      expect(api.voiceCatalogWarnCount, 1, reason: '同一失败只 WARN 一次');
      expect(api.voiceCatalogRepeatDebugCount, 2, reason: '重复失败降为 debug');
      expect(api.voiceCatalogFailure, 'speech-service-missing');

      fail = false;
      final caps = await api.voiceCatalog();
      expect(
        caps.availabilityFor(VoiceMethod.deepSeekCloud),
        VoiceAvailability.available,
      );
      expect(api.voiceCatalogFailure, isEmpty);

      // 另一种失败码 → 属于状态变化，重新 WARN 一次。
      fail = true;
      responseCode = 'snapshot-unavailable';
      await api.voiceCatalog();
      expect(api.voiceCatalogWarnCount, 2);
      expect(api.voiceCatalogFailure, 'snapshot-unavailable');
    });
  });
}
