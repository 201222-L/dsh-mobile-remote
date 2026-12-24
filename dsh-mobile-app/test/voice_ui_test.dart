// 语音输入 UI 接线测试（假原生通道 + 假宿主 HTTP；无真机）。
//
// 覆盖：composer 麦克风入口、识别文字插入当前光标且不发送、系统失败「只能重新录音」口径、
// 方式面板诚实状态、云端首次告知必须先同意、后台中断回前台卡片、跨会话守卫。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/chat_screen.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_native.dart';
import 'package:dsh_mobile_app/voice_prefs.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

class FakeVoicePlatform implements VoicePlatform {
  final StreamController<VoiceNativeEvent> controller =
      StreamController<VoiceNativeEvent>.broadcast();
  final List<String> calls = [];
  VoicePermission permission = VoicePermission.granted;
  List<int> pcm = List<int>.filled(3200, 1);

  /// 可控阻塞点（复审 P1：原生启动尚未返回时切后台）。
  Completer<void>? systemStartGate;

  @override
  Stream<VoiceNativeEvent> get events => controller.stream;

  void emit(VoiceNativeEvent event) => controller.add(event);

  @override
  Future<VoiceNativeCapability> capability() async {
    calls.add('capability');
    return const VoiceNativeCapability(
      platformAvailable: true,
      recognizerServiceAvailable: true,
      microphoneGranted: true,
      sdkInt: 34,
    );
  }

  @override
  Future<VoicePermission> requestPermission() async {
    calls.add('requestPermission');
    return permission;
  }

  @override
  Future<bool> openAppSettings() async {
    calls.add('openAppSettings');
    return true;
  }

  @override
  Future<void> startRecording({int maxSeconds = 120, String? sessionId}) async {
    calls.add('startRecording:$maxSeconds');
  }

  @override
  Future<VoicePcmClip> stopRecording({String? sessionId}) async {
    calls.add('stopRecording');
    return VoicePcmClip(pcm16le: pcm, sessionId: sessionId);
  }

  @override
  Future<void> abortRecording({String? sessionId}) async =>
      calls.add('abortRecording');

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  }) async {
    calls.add('startSystemRecognition:$maxSeconds');
    final gate = systemStartGate;
    if (gate != null) await gate.future;
  }

  @override
  Future<void> stopSystemRecognition({String? sessionId}) async =>
      calls.add('stopSystemRecognition');

  @override
  Future<void> cancelSystemRecognition({String? sessionId}) async =>
      calls.add('cancelSystemRecognition');
}

class FakeBackend {
  final List<String> paths = [];
  final List<Map<String, dynamic>> bodies = [];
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
  };

  Api api() {
    final client = MockClient((request) async {
      paths.add(request.url.path);
      if (request.body.isNotEmpty) {
        bodies.add(jsonDecode(request.body) as Map<String, dynamic>);
      }
      Map<String, dynamic> body;
      if (request.url.path == '/m/api/history') {
        body = {'ok': true, 'events': <Object>[], 'hasMore': false};
      } else if (request.url.path == '/m/api/queue') {
        body = {'ok': true, 'rows': <Object>[]};
      } else if (request.url.path == '/m/api/todos') {
        body = {'ok': true, 'todos': <Object>[]};
      } else if (request.url.path == '/m/api/session-config') {
        body = {
          'ok': true,
          'config': <String, dynamic>{},
        };
      } else if (request.url.path == '/m/api/usage') {
        body = {'ok': true};
      } else if (request.url.path == '/m/api/voice/catalog') {
        body = catalog;
      } else if (request.url.path == '/m/api/voice/transcribe') {
        body = {
          'ok': true,
          'text': '宿主识别文字',
          'audioSeconds': 0.2,
          'inferenceSeconds': 0.05,
        };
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

Future<void> pumpChat(
  WidgetTester tester, {
  required AppStore store,
  required FakeBackend backend,
  required FakeVoicePlatform platform,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: ChatScreen(
        key: const ValueKey('voice-chat'),
        store: store,
        apiClient: backend.api(),
        voicePlatform: platform,
        onTitleChanged: () {},
      ),
    ),
  );
  // 语音能力/历史首屏都是异步的。
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pump();
}

Finder micButton() => find.byIcon(Icons.mic_none_rounded).first;

Future<void> tapMic(WidgetTester tester) async {
  await tester.tap(micButton());
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  AppStore storeWithSession() {
    final store = AppStore()
      ..sessionId = 'session-voice'
      ..sessions = [
        Session(id: 'session-voice', title: 'V', cwd: null, createdAt: 1),
      ];
    return store;
  }

  group('默认方式为云端', () {
    testWidgets('无偏好：点麦克风先弹云端告知，未同意不录音/不上传', (tester) async {
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tapMic(tester);
      // 云端告知（发送对象 + 计费）必须先出现；未同意前不启动原生录音。
      expect(find.textContaining('DeepSeek'), findsWidgets);
      expect(find.textContaining('按音频时长计费'), findsWidgets);
      expect(platform.calls.contains('startRecording:120'), false);
      expect(platform.calls.contains('startSystemRecognition:120'), false);
      expect(backend.paths.any((p) => p.contains('/voice/transcribe')), false);

      // 同意后才开始录音，并记住同意（流程与  一致）。
      await tester.tap(find.text('同意并继续'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(platform.calls, contains('startRecording:120'));
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getBool(VoicePrefs.cloudConsentKey), true);
      await tester.tap(find.byIcon(Icons.stop_rounded).first);
      await tester.pump(const Duration(milliseconds: 200));
    });

    testWidgets('Key 未配置：面板常驻给出原因与配置指引，不自动回退系统识别', (tester) async {
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      backend.catalog = {
        ...backend.catalog,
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
            'configured': false,
          },
        ],
      };
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      // 默认云端 + Key 缺失：语音面板直接显示「电脑端未配置 DEEPSEEK_API_KEY」
      // 与在哪配、配完重启宿主的指引（不需要先点麦克风才看到）。
      expect(find.textContaining('电脑端未配置 DEEPSEEK_API_KEY'), findsWidgets);
      expect(find.textContaining('设置 → 模型'), findsWidgets);
      expect(find.textContaining('重启宿主'), findsWidgets);

      await tapMic(tester);
      // 停用并引导：不启动任何原生录音/系统识别，也不上送音频。
      expect(platform.calls.contains('startRecording:120'), false);
      expect(platform.calls.contains('startSystemRecognition:120'), false);
      expect(backend.paths.any((p) => p.contains('/voice/transcribe')), false);
      expect(find.textContaining('电脑端未配置 DEEPSEEK_API_KEY'), findsWidgets);
    });
  });

  group('输入框语音入口（系统方式）', () {
    // 默认方式已改为云端；本组验证系统识别路径，显式钉住方式。
    setUp(() => SharedPreferences.setMockInitialValues({'voice_method': 'system'}));

    testWidgets('识别文字插入当前光标，保留其余草稿，不自动发送', (tester) async {
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      final store = storeWithSession();
      addTearDown(platform.controller.close);

      await pumpChat(tester, store: store, backend: backend, platform: platform);
      expect(find.byIcon(Icons.mic_none_rounded), findsWidgets);

      final field = find.byType(TextField);
      await tester.enterText(field, '你好世界');
      await tester.pump();
      // 光标放到「你好」之后（中间插入）。
      final controller = tester.widget<TextField>(field).controller!;
      controller.selection = const TextSelection.collapsed(offset: 2);
      await tester.pump();

      await tapMic(tester);
      expect(platform.calls, contains('startSystemRecognition:120'));
      // 录音中按钮变「停止」。
      expect(find.byIcon(Icons.stop_rounded), findsWidgets);

      final stop = tester.state<State>(find.byType(ChatScreen));
      expect(stop.mounted, true);
      // 点「结束」（同位置按钮）→ 等系统最终结果。
      await tester.tap(find.byIcon(Icons.stop_rounded).first);
      await tester.pump();
      platform.emit(const VoiceNativeEvent('final', text: '插入的文字'));
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump();

      expect(controller.text, '你好插入的文字世界');
      // 不自动发送：没有任何发送请求。
      expect(backend.paths.any((p) => p.contains('/api/send')), false);
      // 系统方式不上送音频。
      expect(backend.paths.any((p) => p.contains('/voice/transcribe')), false);
    });

    testWidgets('系统失败：明说无法保留这段音频，只给重新录音/改用电脑端', (tester) async {
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tapMic(tester);
      await tester.tap(find.byIcon(Icons.stop_rounded).first);
      await tester.pump();
      platform.emit(const VoiceNativeEvent('error', reason: 'no-match'));
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump();

      expect(find.textContaining('系统识别失败'), findsWidgets);
      expect(find.textContaining('无法保留这段音频'), findsWidgets);
      expect(find.text('重新录音'), findsWidgets);
      expect(find.text('改用电脑端'), findsWidgets);
      // 不得提供「重试这一段」。
      expect(find.textContaining('重试这一段'), findsNothing);
    });

    testWidgets('录音中取消：真正停掉原生采集（abort/cancel），不发请求', (tester) async {
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tapMic(tester);
      expect(platform.calls, contains('startSystemRecognition:120'));
      expect(find.text('录音中'), findsWidgets);
      await tester.tap(find.text('取消'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      // 必须让原生真正停止（不是只清 Dart 状态）。
      expect(platform.calls, contains('cancelSystemRecognition'));
      expect(platform.calls, contains('abortRecording'));
      expect(find.text('录音中'), findsNothing);
      expect(backend.paths.any((p) => p.contains('/voice/transcribe')), false);
    });

    testWidgets('权限被拒：提示需授权麦克风，但文字输入仍可用', (tester) async {
      final platform = FakeVoicePlatform()
        ..permission = VoicePermission.denied;
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tapMic(tester);
      expect(platform.calls.contains('startSystemRecognition:120'), false);
      expect(find.textContaining('需要麦克风权限'), findsWidgets);
      // 文字输入不受影响。
      await tester.enterText(find.byType(TextField), '照常输入');
      await tester.pump();
      expect(find.text('照常输入'), findsOneWidget);
    });
  });


    testWidgets('启动途中切后台：不开麦、不改草稿、不上传（复审 P1）', (tester) async {
      SharedPreferences.setMockInitialValues({'voice_method': 'system'});
      final platform = FakeVoicePlatform()
        ..systemStartGate = Completer<void>();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tester.enterText(find.byType(TextField), '原有草稿');
      await tester.pump();
      await tester.tap(micButton());
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 20));
      // 原生启动尚未返回（starting 阶段）。
      expect(platform.calls, contains('startSystemRecognition:120'));

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 20));
      platform.systemStartGate!.complete();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      // 不得进入录音态、不得有「录音中」卡片、草稿逐字不变、没有任何上送。
      expect(find.text('录音中'), findsNothing);
      expect(find.byIcon(Icons.stop_rounded), findsNothing);
      expect(find.text('原有草稿'), findsOneWidget);
      expect(platform.calls, contains('cancelSystemRecognition'));
      expect(backend.paths.any((p) => p.contains('/voice/transcribe')), false);
      expect(backend.paths.any((p) => p.contains('/api/send')), false);

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await tester.pumpWidget(const SizedBox.shrink());
    });

  group('方式入口收口与失败诊断', () {
    //  后默认云端；本组除云端告知用例外都验证系统识别失败/切换路径。
    setUp(() => SharedPreferences.setMockInitialValues({'voice_method': 'system'}));

    testWidgets('长按麦克风与 + 菜单都不再提供方式选择', (tester) async {
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      // 长按不再打开方式面板（入口已收口到设置页）。
      await tester.longPress(micButton());
      await tester.pumpAndSettle();
      expect(find.text('语音输入方式'), findsNothing);
      expect(find.text('手机系统识别'), findsNothing);

      // + 菜单只剩原有项，不再有「语音输入方式」。
      await tester.tap(find.byIcon(Icons.add).first);
      await tester.pumpAndSettle();
      expect(find.text('语音输入方式'), findsNothing);
      expect(find.text('拍照'), findsOneWidget);
      expect(find.text('命令'), findsOneWidget);
    });

    testWidgets('系统失败卡片：稳定原因 + numeric code + 环境摘要 + 复制诊断', (tester) async {
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tapMic(tester);
      await tester.tap(find.byIcon(Icons.stop_rounded).first);
      await tester.pump();
      platform.emit(const VoiceNativeEvent(
        'error',
        reason: 'audio',
        errorCode: 5,
        diagnostics: VoiceRecognitionDiagnostics(
          recognitionAvailable: true,
          recognizerService: 'com.google.android.googlequicksearchbox',
          languageTag: 'zh-CN',
          deviceLocale: 'zh-CN',
          sdkInt: 34,
        ),
      ));
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump();

      // 稳定原因 + numeric code + Android 常量名。
      expect(find.textContaining('ERROR_CLIENT(5)'), findsWidgets);
      // 环境摘要（白名单字段）。
      expect(find.textContaining('com.google.android.googlequicksearchbox'), findsWidgets);
      expect(find.textContaining('zh-CN'), findsWidgets);
      expect(find.textContaining('SDK 34'), findsWidgets);
      // 可操作提示（audio → 麦克风可能被占用）。
      expect(find.textContaining('麦克风可能被其它应用占用'), findsWidgets);

      // 复制诊断：捕获 Clipboard.setData，并断言纯文本不含敏感字段。
      String? copied;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.setData') {
            copied = (call.arguments as Map)['text'] as String?;
          }
          return null;
        },
      );
      await tester.tap(find.text('复制诊断信息'));
      await tester.pump();
      expect(copied, isNotNull);
      expect(copied, contains('errorCode: 5 (ERROR_CLIENT)'));
      expect(copied, contains('recognizerService: com.google.android.googlequicksearchbox'));
      expect(copied, contains('sdkInt: 34'));
      for (final forbidden in ['token', 'audioBase64', 'DEEPSEEK', '/home/', 'username']) {
        expect(copied, isNot(contains(forbidden)));
      }
      expect(find.textContaining('诊断信息已复制'), findsWidgets);
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      );
    });

    testWidgets('改用电脑端：持久化切换并提示重新录音', (tester) async {
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tapMic(tester);
      await tester.tap(find.byIcon(Icons.stop_rounded).first);
      await tester.pump();
      platform.emit(const VoiceNativeEvent('error', reason: 'no-match'));
      await tester.pump(const Duration(milliseconds: 100));
      await tester.pump();
      expect(find.text('改用电脑端'), findsWidgets);

      await tester.tap(find.text('改用电脑端'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString(VoicePrefs.methodKey), 'host-local');
      expect(find.textContaining('已切换到电脑端本地识别'), findsWidgets);
      // 不自动开麦：没有任何新的录音启动。
      expect(
        platform.calls.where((c) => c.startsWith('startRecording')).length,
        0,
      );
    });

    testWidgets('云端未同意时先弹告知；同意后才开始录音并记住', (tester) async {
      SharedPreferences.setMockInitialValues({'voice_method': 'deepseek-cloud'});
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tapMic(tester);
      expect(find.textContaining('DeepSeek'), findsWidgets);
      expect(find.textContaining('按音频时长计费'), findsWidgets);
      // 未同意前不录音。
      expect(platform.calls.contains('startRecording:120'), false);

      await tester.tap(find.text('同意并继续'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(platform.calls, contains('startRecording:120'));

      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getBool(VoicePrefs.cloudConsentKey), true);
      // 录音界面持续标识云端。
      expect(find.textContaining('云端 · DeepSeek'), findsWidgets);
      await tester.tap(find.byIcon(Icons.stop_rounded).first);
      await tester.pump(const Duration(milliseconds: 200));
    });
  });

  group('后台中断与跨会话守卫', () {
    testWidgets('切后台 → 停录并给「识别已录内容 / 丢弃」卡片，不自动上传', (tester) async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      await pumpChat(
        tester,
        store: storeWithSession(),
        backend: backend,
        platform: platform,
      );

      await tapMic(tester);
      expect(platform.calls, contains('startRecording:120'));
      // 模拟切后台（resumed → inactive 是合法迁移；inactive 已触发停录）。
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      expect(platform.calls, contains('stopRecording'));
      // 中断不是「识别失败」：文案必须说清是被打断，并给出识别/丢弃两个选择。
      expect(find.textContaining('切后台或被来电中断'), findsWidgets);
      expect(find.textContaining('识别刚才已录的内容'), findsWidgets);
      expect(find.text('丢弃'), findsWidgets);
      // 中断绝不上送。
      expect(backend.paths.any((p) => p.contains('/voice/transcribe')), false);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
    });

    testWidgets('识别结果不跨连接代插入（连接代变化即丢弃）', (tester) async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final backend = FakeBackend();
      addTearDown(platform.controller.close);
      final api = backend.api();
      final store = storeWithSession();
      await tester.pumpWidget(
        MaterialApp(
          home: ChatScreen(
            key: const ValueKey('voice-chat-epoch'),
            store: store,
            apiClient: api,
            voicePlatform: platform,
            onTitleChanged: () {},
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 400));

      await tester.enterText(find.byType(TextField), '固定草稿');
      await tester.pump();
      await tapMic(tester);
      // 录音中连接失效（等价于切换宿主）：结果必须丢弃。
      api.invalidateConnection();
      await tester.tap(find.byIcon(Icons.stop_rounded).first);
      await tester.pump(const Duration(milliseconds: 200));
      await tester.pump();

      expect(find.text('固定草稿'), findsOneWidget);
      expect(find.textContaining('会话已切换'), findsWidgets);
    });
  });

  group('纯函数守卫（领域层）', () {
    test('会话/连接代一致才允许插入', () {
      expect(
        voiceTranscriptStillValid(
          capturedSessionId: 'a',
          currentSessionId: 'a',
          capturedConnectionEpoch: 1,
          currentConnectionEpoch: 1,
        ),
        true,
      );
      expect(
        voiceTranscriptStillValid(
          capturedSessionId: 'a',
          currentSessionId: 'b',
          capturedConnectionEpoch: 1,
          currentConnectionEpoch: 1,
        ),
        false,
      );
      expect(
        voiceTranscriptStillValid(
          capturedSessionId: 'a',
          currentSessionId: 'a',
          capturedConnectionEpoch: 1,
          currentConnectionEpoch: 2,
        ),
        false,
      );
      expect(
        voiceTranscriptStillValid(
          capturedSessionId: null,
          currentSessionId: null,
          capturedConnectionEpoch: 0,
          currentConnectionEpoch: 0,
        ),
        false,
      );
    });
  });
}
