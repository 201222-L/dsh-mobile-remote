// 语音流程编排单测（假原生通道 + 假宿主 HTTP + 假偏好）。
//
// 覆盖：默认云端方式、记住方式、系统失败不保留同段、宿主准备/取消准备、
// 云端首次告知与未配置凭据、后台中断保留段落并可重试、上限驱动 audioTooLong、
// 自动触顶识别、不发送消息（无 /api/send）。
import 'dart:async';
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/voice_flow.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_native.dart';
import 'package:dsh_mobile_app/voice_prefs.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 假原生通道：可编程录音字节、权限、能力、系统识别结果。
class FakeVoicePlatform implements VoicePlatform {
  final List<String> calls = [];

  /// 模拟 Kotlin VoiceBridge 的 EventChannel：**全局只有一个 sink**。
  /// 新 listen 覆盖旧 sink，cancel 把它置空——直接订阅平台缝的旧实现因此会丢事件。
  final List<StreamController<VoiceNativeEvent>> _nativeSinks = [];
  int nativeListenCount = 0;
  int nativeCancelCount = 0;
  final List<VoiceNativeEvent> _queuedEvents = [];
  VoicePermission permission = VoicePermission.granted;
  VoiceNativeCapability? capabilityResult;
  List<int> pcm = List<int>.filled(3200, 1);
  bool stopRecordingThrows = false;

  /// 只让**下一次**原生启动抛错（验证旧轮的迟到失败不覆盖新一轮）。
  Object? startError;

  /// 原生侧真实会话状态（复审 P1：断言「phase=idle 但原生在采」不存在）。
  bool recordingActive = false;
  bool systemActive = false;
  int abortCount = 0;
  int cancelSystemCount = 0;

  /// 模拟 Kotlin 的全局 activeSessionId：abort/cancel 只在 id 匹配时生效，
  /// 不匹配是 no-op，且绝不清掉别人的 active 会话（跨实例/旧轮次）。
  String? recordingSessionId;
  String? systemSessionId;

  /// 内存缓冲的归属（模拟 Kotlin `recordBufferSessionId`：停采后仍保留）。
  String? recordBufferSessionId;
  final List<String?> recordingSessionIds = [];
  final List<String?> systemSessionIds = [];
  final List<String?> abortSessionIds = [];
  final List<String?> cancelSystemSessionIds = [];
  final List<String?> stopSessionIds = [];
  final List<String?> stopSystemSessionIds = [];

  /// 让 stopRecording 返回**别的会话**的字节（验证 Dart 侧第二层归属校验）。
  String? clipSessionIdOverride;

  /// 可控阻塞点（复审 P1：验证 start 在 catalog/权限/原生启动 await 期间被后台打断）。
  Completer<VoicePermission>? permissionGate;
  Completer<void>? systemStartGate;
  Completer<void>? recordingStartGate;

  /// 一次性阻塞点：只挂住**第一次** abortRecording（验证 interrupt 的 await 与新一轮交错）。
  Completer<void>? abortGate;
  bool _abortGateUsed = false;

  /// 「原生已开麦、但 reply 还没回到 Dart」的窗口（starting 期间会话已存在）。
  Completer<void>? recordingReplyGate;
  Completer<void>? recordingReplyEntered;

  /// 调用真的进入假实现（确定性交错：用它们对齐时序，不靠 sleep）。
  Completer<void>? permissionEntered;
  Completer<void>? recordingStartEntered;
  Completer<void>? systemStartEntered;

  void _mark(Completer<void>? signal) {
    if (signal != null && !signal.isCompleted) signal.complete();
  }

  @override
  Stream<VoiceNativeEvent> get events {
    late StreamController<VoiceNativeEvent> sink;
    sink = StreamController<VoiceNativeEvent>(
      onListen: () {
        nativeListenCount++;
        // 原生只有单个 eventSink：新订阅覆盖旧订阅。
        _nativeSinks
          ..clear()
          ..add(sink);
      },
      onCancel: () {
        nativeCancelCount++;
        // 忠实复刻 Kotlin `VoiceBridge.onCancel`：**无条件** eventSink = null，
        // 不按身份移除——任一订阅取消都会让所有订阅者收不到事件。
        _nativeSinks.clear();
      },
    );
    return sink.stream;
  }

  /// 投递给「原生当前 sink」（没有 sink 就丢弃，与 Kotlin 一致）。
  void emit(VoiceNativeEvent event) {
    for (final sink in List<StreamController<VoiceNativeEvent>>.of(_nativeSinks)) {
      if (!sink.isClosed) sink.add(event);
    }
  }

  /// 事件先排队、后投递（模拟 mainHandler.post 的延迟送达）。
  void enqueue(VoiceNativeEvent event) => _queuedEvents.add(event);

  void flushQueuedEvents() {
    final pending = List<VoiceNativeEvent>.of(_queuedEvents);
    _queuedEvents.clear();
    for (final event in pending) {
      emit(event);
    }
  }

  /// 模拟 readLoop 触顶：先排队 autoStopped，再在原生侧停采（缓冲仍保留、归属不变）。
  void nativeAutoStop() {
    enqueue(VoiceNativeEvent(
      'autoStopped',
      reason: 'maxDuration',
      sessionId: recordingSessionId,
    ));
    recordingActive = false;
    recordingSessionId = null;
    recordBufferSessionId = recordingSessionIds.last;
  }

  @override
  Future<VoiceNativeCapability> capability() async {
    calls.add('capability');
    return capabilityResult ??
        const VoiceNativeCapability(
          platformAvailable: true,
          recognizerServiceAvailable: true,
          microphoneGranted: true,
          sdkInt: 34,
        );
  }

  @override
  Future<VoicePermission> requestPermission() async {
    calls.add('requestPermission');
    _mark(permissionEntered);
    final gate = permissionGate;
    if (gate != null) return gate.future;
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
    recordingSessionIds.add(sessionId);
    _mark(recordingStartEntered);
    final gate = recordingStartGate;
    if (gate != null) await gate.future;
    final error = startError;
    if (error != null) {
      startError = null;
      throw error;
    }
    // 同一时刻只允许一路麦克风（与 VoiceBridge 一致）。
    if (recordingActive || systemActive) {
      throw const VoicePlatformException('voice-recorder-busy');
    }
    recordingActive = true;
    recordingSessionId = sessionId;
    recordBufferSessionId = sessionId;
    _mark(recordingReplyEntered);
    final replyGate = recordingReplyGate;
    if (replyGate != null) await replyGate.future;
  }

  @override
  Future<VoicePcmClip> stopRecording({String? sessionId}) async {
    calls.add('stopRecording');
    if (sessionId != null &&
        sessionId != recordingSessionId &&
        sessionId != recordBufferSessionId) {
      // 不属于本会话：不停别人的采集、不交出别人的缓冲。
      throw const VoicePlatformException('voice-stale-session');
    }
    stopSessionIds.add(sessionId);
    final owner = clipSessionIdOverride ?? sessionId;
    recordingActive = false;
    recordingSessionId = null;
    recordBufferSessionId = null;
    if (stopRecordingThrows) throw const VoicePlatformException('voice-no-audio');
    return VoicePcmClip(
      pcm16le: pcm,
      frames: pcm.length ~/ 2,
      sessionId: owner,
    );
  }

  @override
  Future<void> abortRecording({String? sessionId}) async {
    calls.add('abortRecording');
    abortCount++;
    abortSessionIds.add(sessionId);
    // 不匹配（旧轮次/另一个实例）：no-op，绝不清掉当前 active 会话。
    if (sessionId != null && sessionId != recordingSessionId) return;
    // 先按「调用当下」生效，再等闸门：避免闸门放开后误清掉新一轮的会话状态。
    recordingActive = false;
    recordingSessionId = null;
    final gate = abortGate;
    if (gate != null && !_abortGateUsed) {
      _abortGateUsed = true;
      await gate.future;
    }
  }

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  }) async {
    calls.add('startSystemRecognition:$maxSeconds');
    systemSessionIds.add(sessionId);
    _mark(systemStartEntered);
    final gate = systemStartGate;
    if (gate != null) await gate.future;
    final error = startError;
    if (error != null) {
      startError = null;
      throw error;
    }
    if (recordingActive || systemActive) {
      throw const VoicePlatformException('voice-recorder-busy');
    }
    systemActive = true;
    systemSessionId = sessionId;
  }

  @override
  Future<void> stopSystemRecognition({String? sessionId}) async {
    calls.add('stopSystemRecognition');
    if (sessionId != null && sessionId != systemSessionId) {
      throw const VoicePlatformException('voice-stale-session');
    }
    stopSystemSessionIds.add(sessionId);
  }

  @override
  Future<void> cancelSystemRecognition({String? sessionId}) async {
    calls.add('cancelSystemRecognition');
    cancelSystemCount++;
    cancelSystemSessionIds.add(sessionId);
    if (sessionId != null && sessionId != systemSessionId) return;
    systemActive = false;
    systemSessionId = null;
  }
}

/// 假宿主：catalog / prepare / prepare/cancel / transcribe + 请求记录。
class FakeHostBackend {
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
  Map<String, dynamic> transcript = {
    'ok': true,
    'text': '宿主识别结果',
    'audioSeconds': 0.2,
    'inferenceSeconds': 0.05,
  };
  String? transcribeError;

  /// 给转写加人为延迟（验证「识别中离开 → 迟到结果被丢弃」）。
  Duration transcribeDelay = Duration.zero;

  /// 阻塞 catalog 返回（验证「start 在 catalog await 期间切后台」）。
  Completer<void>? catalogGate;

  /// catalog 返回失败（验证「旧轮迟到的失败不得覆盖新一轮能力」）。
  bool catalogError = false;

  /// catalog 请求真的进入假宿主（确定性交错）。
  Completer<void>? catalogEntered;

  Api api() {
    final client = MockClient((request) async {
      paths.add(request.url.path);
      final body = request.body.isEmpty
          ? <String, dynamic>{}
          : jsonDecode(request.body) as Map<String, dynamic>;
      if (body.isNotEmpty) bodies.add(body);
      if (request.url.path.endsWith('/voice/catalog')) {
        final entered = catalogEntered;
        if (entered != null && !entered.isCompleted) entered.complete();
        final gate = catalogGate;
        if (gate != null) await gate.future;
        if (catalogError) {
          return http.Response(
              jsonEncode({'error': 'voice-unavailable'}), 503,
              headers: {'content-type': 'application/json'});
        }
        return http.Response(jsonEncode(catalog), 200,
            headers: {'content-type': 'application/json'});
      }
      if (request.url.path.endsWith('/voice/prepare') ||
          request.url.path.endsWith('/voice/prepare/cancel')) {
        return http.Response(jsonEncode({'ok': true}), 200,
            headers: {'content-type': 'application/json'});
      }
      if (request.url.path.endsWith('/voice/transcribe')) {
        if (transcribeDelay > Duration.zero) {
          await Future<void>.delayed(transcribeDelay);
        }
        if (transcribeError != null) {
          return http.Response(jsonEncode({'error': transcribeError}), 409,
              headers: {'content-type': 'application/json'});
        }
        return http.Response(jsonEncode(transcript), 200,
            headers: {'content-type': 'application/json'});
      }
      return http.Response(jsonEncode({'error': 'not-found'}), 404,
          headers: {'content-type': 'application/json'});
    });
    return Api(client: client)
      ..baseUrl = 'http://voice.test'
      ..path = '/m'
      ..token = 't';
  }
}

VoiceFlow makeFlow(
  FakeVoicePlatform platform,
  FakeHostBackend host, {
  Duration poll = const Duration(milliseconds: 5),
  VoicePrefs? prefs,
}) => VoiceFlow(
  api: host.api(),
  platform: platform,
  pollInterval: poll,
  prefs: prefs ?? const VoicePrefs(),
);

/// 只把云端的「首次告知」读取换成可控 Future（验证迟到的同意检查不得覆盖新一轮）。
class GatedConsentPrefs extends VoicePrefs {
  GatedConsentPrefs(this._firstCheck);

  final Future<bool> _firstCheck;
  final Completer<void> entered = Completer<void>();
  int cloudConsentCalls = 0;

  @override
  Future<bool> cloudConsentGiven() {
    cloudConsentCalls++;
    if (cloudConsentCalls == 1) {
      if (!entered.isCompleted) entered.complete();
      return _firstCheck;
    }
    return Future<bool>.value(true);
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('初始化与方式记忆', () {
    test('没有偏好 → 默认云端方式（ 用户裁决）', () async {
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(flow.method, VoiceMethod.deepSeekCloud);
      expect(platform.calls, contains('capability'));
      flow.dispose();
    });

    test('记住了 host-local → 恢复该方式；未知值回默认云端', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final flow = makeFlow(FakeVoicePlatform(), FakeHostBackend());
      await flow.init();
      expect(flow.method, VoiceMethod.hostLocal);
      flow.dispose();

      SharedPreferences.setMockInitialValues({'voice_method': 'bogus'});
      final flow2 = makeFlow(FakeVoicePlatform(), FakeHostBackend());
      await flow2.init();
      expect(flow2.method, VoiceMethod.deepSeekCloud);
      flow2.dispose();
    });

    test('切换方式会持久化；录音中不允许切换', () async {
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(await flow.chooseMethod(VoiceMethod.hostLocal), true);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('voice_method'), 'host-local');

      await flow.start();
      expect(flow.phase, VoiceUiPhase.recording);
      expect(await flow.chooseMethod(VoiceMethod.system), false);
      await flow.cancel();
      flow.dispose();
    });

    test('设置页切换方式后，另一实例（会话页）在 idle 时同步', () async {
      final prefs = const VoicePrefs();
      final chatFlow = makeFlow(FakeVoicePlatform(), FakeHostBackend(), prefs: prefs);
      final settingsFlow = makeFlow(
        FakeVoicePlatform(),
        FakeHostBackend(),
        prefs: prefs,
      );
      await chatFlow.init();
      await settingsFlow.init();
      // 无偏好时两端都跟默认云端一致。
      expect(chatFlow.method, VoiceMethod.deepSeekCloud);
      expect(settingsFlow.method, VoiceMethod.deepSeekCloud);

      // 设置页写入偏好 → 会话页收到代数通知并重新读取。
      expect(await settingsFlow.chooseMethod(VoiceMethod.hostLocal), true);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(chatFlow.method, VoiceMethod.hostLocal);

      chatFlow.dispose();
      settingsFlow.dispose();
    });

    test('系统失败：能力位为真时 best-effort 上报白名单 JSON', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'system'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final api = host.api()..voiceDiagnosticsSupported = true;
      final flow = VoiceFlow(api: api, platform: platform);
      await flow.init();
      expect(await flow.start(languageTag: 'zh-CN'), VoiceStartOutcome.started);
      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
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
      await stopping;
      await Future<void>.delayed(const Duration(milliseconds: 30));

      expect(host.paths, contains('/m/api/voice/diagnostics'));
      final report = host.bodies.firstWhere((b) => b['schema'] == 1);
      expect(report.keys.toSet(), {
        'schema',
        'method',
        'reason',
        'errorCode',
        'diagnostics',
        'occurredAt',
      });
      expect(report['method'], 'system');
      expect(report['reason'], 'audio');
      expect(report['errorCode'], 5);
      final diagnostics = report['diagnostics'] as Map<String, dynamic>;
      expect(diagnostics['recognizerService'],
          'com.google.android.googlequicksearchbox');
      expect(diagnostics['sdkInt'], 34);
      final wire = jsonEncode(report);
      for (final forbidden in ['audioBase64', 'token', 'text', '/home/']) {
        expect(wire, isNot(contains(forbidden)));
      }
      flow.dispose();
    });

    test('宿主方式失败不上报（宿主已按稳定码记日志，）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'transcription-failed';
      final api = host.api()..voiceDiagnosticsSupported = true;
      final flow = VoiceFlow(api: api, platform: platform);
      await flow.init();
      expect(await flow.start(languageTag: 'zh-CN'), VoiceStartOutcome.started);
      await flow.stop();
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(host.paths, isNot(contains('/m/api/voice/diagnostics')));
      expect(flow.failureDetails, isNull);
      flow.dispose();
    });

    test('旧宿主（能力位缺失）：失败不上报，不报错', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'system'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(await flow.start(languageTag: 'zh-CN'), VoiceStartOutcome.started);
      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      platform.emit(const VoiceNativeEvent('error', reason: 'no-match'));
      await stopping;
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(host.paths, isNot(contains('/m/api/voice/diagnostics')));
      flow.dispose();
    });
  });

  group('系统方式：识别结果只回调，不发送、不保留同段', () {
    // 系统识别不再是默认，组内显式指定，保证测的是系统路径。
    setUp(() => SharedPreferences.setMockInitialValues({'voice_method': 'system'}));

    test('开始→结束→最终结果', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;

      expect(await flow.start(languageTag: 'zh-CN'), VoiceStartOutcome.started);
      expect(platform.calls, contains('startSystemRecognition:120'));
      expect(flow.phase, VoiceUiPhase.recording);

      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      expect(flow.phase, VoiceUiPhase.recognizing);
      platform.emit(const VoiceNativeEvent('final', text: '系统识别文字'));
      await stopping;

      expect(got!.text, '系统识别文字');
      expect(flow.phase, VoiceUiPhase.idle);
      // 系统方式不上送音频、不发送消息；只读 catalog 取上限。
      expect(
        host.paths.where((p) => p.contains('/voice/transcribe') || p.contains('/api/send')),
        isEmpty,
      );
      expect(flow.hasRetainedClip, false);
      flow.dispose();
    });

    test('失败 → 等待决定但没有可重试段落（只能重新录音）', () async {
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      final reasons = <VoiceReason>[];
      flow.onFailure = reasons.add;

      await flow.start();
      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      platform.emit(const VoiceNativeEvent('error', reason: 'no-match'));
      await stopping;

      expect(reasons, [VoiceReason.recognitionFailed]);
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.hasRetainedClip, false);
      // 没有段落可重试：retryRetained 不会发起任何请求。
      await flow.retryRetained();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      flow.dispose();
    });

    test('错误码映射：permission / busy / audio', () async {
      for (final pair in {
        'permission': VoiceReason.permissionDenied,
        'busy': VoiceReason.busy,
        'audio': VoiceReason.audioInvalid,
      }.entries) {
        final platform = FakeVoicePlatform();
        final flow = makeFlow(platform, FakeHostBackend());
        await flow.init();
        final reasons = <VoiceReason>[];
        flow.onFailure = reasons.add;
        await flow.start();
        final stopping = flow.stop();
        await Future<void>.delayed(Duration.zero);
        platform.emit(VoiceNativeEvent('error', reason: pair.key));
        await stopping;
        expect(reasons, [pair.value]);
        flow.dispose();
      }
    });

    test('权限被拒：不开始录音，也不影响文字输入', () async {
      final platform = FakeVoicePlatform()
        ..permission = VoicePermission.denied;
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(await flow.start(), VoiceStartOutcome.permissionDenied);
      expect(platform.calls, isNot(contains('startSystemRecognition:120')));
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('永久拒绝 → 去系统设置入口可调用', () async {
      final platform = FakeVoicePlatform()
        ..permission = VoicePermission.permanentlyDenied;
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(
        await flow.start(),
        VoiceStartOutcome.permissionPermanentlyDenied,
      );
      expect(await platform.openAppSettings(), true);
      flow.dispose();
    });
  });

  group('宿主本地方式', () {
    test('录音 → 规范 WAV → 转写；成功后清空内存段', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(flow.availability, VoiceAvailability.available);
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;

      expect(await flow.start(), VoiceStartOutcome.started);
      expect(platform.calls, contains('startRecording:120'));
      await flow.stop();

      expect(got!.text, '宿主识别结果');
      expect(host.paths.last, '/m/api/voice/transcribe');
      final sent = host.bodies.last;
      expect(sent['providerId'], 'sensevoice-local');
      // 原生只回裸 PCM；WAV 头是 Dart 用 CanonicalWav.build 生成的。
      final audio = base64Decode(sent['audioBase64'] as String);
      expect(audio.length, 44 + platform.pcm.length);
      expect(CanonicalWav.validate(audio), closeTo(0.1, 0.01));
      expect(flow.hasRetainedClip, false);
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('未准备 → needsPreparation，不发起录音', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      (host.catalog['providers'] as List)[0] = {
        'id': 'sensevoice-local',
        'name': 'SenseVoice',
        'location': 'host-local',
        'preparation': 'unprepared',
        'setupEstimate': {
          'diskBytes': 250000000,
          'memoryBytes': 400000000,
          'minutesMin': 1,
          'minutesMax': 10,
        },
      };
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(flow.capsFor(VoiceMethod.hostLocal),
          VoiceAvailability.needsPreparation);
      expect(await flow.start(), VoiceStartOutcome.needsPreparation);
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(flow.provider!.setupEstimate!.diskBytes, 250000000);
      flow.dispose();
    });

    test('用户确认后准备：POST prepare → 轮询到 ready；取消走 prepare/cancel', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      (host.catalog['providers'] as List)[0] = {
        'id': 'sensevoice-local',
        'name': 'SenseVoice',
        'location': 'host-local',
        'preparation': 'unprepared',
      };
      final flow = makeFlow(platform, host);
      await flow.init();

      var polls = 0;
      // 第一次轮询仍 unprepared，第二次 ready（模拟下载完成）。
      final originalApi = flow.api;
      final prepared = Future<void>.delayed(const Duration(milliseconds: 30), () {
        (host.catalog['providers'] as List)[0] = {
          'id': 'sensevoice-local',
          'name': 'SenseVoice',
          'location': 'host-local',
          'preparation': 'ready',
        };
      });
      final preparing = flow.prepareHostLocal();
      await prepared;
      await preparing;
      polls++;
      expect(polls, 1);
      expect(host.paths, contains('/m/api/voice/prepare'));
      expect(flow.phase, VoiceUiPhase.idle);
      expect(flow.capsFor(VoiceMethod.hostLocal), VoiceAvailability.available);
      expect(identical(flow.api, originalApi), true);

      // 取消准备：显式 POST prepare/cancel（轮询停止 ≠ 取消）。
      await flow.cancelPrepare();
      expect(host.paths, contains('/m/api/voice/prepare/cancel'));
      flow.dispose();
    });

    test('宿主报 provider-unprepared → 等待决定，不自动换方式', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'provider-unprepared';
      final flow = makeFlow(platform, host);
      await flow.init();
      final reasons = <VoiceReason>[];
      flow.onFailure = reasons.add;
      await flow.start();
      await flow.stop();
      expect(reasons, [VoiceReason.providerUnprepared]);
      expect(flow.method, VoiceMethod.hostLocal);
      // 段落保留（宿主方式可以重试同一段）。
      expect(flow.hasRetainedClip, true);
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      flow.dispose();
    });

    test('失败后重试仍用同一方式（不切换）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'busy';
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.start();
      await flow.stop();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      final before = host.paths.length;
      host.transcribeError = null;
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.retryRetained();
      expect(host.paths.length, before + 1);
      expect(host.bodies.last['providerId'], 'sensevoice-local');
      expect(got!.text, '宿主识别结果');
      flow.dispose();
    });

    test('超过 catalog 时长上限 → audioTooLong，且不发请求', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform()
        ..pcm = List<int>.filled(32000 * 2, 0); // 2 秒
      final host = FakeHostBackend();
      host.catalog['maxDurationSeconds'] = 1;
      final flow = makeFlow(platform, host);
      await flow.init();
      final reasons = <VoiceReason>[];
      flow.onFailure = reasons.add;
      await flow.start();
      await flow.stop();
      expect(reasons, [VoiceReason.audioTooLong]);
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      flow.dispose();
    });

    test('自动触顶（autoStopped 事件）→ 自动识别已录内容，不丢弃', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.start();
      platform.emit(const VoiceNativeEvent('autoStopped', reason: 'maxDuration'));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(got!.text, '宿主识别结果');
      expect(platform.calls, contains('stopRecording'));
      flow.dispose();
    });
  });

  group('云端方式', () {
    test('未配置凭据 → cloudNotConfigured，不录音不请求', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'deepseek-cloud'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      (host.catalog['providers'] as List)[1] = {
        'id': 'deepseek-cloud',
        'name': 'DeepSeek ASR',
        'location': 'cloud',
        'preparation': 'ready',
        'configured': false,
      };
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(await flow.start(), VoiceStartOutcome.cloudNotConfigured);
      expect(flow.reason, VoiceReason.credentialsMissing);
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      flow.dispose();
    });

    test('首次启用必须先告知（同意后才录音），之后记住同意', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'deepseek-cloud'});
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      expect(await flow.cloudConsentGiven(), false);
      expect(await flow.start(), VoiceStartOutcome.needsCloudConsent);
      expect(platform.calls, isNot(contains('startRecording:120')));

      await flow.acceptCloudConsent();
      expect(await flow.cloudConsentGiven(), true);
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(platform.calls, contains('startRecording:120'));
      await flow.cancel();
      flow.dispose();
    });

    test('云端转写仍走同一 provider id，失败不自动切到本地', () async {
      SharedPreferences.setMockInitialValues({
        'voice_method': 'deepseek-cloud',
        'voice_cloud_consent_v1': true,
      });
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'upstream-timeout';
      final flow = makeFlow(platform, host);
      await flow.init();
      final reasons = <VoiceReason>[];
      flow.onFailure = reasons.add;
      await flow.start();
      await flow.stop();
      expect(reasons, [VoiceReason.recognitionFailed]);
      expect(host.bodies.last['providerId'], 'deepseek-cloud');
      expect(flow.method, VoiceMethod.deepSeekCloud);
      flow.dispose();
    });
  });

  group('默认云端与 Key 缺失', () {
    test('无偏好 → 云端；Key 未配置 → cloudNotConfigured，且不自动回退系统识别', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      (host.catalog['providers'] as List)[1] = {
        'id': 'deepseek-cloud',
        'name': 'DeepSeek ASR',
        'location': 'cloud',
        'preparation': 'ready',
        'configured': false,
      };
      final flow = makeFlow(platform, host);
      await flow.init();
      // 默认方式即云端（缺失偏好不再回系统识别）。
      expect(flow.method, VoiceMethod.deepSeekCloud);
      expect(flow.availability, VoiceAvailability.unavailable);

      final outcome = await flow.start();
      expect(outcome, VoiceStartOutcome.cloudNotConfigured);
      expect(flow.reason, VoiceReason.credentialsMissing);
      // 停用并引导：不录音、不启系统识别、不上传。
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(platform.calls, isNot(contains('startSystemRecognition:120')));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      // 方式仍是云端（不自动切换）。
      expect(flow.method, VoiceMethod.deepSeekCloud);
      flow.dispose();
    });

    test('Key 配置好后云端可用；首次仍需告知（同意后才录音）', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(await flow.start(), VoiceStartOutcome.needsCloudConsent);
      expect(platform.calls, isNot(contains('startRecording:120')));

      await flow.acceptCloudConsent();
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(platform.calls, contains('startRecording:120'));
      await flow.cancel();
      flow.dispose();
    });
  });

  group('后台 / 来电中断', () {
    test('宿主方式中断：保留已录段落，回前台可识别（不自动上传）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.start();
      await flow.interrupt();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.hasRetainedClip, true);
      // 中断本身绝不上送。
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));

      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.retryRetained();
      expect(got!.text, '宿主识别结果');
      expect(host.paths, contains('/m/api/voice/transcribe'));
      flow.dispose();
    });

    test('系统方式中断：进入等待决定，无保留段落', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'system'});
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.start();
      await flow.interrupt();
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.hasRetainedClip, false);
      expect(got, isNull);
      expect(platform.calls, contains('cancelSystemRecognition'));
      flow.dispose();
    });

    test('录音中收到 interrupted 事件 → 等待决定', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final flow = makeFlow(platform, FakeHostBackend());
      await flow.init();
      await flow.start();
      platform.emit(const VoiceNativeEvent('interrupted', cause: 'audio-focus'));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.hasRetainedClip, true);
      flow.dispose();
    });

    test('识别中离开（interrupt）→ 迟到结果被丢弃，不插入', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()
        ..transcribeDelay = const Duration(milliseconds: 40);
      final flow = makeFlow(platform, host);
      await flow.init();
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      await flow.start();
      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      await flow.interrupt();
      await stopping;
      expect(got, isNull);
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });
  });

  group('隐私：不上送非必要字段、不发送消息', () {
    test('转写请求只含 providerId + audioBase64；全程无 /api/send', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.start();
      await flow.stop();
      final sent = host.bodies.last;
      expect(sent.keys.toSet(), {'providerId', 'audioBase64'});
      expect(host.paths.any((p) => p.contains('/api/send')), false);
      flow.dispose();
    });

    test('取消后立即释放保留段；dispose 不再回调', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..transcribeError = 'busy';
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.start();
      await flow.stop();
      expect(flow.hasRetainedClip, true);
      await flow.cancel();
      expect(flow.hasRetainedClip, false);
      VoiceTranscript? got;
      flow.onTranscript = (t) => got = t;
      flow.dispose();
      expect(got, isNull);
    });
  });

  group('复审 P1：start 的 await 期间被后台打断（绝不在后台开麦/上传）', () {
    // 本组多数用例验证系统方式的启动竞态； 后默认云端，这里显式系统方式。
    setUp(() => SharedPreferences.setMockInitialValues({'voice_method': 'system'}));

    test('阻塞 catalog 时切后台：不启动原生、不识别、状态回 idle', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      // 阻塞点必须在 init 之后设置：init 自身也要刷新 catalog（否则只白白等 15s 超时）。
      final catalogGate = Completer<void>();
      final catalogEntered = Completer<void>();
      host.catalogGate = catalogGate;
      host.catalogEntered = catalogEntered;
      final starting = flow.start();
      await catalogEntered.future;
      expect(flow.phase, VoiceUiPhase.starting);
      await flow.handleAppLifecycle(false);
      catalogGate.complete();
      final outcome = await starting;

      expect(outcome, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(platform.calls, isNot(contains('startSystemRecognition:120')));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      expect(transcripts, isEmpty);
      flow.dispose();
    });

    test('阻塞权限申请时切后台：拿到权限也不再启动原生', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final permissionGate = Completer<VoicePermission>();
      final permissionEntered = Completer<void>();
      platform.permissionGate = permissionGate;
      platform.permissionEntered = permissionEntered;
      final starting = flow.start();
      await permissionEntered.future;
      expect(platform.calls, contains('requestPermission'));
      await flow.handleAppLifecycle(false);
      permissionGate.complete(VoicePermission.granted);
      final outcome = await starting;

      expect(outcome, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.calls, isNot(contains('startRecording:120')));
      expect(platform.calls, isNot(contains('startSystemRecognition:120')));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      expect(transcripts, isEmpty);
      flow.dispose();
    });

    test('宿主方式：原生 start 已发起时切后台 → 立即 abort，不进入 recording/不识别', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final recordingGate = Completer<void>();
      final recordingEntered = Completer<void>();
      platform.recordingStartGate = recordingGate;
      platform.recordingStartEntered = recordingEntered;
      final starting = flow.start();
      await recordingEntered.future;
      expect(platform.calls, contains('startRecording:120'));
      await flow.handleAppLifecycle(false);
      recordingGate.complete();
      final outcome = await starting;

      expect(outcome, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(flow.isRecording, false);
      // 原生被真正停掉（abortRecording），且绝不上送音频。
      expect(platform.calls, contains('abortRecording'));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      expect(transcripts, isEmpty);
      flow.dispose();
    });

    test('系统方式：原生识别已发起时切后台 → cancel，不进入 recording', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final systemGate = Completer<void>();
      final systemEntered = Completer<void>();
      platform.systemStartGate = systemGate;
      platform.systemStartEntered = systemEntered;
      final starting = flow.start();
      await systemEntered.future;
      expect(platform.calls, contains('startSystemRecognition:120'));
      await flow.handleAppLifecycle(false);
      systemGate.complete();
      final outcome = await starting;

      expect(outcome, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(flow.isRecording, false);
      expect(platform.calls, contains('cancelSystemRecognition'));
      expect(transcripts, isEmpty);
      flow.dispose();
    });

    test('前台正常路径不受影响（含 resumed 后再次启动）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      await flow.handleAppLifecycle(true);

      final recordingGate = Completer<void>();
      final recordingEntered = Completer<void>();
      platform.recordingStartGate = recordingGate;
      platform.recordingStartEntered = recordingEntered;
      final starting = flow.start();
      await recordingEntered.future;
      recordingGate.complete();
      expect(await starting, VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.calls, contains('startRecording:120'));
      await flow.cancel();
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });
  });

  // 复审 P1（并发）：旧 start 的 stale 清理绝不能取消/覆盖新一轮录音。
  //
  // 时序骨架：轮1 卡在 catalog/权限/原生启动 → 切后台（interrupt 作废轮1）→
  // 回前台轮2 正常 recording → 轮1 的 await 这才返回（stale）→ 必须只清理轮1自己。
  group('并发 P1：旧 start 的 stale 清理不得取消新一轮', () {
    // 系统方式用例不再依赖「默认即系统」； 后默认是云端，这里显式钉住。
    setUp(() => SharedPreferences.setMockInitialValues({'voice_method': 'system'}));

    /// 不变量：UI 回 idle 时原生不得还在采音（否则用户没有任何入口停）。
    void expectNoHiddenCapture(FakeVoicePlatform platform, VoiceFlow flow) {
      if (flow.phase == VoiceUiPhase.idle) {
        expect(platform.recordingActive, false, reason: 'phase=idle 但原生仍在采音');
        expect(platform.systemActive, false, reason: 'phase=idle 但系统识别仍在采音');
      }
    }

    test('a) 轮1 卡 catalog（成功迟到）→ 轮2 录音不受影响、能正常 stop', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      // 阻塞点必须在 init 之后设置：init 自身也要刷新 catalog。
      final catalogGate = Completer<void>();
      final catalogEntered = Completer<void>();
      host.catalogGate = catalogGate;
      host.catalogEntered = catalogEntered;
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await catalogEntered.future;
      expect(flow.phase, VoiceUiPhase.starting);
      await flow.handleAppLifecycle(false);
      expect(flow.phase, VoiceUiPhase.idle);
      await flow.handleAppLifecycle(true);

      // 轮2 的 catalog 直通（轮1 的请求还挂在旧闸门上）。
      host.catalogGate = null;
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      final abortsBefore = platform.abortCount;

      catalogGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      // 关键：旧轮不得把新一轮置 idle、不得 cancel 新一轮的 controller。
      expect(flow.phase, VoiceUiPhase.recording);
      expect(flow.isRecording, true);
      expect(platform.recordingActive, true);
      expect(platform.abortCount, abortsBefore);
      expectNoHiddenCapture(platform, flow);

      // 轮2 controller 未被 cancel：stop 不早退、能拿到结果、且不自动发送消息。
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.recordingActive, false);
      expect(host.paths.where((p) => p.contains('/api/send')), isEmpty);
      flow.dispose();
    });

    test('a2) 轮1 卡 catalog（失败迟到）→ 不覆盖轮2 能力快照与状态', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      // 阻塞点必须在 init 之后设置：init 自身也要刷新 catalog。
      final catalogGate = Completer<void>();
      final catalogEntered = Completer<void>();
      host.catalogGate = catalogGate;
      host.catalogEntered = catalogEntered;
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await catalogEntered.future;
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      host.catalogGate = null;
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);

      host.catalogError = true; // 轮1 的 catalog 迟到且失败
      catalogGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);
      // 旧轮的失败不得把新一轮的可用性打成不可用。
      expect(flow.availability, VoiceAvailability.available);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      flow.dispose();
    });

    test('轮1 卡权限申请 → 权限迟到：不改 phase、轮2 不早退', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      final permissionGate = Completer<VoicePermission>();
      final permissionEntered = Completer<void>();
      platform.permissionGate = permissionGate;
      platform.permissionEntered = permissionEntered;
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await permissionEntered.future;
      expect(platform.calls, contains('requestPermission'));
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      platform.permissionGate = null;
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(platform.recordingActive, true);
      final abortsBefore = platform.abortCount;

      permissionGate.complete(VoicePermission.granted);
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.abortCount, abortsBefore);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      flow.dispose();
    });

    test('b) 轮1 原生启动悬挂 → 后台 → 轮2 开始 → 轮1 迟到成功：只停轮1', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      // 最常见的悬挂形态：原生已开麦，但 reply 还没回到 Dart（Dart 仍是 starting）。
      final replyGate = Completer<void>();
      final replyEntered = Completer<void>();
      platform.recordingReplyGate = replyGate;
      platform.recordingReplyEntered = replyEntered;
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await replyEntered.future;
      expect(platform.calls, contains('startRecording:120'));
      expect(platform.recordingActive, true);
      await flow.handleAppLifecycle(false);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.abortCount, 1);
      await flow.handleAppLifecycle(true);

      platform.recordingReplyGate = null;
      final second = flow.start(); // 轮2 等轮1 的原生启动 settle 后才占用原生
      replyGate.complete(); // 轮1 迟到「成功开麦」
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(await second, VoiceStartOutcome.started);
      // 旧实现会在这里把轮2 置 idle 并 cancel 它的 controller（复审 P1）。
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      // 轮1 迟到的会话被自己停掉，且没有误停轮2。
      expect(platform.abortCount, 2);
      expectNoHiddenCapture(platform, flow);

      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.recordingActive, false);
      flow.dispose();
    });

    test('轮1 原生启动迟到抛错：不改轮2 的 phase/reason', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      final recordingGate = Completer<void>();
      final recordingEntered = Completer<void>();
      platform.recordingStartGate = recordingGate;
      platform.recordingStartEntered = recordingEntered;
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await recordingEntered.future;
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      platform.recordingStartGate = null;
      final second = flow.start();
      platform.startError = const VoicePlatformException('voice-recorder-busy');
      recordingGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(await second, VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(flow.reason, VoiceReason.none);
      expect(platform.abortCount, 1);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      flow.dispose();
    });

    test('云端同意检查迟到（未同意）：不覆盖轮2、不弹同意框', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'deepseek-cloud'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final consentGate = Completer<bool>();
      final prefs = GatedConsentPrefs(consentGate.future);
      final flow = makeFlow(platform, host, prefs: prefs);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start(); // 轮1 卡在「首次告知」读取
      await prefs.entered.future;
      expect(flow.phase, VoiceUiPhase.starting);
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      expect(await flow.start(), VoiceStartOutcome.started); // 轮2：用户已同意
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);

      consentGate.complete(false); // 轮1 的检查迟到且为「未同意」
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(flow.reason, VoiceReason.none);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(host.bodies.last['providerId'], 'deepseek-cloud');
      flow.dispose();
    });

    test('c) interrupt 等待原生取消期间新一轮起步：返回后不覆盖新一轮', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      // 轮1「原生已开麦、但 reply 还没回到 Dart」：此时会话已归轮1，phase 仍是 starting。
      final replyGate = Completer<void>();
      final replyEntered = Completer<void>();
      final abortGate = Completer<void>();
      platform.recordingReplyGate = replyGate;
      platform.recordingReplyEntered = replyEntered;
      platform.abortGate = abortGate;
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await replyEntered.future;
      // 旧实现不会把会话 id 传给原生（这里先不断言，避免把行为红点掩盖成 null 断言）。
      final firstSessionId = platform.recordingSessionId;

      // interrupt 的 abort 命中轮1 会话，但被闸门挂住。
      final interrupting = flow.interrupt();
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.abortCount, 1);
      expect(platform.abortSessionIds.single, firstSessionId);

      final second = flow.start(); // 轮2：等轮1 原生 reply settle 后才占用原生
      replyGate.complete(); // 轮1 stale 清理 → 释放闸门
      expect(await second, VoiceStartOutcome.started);
      expect(await first, VoiceStartOutcome.abortedByBackground);
      // 旧实现：轮1 的 stale 清理在这里把轮2 置 idle 并 cancel 它的 controller（复审 P1）。
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);

      abortGate.complete(); // 放开 interrupt 还在等的 abort
      await interrupting;
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      expect(platform.abortCount, 2);
      expect(platform.abortSessionIds.last, firstSessionId);
      expect(firstSessionId, isNotNull);

      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.recordingActive, false);
      flow.dispose();
    });

    test('d) 轮1 stale 返回后轮2 录音中切后台：等待决定、无重叠采集', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      // 阻塞点必须在 init 之后设置：init 自身也要刷新 catalog。
      final catalogGate = Completer<void>();
      final catalogEntered = Completer<void>();
      host.catalogGate = catalogGate;
      host.catalogEntered = catalogEntered;

      final first = flow.start();
      await catalogEntered.future;
      await flow.handleAppLifecycle(false);
      await flow.handleAppLifecycle(true);

      host.catalogGate = null;
      expect(await flow.start(), VoiceStartOutcome.started);
      catalogGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(flow.phase, VoiceUiPhase.recording);

      await flow.handleAppLifecycle(false);
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(flow.isRecording, false);
      expect(platform.recordingActive, false); // 采集已停，不是「idle 但还在采」
      expect(flow.hasRetainedClip, true);
      expect(host.paths, isNot(contains('/m/api/voice/transcribe'))); // 不自动上传
      expectNoHiddenCapture(platform, flow);
      flow.dispose();
    });

    test('系统方式：轮1 原生识别启动迟到 → 只取消轮1，轮2 能 stop 拿到结果', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      final systemGate = Completer<void>();
      final systemEntered = Completer<void>();
      platform.systemStartGate = systemGate;
      platform.systemStartEntered = systemEntered;
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      final first = flow.start();
      await systemEntered.future;
      expect(platform.calls, contains('startSystemRecognition:120'));
      await flow.handleAppLifecycle(false);
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.cancelSystemCount, 1);
      await flow.handleAppLifecycle(true);

      platform.systemStartGate = null;
      final second = flow.start();
      systemGate.complete();
      expect(await first, VoiceStartOutcome.abortedByBackground);
      expect(await second, VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.systemActive, true);
      expect(platform.cancelSystemCount, 2);

      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      platform.emit(const VoiceNativeEvent('final', text: '轮2 系统结果'));
      await stopping;
      expect(transcripts.single.text, '轮2 系统结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(host.paths.where((p) => p.contains('/voice/transcribe')), isEmpty);
      flow.dispose();
    });

    test('原生启动抛错后原生闸门仍被释放：下一轮能正常启动', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform()
        ..startError = const VoicePlatformException('voice-recorder-busy');
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      expect(await flow.start(), VoiceStartOutcome.failed);
      expect(flow.phase, VoiceUiPhase.idle);

      // 闸门在 finally 里释放：不能把后续 start 永远卡在 starting。
      expect(await flow.start(), VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      await flow.stop();
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('对照：正常单轮 start→stop 不受影响', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(platform.recordingActive, false);
      expect(platform.abortCount, 0);
      flow.dispose();
    });
  });

  // 并发 P1-2：附加式原生会话 id —— 迟到事件不误伤新一轮，跨 VoiceFlow 实例不互相停。
  group('并发 P1-2：原生会话 id（迟到事件 / 跨实例）', () {
    // 未显式设置的用例走系统方式（ 后默认云端，这里显式钉住被测路径）。
    setUp(() => SharedPreferences.setMockInitialValues({'voice_method': 'system'}));

    test('迟到 autoStopped（旧 sessionId）不停止、不转写新一轮', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);

      // 与本实例无关的会话（旧轮次/另一个 ChatScreen）的 autoStopped：必须丢弃——
      // 否则新一轮会被提前结束并自动转写。
      platform.emit(const VoiceNativeEvent(
        'autoStopped',
        reason: 'maxDuration',
        sessionId: 'other-instance:99',
      ));
      // 等一次原生事件投递：EventChannel 回调经异步投递，0 延迟不足以让
      // autoStopped→stop→stopRecording→转写 整条链路跑完（旧实现会漏掉红点）。
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(flow.phase, VoiceUiPhase.recording);
      expect(platform.calls, isNot(contains('stopRecording')));
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      expect(transcripts, isEmpty);

      // 本实现必须把会话 id 透传给原生；本轮的 autoStopped 仍然生效（过滤不是全丢）。
      final live = platform.recordingSessionId!;
      expect(live, contains(':'));
      platform.emit(VoiceNativeEvent(
        'autoStopped',
        reason: 'maxDuration',
        sessionId: live,
      ));
      // 等一次原生事件投递（同上：0 延迟不足以走完自动停止→转写链路）。
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('迟到 final/error（旧 sessionId）不完成新一轮的系统识别', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);
      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      expect(flow.phase, VoiceUiPhase.recognizing);

      // 无关会话的 final/error 不得完成本轮的系统 completer（旧实现会用旧结果收尾）。
      platform.emit(const VoiceNativeEvent(
        'final',
        text: '旧会话结果',
        sessionId: 'other-instance:99',
      ));
      platform.emit(const VoiceNativeEvent(
        'error',
        reason: 'no-match',
        sessionId: 'other-instance:99',
      ));
      // 等一次原生事件投递（旧实现会在这里用旧 final 收尾，故不能 0 延迟就断言）。
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(flow.phase, VoiceUiPhase.recognizing);
      expect(transcripts, isEmpty);

      final live = platform.systemSessionId!;
      expect(live, contains(':'));
      platform.emit(VoiceNativeEvent('final', text: '本轮结果', sessionId: live));
      await stopping;
      expect(transcripts.single.text, '本轮结果');
      expect(flow.phase, VoiceUiPhase.idle);
      expect(host.paths.where((p) => p.contains('/voice/transcribe')), isEmpty);
      flow.dispose();
    });

    test('兼容：无 sessionId 的事件（旧原生）仍被接受', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);
      final stopping = flow.stop();
      await Future<void>.delayed(Duration.zero);
      // 旧原生不带 sessionId：按原语义接受。
      platform.emit(const VoiceNativeEvent('final', text: '旧原生结果'));
      await stopping;
      expect(transcripts.single.text, '旧原生结果');
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('会话 id 归属：start 与 abort 带同一个 id', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();

      expect(await flow.start(), VoiceStartOutcome.started);
      final started = platform.recordingSessionIds.single;
      expect(started, isNotNull);
      await flow.cancel();
      expect(platform.abortSessionIds.single, started);
      expect(platform.cancelSystemSessionIds.single, started);
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('跨实例：B 从未持有会话 → B.dispose() 不停 A 的录音', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final a = makeFlow(platform, FakeHostBackend());
      final b = makeFlow(platform, FakeHostBackend());
      await a.init();
      await b.init();
      final transcripts = <VoiceTranscript>[];
      a.onTranscript = transcripts.add;

      expect(await a.start(), VoiceStartOutcome.started);
      final abortsBefore = platform.abortCount;

      // fork 出来的新页面：从未采音就返回并 dispose，不得发全局 abort/cancel。
      b.dispose();
      // 等一次原生调用投递：dispose 里的 abort 是 unawaited 异步发送。
      await Future<void>.delayed(const Duration(milliseconds: 30));
      // 旧实现会在这里发全局 abort，把 A 的采集停掉（隐私/可用性 P1）。
      expect(platform.abortCount, abortsBefore);
      expect(platform.cancelSystemCount, 0);
      expect(platform.recordingActive, true);
      expect(a.phase, VoiceUiPhase.recording);
      final live = platform.recordingSessionId!;
      expect(live, contains(':'));

      await a.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(a.phase, VoiceUiPhase.idle);
      a.dispose();
    });

    test('跨实例：A 的旧 start 迟到 + A.dispose 只带自己的 id，不停 B', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final a = makeFlow(platform, FakeHostBackend());
      final b = makeFlow(platform, FakeHostBackend());
      await a.init();
      await b.init();
      final transcripts = <VoiceTranscript>[];
      b.onTranscript = transcripts.add;

      // A 的原生启动被挂住（会话归属已记在 A 上，但原生还没真正开麦）。
      final aStartGate = Completer<void>();
      final aStartEntered = Completer<void>();
      platform.recordingStartGate = aStartGate;
      platform.recordingStartEntered = aStartEntered;
      final aStarting = a.start();
      await aStartEntered.future;
      final aSessionId = platform.recordingSessionIds.last;

      // B 开始录音（原生全局会话 = B）。
      platform.recordingStartGate = null;
      expect(await b.start(), VoiceStartOutcome.started);
      expect(platform.recordingActive, true);

      // A 的 dispose 只带 A 的 id：原生不匹配 → no-op，B 不受影响。
      a.dispose();
      // 等一次原生调用投递：dispose 里的 abort 是 unawaited 异步发送。
      await Future<void>.delayed(const Duration(milliseconds: 30));
      // 旧实现会在这里发无参全局 abort，把 B 的采集停掉。
      expect(platform.recordingActive, true);
      expect(b.phase, VoiceUiPhase.recording);
      expect(aSessionId, isNotNull);
      expect(platform.abortSessionIds.last, aSessionId);
      final bSessionId = platform.recordingSessionId;
      expect(bSessionId, isNotNull);
      expect(bSessionId, isNot(aSessionId));

      // A 的旧 start 迟到返回（原生 busy）：只清理 A 自己。
      aStartGate.complete();
      expect(await aStarting, VoiceStartOutcome.abortedByBackground);
      expect(b.phase, VoiceUiPhase.recording);
      expect(platform.recordingActive, true);
      expect(platform.recordingSessionId, bSessionId);

      await b.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(b.phase, VoiceUiPhase.idle);
      b.dispose();
    });
  });

  // 并发 P1-3：stop/系统 stop 的会话归属 —— 迟到 stop 不得取走/停掉别人的音频。
  group('并发 P1-3：stop 的会话归属（跨实例串音）', () {
    setUp(() => SharedPreferences.setMockInitialValues({'voice_method': 'system'}));

    test('a) A 触顶事件迟到 + B 起录：A 的 stop 不取 B 缓冲、不转写', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final hostA = FakeHostBackend();
      final hostB = FakeHostBackend();
      final a = makeFlow(platform, hostA);
      final b = makeFlow(platform, hostB);
      await a.init();
      await b.init();
      final aTranscripts = <VoiceTranscript>[];
      final bTranscripts = <VoiceTranscript>[];
      a.onTranscript = aTranscripts.add;
      b.onTranscript = bTranscripts.add;

      expect(await a.start(), VoiceStartOutcome.started);
      final aSessionId = platform.recordingSessionId;
      // A 触顶：原生先 emit（mainHandler 排队），再停采、清 active 会话。
      platform.nativeAutoStop();
      expect(platform.recordingActive, false);

      // B 占用音频（原生只拒 recording=true，此时已停）。
      expect(await b.start(), VoiceStartOutcome.started);
      final bSessionId = platform.recordingSessionId;

      platform.flushQueuedEvents(); // A 的 autoStopped 这才送达
      // 等一次原生事件投递：EventChannel 回调异步投递，0 延迟走不完 stop 链路。
      await Future<void>.delayed(const Duration(milliseconds: 30));

      // A 拿不到任何音频：不转写、不上传、不发送。
      expect(aTranscripts, isEmpty);
      expect(
        hostA.paths.where(
          (p) => p.contains('/voice/transcribe') || p.contains('/api/send'),
        ),
        isEmpty,
      );
      // B 完全不受影响：仍在录、缓冲没被 A 取走。
      expect(platform.recordingActive, true);
      expect(b.phase, VoiceUiPhase.recording);
      expect(platform.recordingSessionId, bSessionId);
      // 会话 id 透传（新实现）：A/B 各自不同。
      expect(aSessionId, isNotNull);
      expect(bSessionId, isNotNull);
      expect(bSessionId, isNot(aSessionId));

      await b.stop();
      expect(bTranscripts.single.text, '宿主识别结果');
      expect(b.phase, VoiceUiPhase.idle);
      a.dispose();
      b.dispose();
    });

    test('b) 系统方式：A 的 stop 带旧 id 不停 B 识别器、不拿 B 的 final', () async {
      final platform = FakeVoicePlatform();
      final hostA = FakeHostBackend();
      final hostB = FakeHostBackend();
      final a = makeFlow(platform, hostA);
      final b = makeFlow(platform, hostB);
      // 旧实现是「每个 VoiceFlow 直接订阅原生单 sink」：让 A 最后订阅，
      // 才能真实复现「A 用 B 的 final 收尾」。
      await b.init();
      await a.init();
      final aTranscripts = <VoiceTranscript>[];
      final bTranscripts = <VoiceTranscript>[];
      a.onTranscript = aTranscripts.add;
      b.onTranscript = bTranscripts.add;

      expect(await a.start(), VoiceStartOutcome.started);
      final aSessionId = platform.systemSessionId;
      // A 的识别器已在原生侧结束（例如系统 error 已排队），B 才能起系统识别。
      platform.systemActive = false;
      platform.systemSessionId = null;
      expect(await b.start(), VoiceStartOutcome.started);
      final bSessionId = platform.systemSessionId;

      // A 带 A 的 id 停；B 同时停（新实现：A 立即 stale 失败，B 正常等结果）。
      final aStopping = a.stop();
      final bStopping = b.stop();
      await Future<void>.delayed(Duration.zero);
      platform.emit(VoiceNativeEvent('final', text: 'B 结果', sessionId: bSessionId));
      await Future<void>.delayed(const Duration(milliseconds: 30));

      // 行为断言优先：B 的识别器没被 A 停掉、A 没拿到任何结果。
      // 旧实现会把 B 的 final 当成 A 的结果（aTranscripts 非空）→ 红点。
      expect(platform.systemActive, true);
      expect(platform.systemSessionId, bSessionId);
      expect(aTranscripts, isEmpty);
      expect(platform.cancelSystemSessionIds, isEmpty);
      expect(aSessionId, isNotNull);
      expect(bSessionId, isNotNull);
      expect(bSessionId, isNot(aSessionId));

      await bStopping.timeout(const Duration(seconds: 2));
      expect(bTranscripts.single.text, 'B 结果');
      unawaited(aStopping);
      a.dispose();
      b.dispose();
    });

    test('c) 对照：本轮 id 的 stop 正常取回音频并识别', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);
      await flow.stop();
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('stop 携带本轮 id（原生据此校验缓冲归属）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      expect(await flow.start(), VoiceStartOutcome.started);
      await flow.stop();
      expect(platform.stopSessionIds.single, platform.recordingSessionIds.single);
      expect(platform.stopSessionIds.single, isNotNull);
      flow.dispose();
    });

    test('d) 迟到 clip（旧 sessionId）→ 丢弃：不转写、不保留', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);
      platform.clipSessionIdOverride = 'other-instance:99';
      await flow.stop();
      expect(transcripts, isEmpty);
      expect(host.paths.where((p) => p.contains('/voice/transcribe')), isEmpty);
      expect(flow.hasRetainedClip, false);
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });

    test('d2) 迟到 clip 经 interrupt 也不保留', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);
      platform.clipSessionIdOverride = 'other-instance:99';
      await flow.interrupt();
      expect(flow.hasRetainedClip, false);
      expect(flow.phase, VoiceUiPhase.awaitingDecision);
      expect(host.paths, isNot(contains('/m/api/voice/transcribe')));
      expect(transcripts, isEmpty);
      flow.dispose();
    });
  });

  // 并发 P1-4：应用级事件中枢 —— 原生 EventChannel 只有单个 sink，不能被实例争抢。
  group('并发 P1-4：应用级事件中枢（原生单 sink）', () {
    test('a) 两个 VoiceFlow：原生只 listen 一次，事件 fan-out 给两边', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final a = makeFlow(platform, FakeHostBackend());
      final b = makeFlow(platform, FakeHostBackend());
      await a.init();
      await b.init();
      expect(platform.nativeListenCount, 1);
      expect(platform.nativeCancelCount, 0);

      final hub = voiceEventHubFor(platform);
      final gotA = <VoiceNativeEvent>[];
      final gotB = <VoiceNativeEvent>[];
      final subA = hub.events.listen(gotA.add);
      final subB = hub.events.listen(gotB.add);
      platform.emit(const VoiceNativeEvent('level', rms: 0.4));
      await Future<void>.delayed(Duration.zero);
      expect(gotA.single.rms, 0.4);
      expect(gotB.single.rms, 0.4);
      await subA.cancel();
      await subB.cancel();
      a.dispose();
      b.dispose();
    });

    test('b) B 从未录音就 dispose：A 仍收到 interrupted（旧实现会丢）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final a = makeFlow(platform, FakeHostBackend());
      final b = makeFlow(platform, FakeHostBackend());
      await a.init();
      await b.init();
      expect(platform.nativeListenCount, 1);

      expect(await a.start(), VoiceStartOutcome.started);
      final aSessionId = platform.recordingSessionId!;
      // fork 出的 B 页从未采音就返回并 dispose。
      b.dispose();
      expect(platform.nativeCancelCount, 0); // 不触发原生 onCancel
      expect(platform.recordingSessionId, aSessionId);

      platform.emit(VoiceNativeEvent(
        'interrupted',
        cause: 'audio-focus',
        sessionId: aSessionId,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(a.phase, VoiceUiPhase.awaitingDecision);
      expect(platform.recordingActive, false);
      a.dispose();
    });

    test('c) 竞争：A/B 依次 init，原生 onListen 只发生 1 次', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final a = makeFlow(platform, FakeHostBackend());
      final b = makeFlow(platform, FakeHostBackend());
      final c = makeFlow(platform, FakeHostBackend());
      await a.init();
      expect(platform.nativeListenCount, 1);
      await b.init();
      expect(platform.nativeListenCount, 1);
      b.dispose();
      await c.init();
      expect(platform.nativeListenCount, 1);
      expect(platform.nativeCancelCount, 0);
      a.dispose();
      c.dispose();
    });

    test('d) 对照：单实例仍能收到本轮的 autoStopped 并识别', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend();
      final flow = makeFlow(platform, host);
      await flow.init();
      final transcripts = <VoiceTranscript>[];
      flow.onTranscript = transcripts.add;

      expect(await flow.start(), VoiceStartOutcome.started);
      // 对照用例不依赖新实现的 id 透传：旧原生不带 id 也必须能收到事件。
      platform.emit(VoiceNativeEvent(
        'autoStopped',
        sessionId: platform.recordingSessionId,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(transcripts.single.text, '宿主识别结果');
      expect(flow.phase, VoiceUiPhase.idle);
      flow.dispose();
    });
  });

  // fake 忠实性 & hub 不变量：证明 fake 真的能复现「原生单 sink」危害。
  group('事件通道 fake 忠实性 / hub 不变量', () {
    test('负面对照：绕过 hub 的两条原始订阅，取消任一条都会顶掉 sink', () async {
      final platform = FakeVoicePlatform();
      final got1 = <VoiceNativeEvent>[];
      final got2 = <VoiceNativeEvent>[];
      // 旧实现就是「每个 VoiceFlow 各自直接订阅平台缝」——这里在 fake 上复现它。
      final sub1 = platform.events.listen(got1.add);
      final sub2 = platform.events.listen(got2.add);
      expect(platform.nativeListenCount, 2);

      platform.emit(const VoiceNativeEvent('level', rms: 0.2));
      await Future<void>.delayed(Duration.zero);
      expect(got1, isEmpty); // 新 listen 覆盖了第一个 sink
      expect(got2.single.rms, 0.2);

      await sub1.cancel(); // 原生 onCancel 无条件置 null
      platform.emit(const VoiceNativeEvent('level', rms: 0.3));
      await Future<void>.delayed(Duration.zero);
      expect(got1, isEmpty);
      expect(got2.length, 1); // 第二个订阅也收不到 → 复现原生危害
      await sub2.cancel();
    });

    test('hub 不变量：多 VoiceFlow 只 listen 1 次，dispose 不触发 onCancel，A 持续收事件', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final a = makeFlow(platform, FakeHostBackend());
      final b = makeFlow(platform, FakeHostBackend());
      final c = makeFlow(platform, FakeHostBackend());
      await a.init();
      await b.init();
      await c.init();
      expect(platform.nativeListenCount, 1);
      expect(platform.nativeCancelCount, 0);

      // 两个页面级 VoiceFlow 销毁（从未采音），不触发原生 onCancel。
      b.dispose();
      c.dispose();
      expect(platform.nativeCancelCount, 0);

      final transcripts = <VoiceTranscript>[];
      a.onTranscript = transcripts.add;
      // autoStopped 仍能送达 A。
      expect(await a.start(), VoiceStartOutcome.started);
      final firstSid = platform.recordingSessionId!;
      platform.emit(VoiceNativeEvent('autoStopped', sessionId: firstSid));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(transcripts.single.text, '宿主识别结果');
      expect(a.phase, VoiceUiPhase.idle);

      // interrupted 也仍能送达 A。
      expect(await a.start(), VoiceStartOutcome.started);
      final secondSid = platform.recordingSessionId!;
      platform.emit(VoiceNativeEvent(
        'interrupted',
        cause: 'audio-focus',
        sessionId: secondSid,
      ));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      expect(a.phase, VoiceUiPhase.awaitingDecision);
      expect(platform.nativeCancelCount, 0);
      a.dispose();
    });
  });

  group('catalog 失败退避', () {
    int catalogCalls(FakeHostBackend host) =>
        host.paths.where((p) => p.endsWith('/voice/catalog')).length;

    test('不可用时窗口内不重复请求；到点/手动 force 才重试', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..catalogError = true;
      var now = DateTime(2026, 12, 3, 12, 0, 0);
      final flow = VoiceFlow(
        api: host.api(),
        platform: platform,
        pollInterval: const Duration(milliseconds: 5),
        catalogRetryInterval: const Duration(seconds: 30),
        clock: () => now,
      );
      await flow.init();
      expect(catalogCalls(host), 1, reason: '进入会话/设置拉一次');
      expect(flow.capabilities.supported, isFalse);

      // 自动刷新（如每次点麦克风前的 catalog 刷新）在退避窗口内不得重复请求。
      await flow.refreshCatalog();
      await flow.refreshCatalog();
      expect(catalogCalls(host), 1);
      expect(flow.catalogBackoffActive, isTrue);

      now = now.add(const Duration(seconds: 29));
      await flow.refreshCatalog();
      expect(catalogCalls(host), 1, reason: '窗口未到不重试');

      now = now.add(const Duration(seconds: 1));
      await flow.refreshCatalog();
      expect(catalogCalls(host), 2, reason: '窗口到期自动重试一次');

      // 手动刷新（设置页「刷新状态」/进入设置）无视退避窗口，立即现取。
      now = now.add(const Duration(seconds: 1));
      await flow.refreshCatalog(force: true);
      expect(catalogCalls(host), 3);
      flow.dispose();
    });

    test('恢复后清除退避；再次失败立即重试（不残留旧窗口）', () async {
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..catalogError = true;
      var now = DateTime(2026, 12, 3, 12, 0, 0);
      final flow = VoiceFlow(
        api: host.api(),
        platform: platform,
        catalogRetryInterval: const Duration(seconds: 30),
        clock: () => now,
      );
      await flow.init();
      expect(flow.capabilities.supported, isFalse);

      host.catalogError = false;
      now = now.add(const Duration(seconds: 31));
      await flow.refreshCatalog();
      expect(flow.capabilities.supported, isTrue);
      expect(flow.catalogBackoffActive, isFalse);

      host.catalogError = true;
      await flow.refreshCatalog();
      expect(catalogCalls(host), 3, reason: '恢复后再次失败要立即现取');
      expect(flow.capabilities.supported, isFalse);
      flow.dispose();
    });

    test('退避窗口内点麦克风不再发 catalog 请求，直接如实报不可用', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()..catalogError = true;
      var now = DateTime(2026, 12, 3, 12, 0, 0);
      final flow = VoiceFlow(
        api: host.api(),
        platform: platform,
        catalogRetryInterval: const Duration(seconds: 30),
        clock: () => now,
      );
      await flow.init();
      expect(catalogCalls(host), 1);

      final outcome = await flow.start();
      expect(outcome, VoiceStartOutcome.unavailable);
      expect(catalogCalls(host), 1, reason: '退避窗口内不得再次请求 catalog');
      expect(platform.calls, isNot(contains('startRecording:120')));
      flow.dispose();
    });

    test('只有云端可用（host-local 显式不可用）→ 云端可开录、本地如实不可用', () async {
      SharedPreferences.setMockInitialValues({
        'voice_method': 'deepseek-cloud',
        'voice_cloud_consent_v1': true,
      });
      final platform = FakeVoicePlatform();
      final host = FakeHostBackend()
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
              'name': 'SenseVoice',
              'location': 'host-local',
              'preparation': '',
              'available': false,
              'reason': 'speech-service-missing',
            },
          ],
        };
      final flow = VoiceFlow(
        api: host.api(),
        platform: platform,
        pollInterval: const Duration(milliseconds: 5),
      );
      await flow.init();
      expect(flow.capsFor(VoiceMethod.hostLocal), VoiceAvailability.unavailable);
      expect(flow.capsFor(VoiceMethod.deepSeekCloud), VoiceAvailability.available);

      expect(await flow.start(), VoiceStartOutcome.started);
      expect(platform.calls, contains('startRecording:120'));
      flow.dispose();
    });
  });
}
