// 语音失败诊断与设置前置条件的纯逻辑测试（无 Widget/无真机）。
//
// 覆盖：numeric code 常量名、原生事件新旧 wire 兼容、环境摘要白名单/截断、
// 上报 JSON 白名单、诊断复制文本不含敏感字段、三方式前置条件三态。
import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_native.dart';
import 'package:dsh_mobile_app/voice_settings.dart';
import 'package:dsh_mobile_app/widgets/voice_input.dart' as voice_ui;
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('宿主能力位（旧宿主回退）', () {
    test('voiceDiagnostics 能力位：声明才上报，缺失/异常一律 false', () {
      final api = Api();
      api.applyCapabilities({
        'voiceDiagnostics': {'version': 1, 'supported': true},
      });
      expect(api.voiceDiagnosticsSupported, true);
      api.applyCapabilities({});
      expect(api.voiceDiagnosticsSupported, false);
      api.applyCapabilities({
        'voiceDiagnostics': {'version': 1, 'supported': 'yes'},
      });
      expect(api.voiceDiagnosticsSupported, false);
    });

    test('连接失效/切换宿主清空语音能力位（不残留 true）', () {
      final api = Api();
      api.applyCapabilities({
        'speech': {
          'supported': true,
          'reason': 'ok',
          'maxAudioBytes': 4194304,
          'maxDurationSeconds': 120,
          'providers': [
            {
              'id': 'deepseek-cloud',
              'name': 'DeepSeek ASR (cloud)',
              'location': 'cloud',
              'languages': ['auto'],
              'preparation': 'ready',
              'configured': true,
            },
          ],
        },
        'voiceDiagnostics': {'version': 1, 'supported': true},
      });
      expect(api.voiceCapabilities.supported, true);
      expect(api.voiceDiagnosticsSupported, true);

      api.invalidateConnection();
      expect(api.voiceCapabilities.supported, false);
      expect(api.voiceDiagnosticsSupported, false);

      api.applyCapabilities({
        'speech': {'supported': true, 'providers': []},
        'voiceDiagnostics': {'supported': true},
      });
      expect(api.voiceCapabilities.supported, true);
      api.resetHostProjection();
      expect(api.voiceCapabilities.supported, false);
      expect(api.voiceDiagnosticsSupported, false);
    });
  });

  group('numeric code → Android 常量名', () {
    test('已知码与未知码', () {
      expect(systemErrorConstantName(1), 'ERROR_NETWORK_TIMEOUT');
      expect(systemErrorConstantName(5), 'ERROR_CLIENT');
      expect(systemErrorConstantName(9), 'ERROR_INSUFFICIENT_PERMISSIONS');
      expect(systemErrorConstantName(13), 'ERROR_LANGUAGE_UNAVAILABLE');
      expect(systemErrorConstantName(99), 'ERROR_CODE_99');
      expect(systemErrorConstantName(null), '');
    });
  });

  group('VoiceNativeEvent 新旧 wire 兼容', () {
    test('新原生：reason + numeric code + 环境摘要', () {
      final event = VoiceNativeEvent.fromMap({
        'type': 'error',
        'reason': 'audio',
        'code': 5,
        'sessionId': 'vf1:2',
        'diagnostics': {
          'recognitionAvailable': true,
          'recognizerService': 'com.google.android.googlequicksearchbox',
          'languageTag': 'zh-CN',
          'deviceLocale': 'zh-CN',
          'sdkInt': 34,
        },
      });
      expect(event, isNotNull);
      expect(event!.reason, 'audio');
      expect(event.errorCode, 5);
      expect(event.sessionId, 'vf1:2');
      expect(event.diagnostics?.recognitionAvailable, true);
      expect(event.diagnostics?.recognizerService,
          'com.google.android.googlequicksearchbox');
      expect(event.diagnostics?.languageTag, 'zh-CN');
      expect(event.diagnostics?.deviceLocale, 'zh-CN');
      expect(event.diagnostics?.sdkInt, 34);
    });

    test('旧原生：code 是字符串短码，numeric/诊断缺失', () {
      final event = VoiceNativeEvent.fromMap({
        'type': 'error',
        'code': 'no-match',
      });
      expect(event!.reason, 'no-match');
      expect(event.errorCode, null);
      expect(event.diagnostics, null);
    });

    test('环境摘要只保留白名单字段并截断', () {
      final diagnostics = VoiceRecognitionDiagnostics.fromJson({
        'recognitionAvailable': true,
        'recognizerService': 'a' * 300,
        'languageTag': 'zh CN\ninjected',
        'deviceLocale': 'zh-CN',
        'sdkInt': 34,
        'audioBase64': 'AAAA',
        'text': '不应出现',
        'token': 'secret',
      });
      expect(diagnostics, isNotNull);
      expect(diagnostics!.recognizerService.length, 128);
      expect(diagnostics.languageTag.contains('\n'), false);
      expect(diagnostics.toJson().keys.toSet(), {
        'recognitionAvailable',
        'recognizerService',
        'languageTag',
        'deviceLocale',
        'sdkInt',
      });
    });

    test('非 Map 诊断字段 → null（不猜）', () {
      expect(VoiceRecognitionDiagnostics.fromJson('oops'), isNull);
      expect(VoiceRecognitionDiagnostics.fromJson(null), isNull);
    });
  });

  group('失败快照与上报白名单', () {
    final at = DateTime.utc(2026, 12, 2, 17, 0, 0);
    final details = VoiceFailureDetails(
      method: VoiceMethod.system,
      reasonCode: 'audio',
      errorCode: 5,
      diagnostics: const VoiceRecognitionDiagnostics(
        recognitionAvailable: true,
        recognizerService: 'com.google.android.googlequicksearchbox',
        languageTag: 'zh-CN',
        deviceLocale: 'zh-CN',
        sdkInt: 34,
      ),
      at: at,
    );

    test('上报 JSON 只含白名单键', () {
      final json = details.toReportJson();
      expect(json.keys.toSet(), {
        'schema',
        'method',
        'reason',
        'errorCode',
        'diagnostics',
        'occurredAt',
      });
      expect(json['schema'], 1);
      expect(json['method'], 'system');
      expect(json['reason'], 'audio');
      expect(json['errorCode'], 5);
      expect(json['occurredAt'], '2026-12-02T17:00:00.000Z');
      final diagnostics = json['diagnostics'] as Map<String, dynamic>;
      expect(diagnostics.keys.toSet(), {
        'recognitionAvailable',
        'recognizerService',
        'languageTag',
        'deviceLocale',
        'sdkInt',
      });
    });

    test('诊断复制文本含关键字段且不含敏感字段', () {
      final text = voice_ui.voiceDiagnosticText(details);
      expect(text, contains('method: system'));
      expect(text, contains('reason: audio'));
      expect(text, contains('errorCode: 5 (ERROR_CLIENT)'));
      expect(text, contains('recognitionAvailable: true'));
      expect(text, contains('recognizerService: com.google.android.googlequicksearchbox'));
      expect(text, contains('languageTag: zh-CN'));
      expect(text, contains('deviceLocale: zh-CN'));
      expect(text, contains('sdkInt: 34'));
      for (final forbidden in [
        'token',
        'audioBase64',
        'DEEPSEEK_API_KEY',
        '/home/',
        'username',
        'transcript',
      ]) {
        expect(text, isNot(contains(forbidden)));
      }
    });

    test('错误码标签：numeric 优先，缺失时回退短码', () {
      expect(voice_ui.voiceErrorCodeLabel(details), 'ERROR_CLIENT(5)');
      final noCode = VoiceFailureDetails(
        method: VoiceMethod.system,
        reasonCode: 'no-match',
        at: at,
      );
      expect(voice_ui.voiceErrorCodeLabel(noCode), 'no-match');
      final noNumeric = VoiceFailureDetails(
        method: VoiceMethod.system,
        reasonCode: 'audio',
        at: at,
      );
      expect(voice_ui.voiceErrorCodeLabel(noNumeric), 'audio');
    });

    test('可操作提示按原因区分（无服务/网络/语言包/忙/无匹配）', () {
      expect(
        voice_ui.voiceFailureHint(details),
        contains('麦克风可能被其它应用占用'),
      );
      expect(
        voice_ui.voiceFailureHint(
          VoiceFailureDetails(
            method: VoiceMethod.system,
            reasonCode: 'network',
            errorCode: 2,
            at: at,
          ),
        ),
        contains('网络不可达'),
      );
      expect(
        voice_ui.voiceFailureHint(
          VoiceFailureDetails(
            method: VoiceMethod.system,
            reasonCode: 'system',
            errorCode: 13,
            at: at,
          ),
        ),
        contains('语言包'),
      );
      expect(
        voice_ui.voiceFailureHint(
          VoiceFailureDetails(
            method: VoiceMethod.system,
            reasonCode: 'busy',
            errorCode: 8,
            at: at,
          ),
        ),
        contains('服务忙'),
      );
      expect(
        voice_ui.voiceFailureHint(
          VoiceFailureDetails(
            method: VoiceMethod.system,
            reasonCode: 'no-match',
            errorCode: 7,
            at: at,
          ),
        ),
        contains('没有检测到语音'),
      );
      expect(
        voice_ui.voiceFailureHint(
          VoiceFailureDetails(
            method: VoiceMethod.system,
            reasonCode: 'system',
            at: at,
            diagnostics: const VoiceRecognitionDiagnostics(
              recognitionAvailable: false,
            ),
          ),
        ),
        contains('没有可用的系统语音识别服务'),
      );
    });
  });

  group('设置页前置条件（与能力投影同源）', () {
    const systemOk = VoiceSystemCapability(
      platformAvailable: true,
      microphoneGranted: true,
      recognizerServiceAvailable: true,
      recognizerService: 'com.google.android.googlequicksearchbox',
    );

    test('系统方式：服务/权限满足，语言包与网络无法预验证', () {
      final conditions = voiceConditionsFor(
        VoiceMethod.system,
        capabilities: const VoiceCapabilities(),
        system: systemOk,
      );
      expect(conditions.map((c) => c.id).toList(), [
        'system.service',
        'system.microphone',
        'system.languagePack',
        'system.network',
      ]);
      expect(conditions[0].state, VoiceConditionState.satisfied);
      expect(conditions[0].detail, 'com.google.android.googlequicksearchbox');
      expect(conditions[1].state, VoiceConditionState.satisfied);
      expect(conditions[2].state, VoiceConditionState.unknown);
      expect(conditions[3].state, VoiceConditionState.unknown);
    });

    test('系统方式：无服务/无权限 → unsatisfied（不隐藏）', () {
      final conditions = voiceConditionsFor(
        VoiceMethod.system,
        capabilities: const VoiceCapabilities(),
        system: const VoiceSystemCapability(platformAvailable: true),
      );
      expect(conditions[0].state, VoiceConditionState.unsatisfied);
      expect(conditions[1].state, VoiceConditionState.unsatisfied);
    });

    test('电脑端本地：服务缺失 → 不可用；模型三态', () {
      final missing = voiceConditionsFor(
        VoiceMethod.hostLocal,
        capabilities: const VoiceCapabilities(),
        system: systemOk,
      );
      expect(missing[0].state, VoiceConditionState.unsatisfied);
      // 语音服务未加载时模型状态不可知（不画成「未准备」诱导下载）。
      expect(missing[1].state, VoiceConditionState.unknown);
      expect(missing[1].detail, 'speech-not-loaded');

      VoiceCapabilities caps(String preparation) => VoiceCapabilities.fromJson({
            'supported': true,
            'providers': [
              {
                'id': 'sensevoice-local',
                'name': 'SenseVoice',
                'location': 'host-local',
                'preparation': preparation,
              },
            ],
          });

      expect(
        voiceConditionsFor(VoiceMethod.hostLocal,
                capabilities: caps('ready'), system: systemOk)[1]
            .state,
        VoiceConditionState.satisfied,
      );
      expect(
        voiceConditionsFor(VoiceMethod.hostLocal,
                capabilities: caps('downloading:model'), system: systemOk)[1]
            .state,
        VoiceConditionState.unknown,
      );
      expect(
        voiceConditionsFor(VoiceMethod.hostLocal,
                capabilities: caps('unprepared'), system: systemOk)[1]
            .state,
        VoiceConditionState.unsatisfied,
      );
    });

    test('云端：凭据三态 + 首次告知', () {
      VoiceCapabilities caps(Object? configured) => VoiceCapabilities.fromJson({
            'supported': true,
            'providers': [
              {
                'id': 'deepseek-cloud',
                'name': 'DeepSeek ASR',
                'location': 'cloud',
                'preparation': 'ready',
                'configured': ?configured,
              },
            ],
          });

      final configured = voiceConditionsFor(
        VoiceMethod.deepSeekCloud,
        capabilities: caps(true),
        system: systemOk,
        cloudConsentGiven: true,
      );
      expect(configured[0].state, VoiceConditionState.satisfied);
      expect(configured[1].state, VoiceConditionState.satisfied);

      final missing = voiceConditionsFor(
        VoiceMethod.deepSeekCloud,
        capabilities: caps(false),
        system: systemOk,
      );
      expect(missing[0].state, VoiceConditionState.unsatisfied);
      expect(missing[1].state, VoiceConditionState.unknown);

      final unknown = voiceConditionsFor(
        VoiceMethod.deepSeekCloud,
        capabilities: caps(null),
        system: systemOk,
      );
      expect(unknown[0].state, VoiceConditionState.unknown);
    });
  });
}
