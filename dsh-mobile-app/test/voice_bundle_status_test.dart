// 电脑端本地识别状态细分（voice-input-bundle）的 App 侧契约测试。
//
// 覆盖：
// - 宿主稳定 reason 码 → 四态（未启用 / 已启用待重启 / 模型未准备 / 就绪）；
// - 设置页状态行与前置条件行给可操作文案（含包名、重启提示；不自动切换方式）；
// - 语音面板/点击提示与设置页同源（voiceHostLocalStateText）；
// - 旧宿主/未知原因仍回退  的笼统提示，不误报「未启用」；
// - 服务已就绪但模型未准备时复用既有 prepare 引导（不新增流程）。
//
// 全部用假宿主 catalog + 假原生平台；不访问真实宿主、不录音、不上传。

import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/voice_flow.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_native.dart';
import 'package:dsh_mobile_app/voice_settings.dart';
import 'package:dsh_mobile_app/widgets/voice_input.dart' as voice_widgets;
import 'package:dsh_mobile_app/widgets/voice_settings_card.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const String bundle = '@deepseek-ai/dsh-experimental-voice-input-bundle';

/// 宿主 catalog：host-local 按给定状态投影（/ 形状）。
Map<String, dynamic> catalogWithHostLocal({
  Map<String, dynamic>? hostLocal,
  bool configured = false,
}) =>
    {
      'ok': true,
      'supported': true,
      'maxAudioBytes': 4 * 1024 * 1024,
      'maxDurationSeconds': 120,
      'providers': [
        hostLocal ??
            {
              'id': 'sensevoice-local',
              'name': 'SenseVoice',
              'location': 'host-local',
              'preparation': 'unprepared',
            },
        {
          'id': 'deepseek-cloud',
          'name': 'DeepSeek ASR',
          'location': 'cloud',
          'preparation': 'ready',
          'configured': configured,
        },
      ],
    };

Map<String, dynamic> unavailableHostLocal(String reason) => {
      'id': 'sensevoice-local',
      'name': 'SenseVoice (host-local)',
      'location': 'host-local',
      'languages': <String>[],
      'preparation': '',
      'available': false,
      'reason': reason,
    };

Api apiWith(Map<String, dynamic> catalog) {
  final client = MockClient((request) async {
    final body = request.url.path == '/m/api/voice/catalog'
        ? catalog
        : <String, dynamic>{'ok': true};
    return http.Response(
      jsonEncode(body),
      200,
      headers: {'content-type': 'application/json; charset=utf-8'},
    );
  });
  return Api(client: client)
    ..baseUrl = 'http://voice.test'
    ..path = '/m'
    ..token = 't';
}

class FakeVoicePlatform implements VoicePlatform {
  final StreamController<VoiceNativeEvent> controller =
      StreamController<VoiceNativeEvent>.broadcast();

  @override
  Stream<VoiceNativeEvent> get events => controller.stream;

  @override
  Future<VoiceNativeCapability> capability() async =>
      const VoiceNativeCapability(platformAvailable: true, sdkInt: 34);

  @override
  Future<VoicePermission> requestPermission() async =>
      VoicePermission.granted;

  @override
  Future<bool> openAppSettings() async => true;

  @override
  Future<void> startRecording({int maxSeconds = 120, String? sessionId}) async {}

  @override
  Future<VoicePcmClip> stopRecording({String? sessionId}) async =>
      VoicePcmClip(pcm16le: const [], sessionId: sessionId);

  @override
  Future<void> abortRecording({String? sessionId}) async {}

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  }) async {}

  @override
  Future<void> stopSystemRecognition({String? sessionId}) async {}

  @override
  Future<void> cancelSystemRecognition({String? sessionId}) async {}

  Future<void> close() => controller.close();
}

Future<VoiceFlow> flowWith(
  Map<String, dynamic> catalog,
  FakeVoicePlatform platform,
) async {
  final flow = VoiceFlow(api: apiWith(catalog), platform: platform);
  await flow.refreshCatalog(force: true);
  return flow;
}

Future<void> pumpSettingsSection(
  WidgetTester tester,
  VoiceFlow flow, {
  Future<void> Function(VoiceMethod method)? onSelect,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          child: VoiceMethodSettingsSection(
            flow: flow,
            onRefresh: () async {},
            onSelect: onSelect ?? (_) async {},
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('状态映射', () {
    test('reason 码 → 四态（未知码不猜，回退不可用/缺失）', () {
      expect(
        voiceHostLocalStateForReason('voice-input-bundle-disabled'),
        VoiceHostLocalState.bundleDisabled,
      );
      expect(
        voiceHostLocalStateForReason('voice-input-bundle-pending-restart'),
        VoiceHostLocalState.bundlePendingRestart,
      );
      expect(
        voiceHostLocalStateForReason('speech-service-missing'),
        VoiceHostLocalState.serviceMissing,
      );
      expect(
        voiceHostLocalStateForReason('some-new-reason'),
        VoiceHostLocalState.unavailable,
      );
      expect(voiceHostLocalStateForReason(''), VoiceHostLocalState.unavailable);
    });

    test('catalog 投影 → 四态（就绪 / 未准备 / 未启用 / 待重启）', () {
      final ready = VoiceCapabilities.fromJson(catalogWithHostLocal(hostLocal: {
        'id': 'sensevoice-local',
        'name': 'SenseVoice',
        'location': 'host-local',
        'preparation': 'ready',
      }));
      expect(voiceHostLocalStateOf(ready), VoiceHostLocalState.ready);

      final unprepared = VoiceCapabilities.fromJson(catalogWithHostLocal());
      expect(
        voiceHostLocalStateOf(unprepared),
        VoiceHostLocalState.needsPreparation,
      );

      final disabled = VoiceCapabilities.fromJson(catalogWithHostLocal(
        hostLocal: unavailableHostLocal('voice-input-bundle-disabled'),
      ));
      expect(voiceHostLocalStateOf(disabled), VoiceHostLocalState.bundleDisabled);
      // 明确不可用 ≠ 需准备：不得给「准备模型」留幻想。
      expect(
        disabled.availabilityFor(VoiceMethod.hostLocal),
        VoiceAvailability.unavailable,
      );

      final pending = VoiceCapabilities.fromJson(catalogWithHostLocal(
        hostLocal: unavailableHostLocal('voice-input-bundle-pending-restart'),
      ));
      expect(
        voiceHostLocalStateOf(pending),
        VoiceHostLocalState.bundlePendingRestart,
      );
      expect(
        pending.availabilityFor(VoiceMethod.hostLocal),
        VoiceAvailability.unavailable,
      );

      // 旧宿主/投影失败：不是「未启用」，保持笼统不可用。
      final unsupported = VoiceCapabilities.fromJson(null);
      expect(
        voiceHostLocalStateOf(unsupported),
        VoiceHostLocalState.unavailable,
      );
    });

    test('可操作文案：包名/重启/准备/就绪各就各位（不自动切换方式）', () {
      expect(
        voiceHostLocalStateText(VoiceHostLocalState.bundleDisabled),
        '未启用：请在电脑端插件管理启用 $bundle',
      );
      expect(
        voiceHostLocalStateText(VoiceHostLocalState.bundlePendingRestart),
        '已启用但未生效：重启电脑端 DSH 后可用',
      );
      expect(
        voiceHostLocalStateText(VoiceHostLocalState.needsPreparation),
        '需先准备模型',
      );
      expect(voiceHostLocalStateText(VoiceHostLocalState.ready), '可用');
      expect(
        voiceHostLocalStateText(VoiceHostLocalState.serviceMissing),
        '电脑端未启用语音服务',
      );
      expect(
        voiceHostLocalStateText(VoiceHostLocalState.unavailable),
        '不可用',
      );
    });

    test('设置页状态行（voiceAvailabilityLabel）与四态同源', () {
      expect(
        voice_widgets.voiceAvailabilityLabel(
          VoiceMethod.hostLocal,
          VoiceAvailability.unavailable,
          reason: 'voice-input-bundle-pending-restart',
        ),
        '已启用但未生效：重启电脑端 DSH 后可用',
      );
      expect(
        voice_widgets.voiceAvailabilityLabel(
          VoiceMethod.hostLocal,
          VoiceAvailability.unavailable,
          reason: 'voice-input-bundle-disabled',
        ),
        contains(bundle),
      );
      //  既有文案保持（回退路径不回归）。
      expect(
        voice_widgets.voiceAvailabilityLabel(
          VoiceMethod.hostLocal,
          VoiceAvailability.unavailable,
          reason: 'speech-service-missing',
        ),
        '电脑端未启用语音服务',
      );
    });

    test('前置条件同源：host.speech 的 detail 携带宿主稳定原因码', () {
      final caps = VoiceCapabilities.fromJson(catalogWithHostLocal(
        hostLocal: unavailableHostLocal('voice-input-bundle-pending-restart'),
      ));
      final conditions = voiceConditionsFor(
        VoiceMethod.hostLocal,
        capabilities: caps,
        system: const VoiceSystemCapability(),
      );
      final speech = conditions.firstWhere((c) => c.id == 'host.speech');
      expect(speech.state, VoiceConditionState.unsatisfied);
      expect(speech.detail, 'voice-input-bundle-pending-restart');
    });
  });

  group('设置页渲染', () {
    testWidgets('待重启：显示「已启用但未生效：重启电脑端 DSH 后可用」且不可选', (tester) async {
      final platform = FakeVoicePlatform();
      addTearDown(platform.close);
      final flow = await flowWith(
        catalogWithHostLocal(
          hostLocal: unavailableHostLocal('voice-input-bundle-pending-restart'),
        ),
        platform,
      );
      addTearDown(flow.dispose);
      var selected = 0;
      await pumpSettingsSection(tester, flow, onSelect: (_) async {
        selected++;
      });

      expect(find.text('已启用但未生效：重启电脑端 DSH 后可用'), findsOneWidget);
      expect(
        find.text('电脑端语音服务：已启用但未生效（重启电脑端 DSH 后可用）'),
        findsOneWidget,
      );
      // 语音服务未加载时模型状态不可知：不画成「未准备/准备中」。
      expect(
        find.text('本地模型：待电脑端语音服务启用后检查'),
        findsOneWidget,
      );
      expect(find.textContaining('本地模型：未准备'), findsNothing);
      // 不可用 ≠ 需准备：不出现「准备模型」，也不显示包名式「未启用」。
      expect(find.text('准备模型'), findsNothing);
      expect(find.textContaining('未启用：请在电脑端插件管理启用'), findsNothing);

      await tester.tap(find.byKey(const Key('voice-method-host-local')));
      await tester.pump();
      expect(selected, 0, reason: '不可用项不得被选中（不自动切换方式）');

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });

    testWidgets('未启用：提示去电脑端插件管理启用 bundle', (tester) async {
      final platform = FakeVoicePlatform();
      addTearDown(platform.close);
      final flow = await flowWith(
        catalogWithHostLocal(
          hostLocal: unavailableHostLocal('voice-input-bundle-disabled'),
        ),
        platform,
      );
      addTearDown(flow.dispose);
      await pumpSettingsSection(tester, flow);

      expect(
        find.text('未启用：请在电脑端插件管理启用 $bundle'),
        findsOneWidget,
      );
      expect(
        find.text('电脑端语音服务：未启用（请在电脑端插件管理启用 $bundle）'),
        findsOneWidget,
      );
      expect(
        find.text('本地模型：待电脑端语音服务启用后检查'),
        findsOneWidget,
      );
      expect(find.text('准备模型'), findsNothing);

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });

    testWidgets('模型未准备：复用既有 prepare 引导（不新增流程）', (tester) async {
      final platform = FakeVoicePlatform();
      addTearDown(platform.close);
      final flow = await flowWith(catalogWithHostLocal(), platform);
      addTearDown(flow.dispose);
      await pumpSettingsSection(tester, flow);

      expect(find.text('需先准备模型'), findsOneWidget);
      expect(find.textContaining('本地模型：未准备'), findsOneWidget);
      expect(find.text('准备模型'), findsOneWidget, reason: '既有 prepare 按钮保留');

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });

    testWidgets('服务已就绪：host-local 可选，不显示「未启用/待重启」', (tester) async {
      final platform = FakeVoicePlatform();
      addTearDown(platform.close);
      final flow = await flowWith(
        catalogWithHostLocal(hostLocal: {
          'id': 'sensevoice-local',
          'name': 'SenseVoice',
          'location': 'host-local',
          'preparation': 'ready',
        }),
        platform,
      );
      addTearDown(flow.dispose);
      var selected = 0;
      await pumpSettingsSection(tester, flow, onSelect: (_) async {
        selected++;
      });

      expect(find.textContaining('电脑端语音服务：已启用'), findsOneWidget);
      expect(find.textContaining('本地模型：已准备好'), findsOneWidget);
      expect(find.textContaining('未生效'), findsNothing);
      expect(find.textContaining('未启用'), findsNothing);

      await tester.tap(find.byKey(const Key('voice-method-host-local')));
      await tester.pump();
      expect(selected, 1, reason: '就绪状态应可选');

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });
  });
}
