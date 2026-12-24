// 原生通道封装单测（MethodChannel 命令映射 / EventChannel 事件解析）。
//
// 只验证 Dart 侧封装与稳定码，不代表真机行为（权限弹窗、AudioRecord、SpeechRecognizer
// 均需真机验收，见契约）。
import 'dart:async';

import 'package:dsh_mobile_app/voice_native.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const channel = MethodChannel('dsh/voice');
  const eventChannel = MethodChannel('dsh/voice_events');
  final messenger =
      TestWidgetsFlutterBinding.instance.defaultBinaryMessenger;
  final platform = const MethodChannelVoicePlatform();

  tearDown(() {
    messenger.setMockMethodCallHandler(channel, null);
    messenger.setMockMethodCallHandler(eventChannel, null);
  });

  group('命令映射（Dart → 原生）', () {
    test('capability → VoiceNativeCapability（含 sdkInt/授权态）', () async {
      messenger.setMockMethodCallHandler(channel, (call) async {
        expect(call.method, 'capability');
        return {
          'platformAvailable': true,
          'recognizerServiceAvailable': true,
          'onDeviceAvailable': false,
          'microphoneGranted': true,
          'sdkInt': 34,
        };
      });
      final cap = await platform.capability();
      expect(cap.platformAvailable, true);
      expect(cap.recognizerServiceAvailable, true);
      expect(cap.onDeviceAvailable, false);
      expect(cap.microphoneGranted, true);
      expect(cap.sdkInt, 34);
      final system = cap.toSystemCapability();
      expect(system.platformAvailable, true);
      expect(system.microphoneGranted, true);
      expect(system.recognizerServiceAvailable, true);
    });

    test('capability 通道缺失 → fail-closed（不猜能力）', () async {
      final cap = await platform.capability();
      expect(cap.platformAvailable, false);
      expect(cap.toSystemCapability().availability, isNotNull);
    });

    test('requestPermission 三态映射；未知值当 denied', () async {
      for (final pair in {
        'granted': VoicePermission.granted,
        'denied': VoicePermission.denied,
        'permanentlyDenied': VoicePermission.permanentlyDenied,
        'wat': VoicePermission.denied,
      }.entries) {
        messenger.setMockMethodCallHandler(
          channel,
          (call) async => pair.key,
        );
        expect(await platform.requestPermission(), pair.value);
      }
    });

    test('startRecording 传 16k/单声道/maxSeconds', () async {
      Map<Object?, Object?>? args;
      messenger.setMockMethodCallHandler(channel, (call) async {
        args = call.arguments as Map<Object?, Object?>?;
        return {'started': true};
      });
      await platform.startRecording(maxSeconds: 90);
      expect(args!['sampleRate'], 16000);
      expect(args!['channels'], 1);
      expect(args!['maxSeconds'], 90);
    });

    test('stopRecording 只回裸 PCM16LE + 元数据（无 WAV 头）', () async {
      final pcm = Uint8List.fromList(List<int>.filled(3200, 3));
      messenger.setMockMethodCallHandler(channel, (call) async {
        expect(call.method, 'stopRecording');
        return {
          'pcm16le': pcm,
          'sampleRate': 16000,
          'channels': 1,
          'frames': 1600,
          'durationMs': 100,
        };
      });
      final clip = await platform.stopRecording();
      expect(clip.pcm16le, pcm);
      expect(clip.sampleRate, 16000);
      expect(clip.channels, 1);
      expect(clip.frames, 1600);
      // 44 字节 WAV 头不存在：原生只给裸字节。
      expect(String.fromCharCodes(clip.pcm16le.take(4)), isNot('RIFF'));
    });

    test('原生稳定错误码原样抛出（不透传原文）', () async {
      messenger.setMockMethodCallHandler(channel, (call) async {
        throw PlatformException(code: 'voice-recorder-busy', message: 'secret path');
      });
      await expectLater(
        platform.startRecording(),
        throwsA(
          isA<VoicePlatformException>()
              .having((e) => e.code, 'code', 'voice-recorder-busy')
              .having((e) => e.toString().contains('secret'), 'leaks', false),
        ),
      );
    });

    test('sessionId 透传（附加式）；旧调用不带 id', () async {
      final seen = <String, Object?>{};
      messenger.setMockMethodCallHandler(channel, (call) async {
        seen[call.method] = call.arguments;
        return true;
      });
      await platform.startRecording(maxSeconds: 60, sessionId: 'vf1:2');
      expect((seen['startRecording'] as Map)['sessionId'], 'vf1:2');
      await platform.startSystemRecognition(
        languageTag: 'zh-CN',
        sessionId: 'vf1:3',
      );
      expect((seen['startSystemRecognition'] as Map)['sessionId'], 'vf1:3');
      await platform.abortRecording(sessionId: 'vf1:2');
      expect((seen['abortRecording'] as Map)['sessionId'], 'vf1:2');
      await platform.cancelSystemRecognition(sessionId: 'vf1:3');
      expect((seen['cancelSystemRecognition'] as Map)['sessionId'], 'vf1:3');
      // 旧调用（无 id）保持原报文，不引入 sessionId 字段。
      await platform.abortRecording();
      expect(seen['abortRecording'], isNull);
    });

    test('stopRecording/stopSystemRecognition 的 stale 标记 → 稳定异常', () async {
      messenger.setMockMethodCallHandler(channel, (call) async {
        if (call.method == 'stopRecording' || call.method == 'stopSystemRecognition') {
          return {'stale': true};
        }
        return true;
      });
      await expectLater(
        platform.stopRecording(sessionId: 'vf1:1'),
        throwsA(isA<VoicePlatformException>()
            .having((e) => e.code, 'code', 'voice-stale-session')),
      );
      await expectLater(
        platform.stopSystemRecognition(sessionId: 'vf1:1'),
        throwsA(isA<VoicePlatformException>()
            .having((e) => e.code, 'code', 'voice-stale-session')),
      );
    });

    test('stopRecording 透传 sessionId 并带回缓冲归属', () async {
      final seen = <String, Object?>{};
      messenger.setMockMethodCallHandler(channel, (call) async {
        seen[call.method] = call.arguments;
        return {
          'pcm16le': Uint8List.fromList(List<int>.filled(32, 1)),
          'sampleRate': 16000,
          'channels': 1,
          'frames': 16,
          'durationMs': 1,
          'sessionId': 'vf1:1',
        };
      });
      final clip = await platform.stopRecording(sessionId: 'vf1:1');
      expect((seen['stopRecording'] as Map)['sessionId'], 'vf1:1');
      expect(clip.sessionId, 'vf1:1');
      await platform.stopRecording();
      expect(seen['stopRecording'], isNull); // 旧调用报文不变
    });

    test('系统识别命令：start/stop/cancel 都走同一通道', () async {
      final calls = <String>[];
      messenger.setMockMethodCallHandler(channel, (call) async {
        calls.add(call.method);
        return true;
      });
      await platform.startSystemRecognition(
        languageTag: 'zh-CN',
        maxSeconds: 120,
      );
      await platform.stopSystemRecognition();
      await platform.cancelSystemRecognition();
      expect(calls, [
        'startSystemRecognition',
        'stopSystemRecognition',
        'cancelSystemRecognition',
      ]);
    });
  });

  group('事件解析（原生 → Dart）', () {
    test('VoiceNativeEvent.fromMap 只认稳定字段', () {
      expect(VoiceNativeEvent.fromMap(null), isNull);
      expect(VoiceNativeEvent.fromMap({'rms': 0.3}), isNull);
      final level = VoiceNativeEvent.fromMap({'type': 'level', 'rms': 0.25})!;
      expect(level.type, 'level');
      expect(level.rms, 0.25);
      final interrupted = VoiceNativeEvent.fromMap({
        'type': 'interrupted',
        'cause': 'audio-focus',
      })!;
      expect(interrupted.cause, 'audio-focus');
      final withSession = VoiceNativeEvent.fromMap({
        'type': 'final',
        'text': 'x',
        'sessionId': 'vf1:2',
      })!;
      expect(withSession.sessionId, 'vf1:2');
      final error = VoiceNativeEvent.fromMap({
        'type': 'error',
        'code': 'no-match',
      })!;
      expect(error.reason, 'no-match');
      expect(error.errorCode, isNull);
      final finalResult = VoiceNativeEvent.fromMap({
        'type': 'final',
        'text': '识别文字',
      })!;
      expect(finalResult.text, '识别文字');
    });

    test('EventChannel 事件能解析成 VoiceNativeEvent 流', () async {
      messenger.setMockMethodCallHandler(eventChannel, (call) async => null);
      final events = <VoiceNativeEvent>[];
      final sub = platform.events.listen(events.add);
      await Future<void>.delayed(Duration.zero);
      const codec = StandardMethodCodec();
      await messenger.handlePlatformMessage(
        'dsh/voice_events',
        codec.encodeSuccessEnvelope({'type': 'final', 'text': '你好'}),
        (_) {},
      );
      await Future<void>.delayed(Duration.zero);
      expect(events.map((e) => e.type), contains('final'));
      expect(events.firstWhere((e) => e.type == 'final').text, '你好');
      await sub.cancel();
    });
  });

  group('应用级事件中枢（原生单 sink）', () {
    test('多个订阅者只建立一次上游订阅；订阅者取消不关闭上游', () async {
      var listens = 0;
      final upstream = StreamController<VoiceNativeEvent>.broadcast(
        onListen: () => listens++,
      );
      final hub = VoiceNativeEventHub(source: upstream.stream);
      final gotA = <VoiceNativeEvent>[];
      final gotB = <VoiceNativeEvent>[];
      final subA = hub.events.listen(gotA.add);
      final subB = hub.events.listen(gotB.add);
      expect(listens, 1); // 两个订阅者共享一次原生订阅

      upstream.add(const VoiceNativeEvent('level', rms: 0.3));
      await Future<void>.delayed(Duration.zero);
      expect(gotA.single.rms, 0.3);
      expect(gotB.single.rms, 0.3);

      await subB.cancel(); // 一个订阅者离开不影响另一个
      upstream.add(const VoiceNativeEvent('final', text: 'x'));
      await Future<void>.delayed(Duration.zero);
      expect(gotA.length, 2);
      expect(gotB.length, 1);
      expect(upstream.hasListener, true); // hub 常驻，不触发原生 onCancel

      await subA.cancel();
      expect(upstream.hasListener, true);
      await hub.close();
      await upstream.close();
    });
  });
}
