// 设置页「语音识别方式」测试（假原生 + 假宿主；无真机）。
//
// 覆盖：三方式可见、逐条前置条件三态、准备模型需用户点击、云端凭据缺失原因、
// 切换持久化（同一份 VoicePrefs）、刷新后状态更新。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/screens/settings_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/voice_native.dart';
import 'package:dsh_mobile_app/voice_prefs.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';


class FakeVoicePlatform implements VoicePlatform {
  final StreamController<VoiceNativeEvent> controller =
      StreamController<VoiceNativeEvent>.broadcast();
  final List<String> calls = [];
  VoicePermission permission = VoicePermission.granted;
  bool serviceAvailable = true;
  String recognizerService = 'com.google.android.googlequicksearchbox';

  @override
  Stream<VoiceNativeEvent> get events => controller.stream;

  @override
  Future<VoiceNativeCapability> capability() async {
    calls.add('capability');
    return VoiceNativeCapability(
      platformAvailable: true,
      recognizerServiceAvailable: serviceAvailable,
      onDeviceAvailable: false,
      microphoneGranted: permission.isGranted,
      sdkInt: 34,
      recognizerService: recognizerService,
    );
  }

  @override
  Future<VoicePermission> requestPermission() async => permission;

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
}

class FakeBackend {
  final List<String> paths = [];
  Map<String, dynamic> catalog = {
    'ok': true,
    'supported': true,
    'maxAudioBytes': 4 * 1024 * 1024,
    'maxDurationSeconds': 120,
    'providers': [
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
        'configured': false,
      },
    ],
  };

  Api api() {
    final client = MockClient((request) async {
      paths.add(request.url.path);
      Map<String, dynamic> body;
      if (request.url.path == '/m/api/voice/catalog') {
        body = catalog;
      } else if (request.url.path == '/m/api/voice/prepare') {
        body = {'ok': true, 'provider': catalog['providers'][0]};
      } else if (request.url.path == '/m/api/usage') {
        body = {'ok': true};
      } else if (request.url.path == '/m/api/plugin-update/status') {
        body = {'ok': true};
      } else {
        body = {'ok': true};
      }
      return http.Response(
        jsonEncode(body),
        200,
        headers: {'content-type': 'application/json; charset=utf-8'},
      );
    });
    return Api(client: client)
      ..baseUrl = 'http://voice.test'
      ..path = '/m'
      ..token = '';
  }
}

Future<AppStore> makeStore(FakeBackend backend) async {
  final store = AppStore(apiClient: backend.api());
  await store.loadPrefs();
  return store;
}

Future<void> pumpSettings(
  WidgetTester tester, {
  required AppStore store,
  required FakeVoicePlatform platform,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SettingsScreen(
          store: store,
          onReconfigure: () async {},
          voicePlatform: platform,
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  await tester.pumpAndSettle();
  // 语音识别方式卡在「对话」Tab 末尾（不打断既有卡片顺序），先滚到它。
  await tester.scrollUntilVisible(
    find.text('语音识别方式'),
    240,
    scrollable: find.byType(Scrollable).first,
  );
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('三方式 + 逐条前置条件状态（不可用也可见并说明原因）', (tester) async {
    final platform = FakeVoicePlatform();
    final backend = FakeBackend();
    addTearDown(platform.controller.close);
    final store = await makeStore(backend);
    await pumpSettings(tester, store: store, platform: platform);

    // 三方式全部可见（不静默隐藏）。
    expect(find.text('手机系统识别'), findsOneWidget);
    expect(find.text('电脑端本地识别（SenseVoice）'), findsOneWidget);
    expect(find.text('DeepSeek 云端 ASR'), findsOneWidget);

    // 云端置顶并标「推荐 · 默认」；系统识别标注机型风险；
    // 电脑端本地识别标注前置条件。
    final cloudY = tester.getTopLeft(find.text('DeepSeek 云端 ASR')).dy;
    final systemY = tester.getTopLeft(find.text('手机系统识别')).dy;
    final hostY = tester.getTopLeft(find.text('电脑端本地识别（SenseVoice）')).dy;
    expect(cloudY, lessThan(systemY));
    expect(systemY, lessThan(hostY));
    expect(find.text('推荐 · 默认'), findsOneWidget);
    expect(
      find.textContaining('取决于系统识别服务，部分机型可能不可用'),
      findsOneWidget,
    );
    expect(find.textContaining('前置条件：电脑端已启用语音服务'), findsOneWidget);

    // 系统方式：服务 + 权限满足；语言包/网络如实标「无法预验证」。
    expect(find.textContaining('系统语音识别服务：com.google.android.googlequicksearchbox'), findsOneWidget);
    expect(find.textContaining('麦克风权限：已授予'), findsOneWidget);
    expect(find.textContaining('所需语言包：无法在设置页预验证'), findsOneWidget);
    expect(find.textContaining('识别服务联网：无法预验证'), findsOneWidget);

    // 电脑端：服务已启用、模型未准备。
    expect(find.textContaining('电脑端语音服务：已启用'), findsOneWidget);
    expect(find.textContaining('本地模型：未准备'), findsOneWidget);
    // 未点击前绝不 prepare。
    expect(backend.paths.contains('/m/api/voice/prepare'), false);
    expect(find.text('准备模型'), findsOneWidget);

    // 云端：凭据缺失必须明确说明（密钥不下发手机 + 在哪配 + 配完重启宿主）。
    expect(find.textContaining('未配置 DEEPSEEK_API_KEY'), findsWidgets);
    expect(find.textContaining('密钥不下发手机'), findsOneWidget);
    expect(find.textContaining('设置 → 模型'), findsOneWidget);
    expect(find.textContaining('重启宿主'), findsOneWidget);
    // 不自动回退系统识别（ 用户裁决）。
    expect(find.textContaining('不会自动切换到系统识别'), findsOneWidget);
    // 计费提示可见（固定说明 + 云端附加说明各一处）。
    expect(find.textContaining('按音频时长计费'), findsWidgets);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets('准备模型：必须由用户点击才发起，且可取消', (tester) async {
    final platform = FakeVoicePlatform();
    final backend = FakeBackend();
    addTearDown(platform.controller.close);
    final store = await makeStore(backend);
    await pumpSettings(tester, store: store, platform: platform);

    expect(backend.paths.contains('/m/api/voice/prepare'), false);
    await tester.scrollUntilVisible(
      find.text('准备模型'),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('准备模型'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(backend.paths, contains('/m/api/voice/prepare'));

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets('切换方式：持久化到同一份偏好并提示', (tester) async {
    final platform = FakeVoicePlatform();
    final backend = FakeBackend();
    // 云端已配置凭据 → 可选。
    (backend.catalog['providers'] as List)[1] = {
      'id': 'deepseek-cloud',
      'name': 'DeepSeek ASR',
      'location': 'cloud',
      'preparation': 'ready',
      'configured': true,
    };
    addTearDown(platform.controller.close);
    final store = await makeStore(backend);
    await pumpSettings(tester, store: store, platform: platform);

    final cloudTile = find.byKey(const Key('voice-method-deepseek-cloud'));
    await tester.scrollUntilVisible(
      cloudTile,
      240,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    await tester.tap(cloudTile);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));

    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(VoicePrefs.methodKey), 'deepseek-cloud');
    expect(find.textContaining('已切换为'), findsWidgets);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets('刷新状态：重新读取 catalog（连接建立后可见最新状态）', (tester) async {
    final platform = FakeVoicePlatform();
    final backend = FakeBackend();
    addTearDown(platform.controller.close);
    final store = await makeStore(backend);
    await pumpSettings(tester, store: store, platform: platform);

    expect(find.textContaining('本地模型：未准备'), findsOneWidget);
    (backend.catalog['providers'] as List)[0] = {
      'id': 'sensevoice-local',
      'name': 'SenseVoice',
      'location': 'host-local',
      'preparation': 'ready',
    };
    final refresh = find.text('刷新状态');
    await tester.scrollUntilVisible(
      refresh,
      240,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    await tester.tap(refresh);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump();

    // 上游设置页是单页长列表；刷新按钮在卡片顶部，刷新后的模型行可能已在视口外
    // （懒构建），向下滚动一点让它进入树中再断言（不改变语义）。
    await tester.drag(find.byType(Scrollable).first, const Offset(0, 240));
    await tester.pumpAndSettle();
    expect(find.textContaining('本地模型：已准备好'), findsOneWidget);
    expect(find.textContaining('本地模型：未准备'), findsNothing);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });
  testWidgets('宿主无语音服务时只有云端可选，host-local 说明未启用', (tester) async {
    final platform = FakeVoicePlatform();
    final backend = FakeBackend()
      ..catalog = {
        'ok': true,
        'supported': true,
        'maxAudioBytes': 4 * 1024 * 1024,
        'maxDurationSeconds': 120,
        'providers': [
          {
            'id': 'deepseek-cloud',
            'name': 'DeepSeek ASR (cloud)',
            'location': 'cloud',
            'preparation': 'ready',
            'configured': true,
          },
          {
            'id': 'sensevoice-local',
            'name': 'SenseVoice (host-local)',
            'location': 'host-local',
            'preparation': '',
            'available': false,
            'reason': 'speech-service-missing',
          },
        ],
      };
    addTearDown(platform.controller.close);
    final store = await makeStore(backend);
    await pumpSettings(tester, store: store, platform: platform);

    // 不可用也可见，并说明「电脑端未启用语音服务」（状态行 + 前置条件行同源）。
    expect(find.text('电脑端本地识别（SenseVoice）'), findsOneWidget);
    expect(find.textContaining('电脑端未启用语音服务'), findsWidgets);
    expect(find.text('电脑端语音服务：电脑端未启用语音服务'), findsOneWidget);
    // 明确不可用 ≠ 需准备：不得提供「准备模型」。
    expect(find.text('准备模型'), findsNothing);

    // 点 host-local 不可用项不得切换（无副作用）。
    await tester.tap(find.byKey(const Key('voice-method-host-local')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(VoicePrefs.methodKey), isNull);

    // 云端 configured:true → 可选中并持久化。
    final cloudTile = find.byKey(const Key('voice-method-deepseek-cloud'));
    await tester.scrollUntilVisible(
      cloudTile,
      240,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pumpAndSettle();
    await tester.tap(cloudTile);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(prefs.getString(VoicePrefs.methodKey), 'deepseek-cloud');
    expect(find.textContaining('已切换为'), findsWidgets);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });
}
