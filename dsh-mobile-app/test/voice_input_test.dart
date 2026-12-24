// 语音输入领域层单测——草稿插入、状态机、WAV 契约、能力 fail-closed、凭据隔离。
import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:dsh_mobile_app/voice_input.dart';

/// 假识别器：记录每次调用的方式与音频长度；可设定失败次数。
/// 放在文件顶层——Dart 不允许在 group 闭包里声明局部 class。
class FakeRecognizer implements VoiceRecognizer {
  final List<VoiceMethod> calls = [];
  final List<int> audioLengths = [];
  int failTimes;

  FakeRecognizer({this.failTimes = 0});

  @override
  Future<VoiceTranscript> recognize(
    VoiceMethod method,
    List<int> wav, {
    String? language,
  }) async {
    calls.add(method);
    audioLengths.add(wav.length);
    if (failTimes > 0) {
      failTimes--;
      throw StateError('simulated failure');
    }
    return VoiceTranscript(text: '识别文字', audioSeconds: 0.2);
  }
}

/// 可控识别器：返回一个由测试决定何时完成的 Future（验证迟到成功被丢弃）。
class ControlledRecognizer implements VoiceRecognizer {
  final List<VoiceMethod> calls = [];
  Completer<VoiceTranscript>? pending;

  @override
  Future<VoiceTranscript> recognize(
    VoiceMethod method,
    List<int> wav, {
    String? language,
  }) {
    calls.add(method);
    pending = Completer<VoiceTranscript>();
    return pending!.future;
  }

  void complete(VoiceTranscript transcript) => pending!.complete(transcript);
}

/// 抛稳定 reason 的识别器（验证宿主错误码 → VoiceReason 透传）。
class ReasonRecognizer implements VoiceRecognizer {
  final VoiceReason reason;

  const ReasonRecognizer(this.reason);

  @override
  Future<VoiceTranscript> recognize(
    VoiceMethod method,
    List<int> wav, {
    String? language,
  }) async {
    throw VoiceRecognizerFailure(reason);
  }
}

void main() {
  group('草稿插入（录音结束后统一显示，保留其余草稿，不发送）', () {
    test('光标在末尾：追加识别文字', () {
      final r = applyTranscriptToDraft(
        draft: '你好',
        selectionStart: 2,
        selectionEnd: 2,
        transcript: '世界',
      );
      expect(r.text, '你好世界');
      expect(r.cursor, 4);
      expect(r.insertedLength, 2);
    });

    test('有选区：替换选区，保留选区前后', () {
      final r = applyTranscriptToDraft(
        draft: 'abcXYZdef',
        selectionStart: 3,
        selectionEnd: 6,
        transcript: '语音',
      );
      expect(r.text, 'abc语音def');
      expect(r.cursor, 5);
    });

    test('光标在中间：不覆盖后方内容', () {
      final r = applyTranscriptToDraft(
        draft: 'abcdef',
        selectionStart: 3,
        selectionEnd: 3,
        transcript: 'XX',
      );
      expect(r.text, 'abcXXdef');
      expect(r.cursor, 5);
    });

    test('空草稿 + 空识别：什么都不改（调用方据此不提示）', () {
      final r = applyTranscriptToDraft(
        draft: '',
        selectionStart: 0,
        selectionEnd: 0,
        transcript: '',
      );
      expect(r.text, '');
      expect(r.cursor, 0);
      expect(r.insertedLength, 0);
    });

    test('越界光标被夹紧，不抛异常', () {
      final r = applyTranscriptToDraft(
        draft: 'hi',
        selectionStart: 99,
        selectionEnd: 100,
        transcript: '!',
      );
      expect(r.text, 'hi!');
      expect(r.cursor, 3);
    });
  });

  group('会话状态机（失败不丢草稿、不自动切换、后台不上传）', () {
    test('正常流程 idle→recording→recognizing→idle', () {
      final s = VoiceSession();
      expect(s.phase, VoiceSessionPhase.idle);
      expect(s.start(), true);
      expect(s.phase, VoiceSessionPhase.recording);
      expect(s.stop(), true);
      expect(s.phase, VoiceSessionPhase.recognizing);
      s.succeed();
      expect(s.phase, VoiceSessionPhase.idle);
      expect(s.reason, VoiceReason.none);
    });

    test('后台中断停录并等待用户决定，不自动识别', () {
      final s = VoiceSession();
      s.start();
      expect(s.interrupt(), true);
      expect(s.phase, VoiceSessionPhase.awaitingDecision);
      expect(s.reason, VoiceReason.backgrounded);
      // 未调用 stop()，不进入 recognizing。
      expect(s.phase != VoiceSessionPhase.recognizing, true);
      expect(s.discard(), true);
      expect(s.phase, VoiceSessionPhase.idle);
    });

    test('识别失败按配置保留段落供重试/丢弃，不自动切换服务', () {
      final s = VoiceSession(retainFailedClip: true);
      s.start();
      s.stop();
      final before = s.method;
      expect(s.fail(VoiceReason.recognitionFailed), true);
      expect(s.phase, VoiceSessionPhase.awaitingDecision);
      // 失败不得自动切换识别方式。
      expect(s.method, before);
      expect(s.retry(), true);
      expect(s.phase, VoiceSessionPhase.recognizing);
    });

    test('不保留失败段落时回到 idle', () {
      final s = VoiceSession(retainFailedClip: false);
      s.start();
      s.stop();
      s.fail(VoiceReason.recognitionFailed);
      expect(s.phase, VoiceSessionPhase.idle);
      expect(s.retry(), false);
    });

    test('识别中/保留段落时禁止切换方式（避免音频送到未确认服务）', () {
      final s = VoiceSession();
      s.start();
      expect(s.selectMethod(VoiceMethod.deepSeekCloud), false);
      s.stop();
      expect(s.selectMethod(VoiceMethod.hostLocal), false);
      s.fail(VoiceReason.recognitionFailed);
      expect(s.selectMethod(VoiceMethod.hostLocal), false);
      s.discard();
      expect(s.selectMethod(VoiceMethod.hostLocal), true);
      expect(s.method, VoiceMethod.hostLocal);
    });

    test('重复 start/stop 不改变状态', () {
      final s = VoiceSession();
      s.start();
      expect(s.start(), false);
      s.stop();
      expect(s.stop(), false);
    });

    test('取消可从 recording/recognizing/awaitingDecision 回到 idle', () {
      for (final phase in [
        VoiceSessionPhase.recording,
        VoiceSessionPhase.recognizing,
        VoiceSessionPhase.awaitingDecision,
      ]) {
        final s = VoiceSession();
        if (phase != VoiceSessionPhase.idle) s.start();
        if (phase == VoiceSessionPhase.recognizing ||
            phase == VoiceSessionPhase.awaitingDecision) {
          s.stop();
        }
        if (phase == VoiceSessionPhase.awaitingDecision) s.interrupt();
        expect(s.cancel(), true);
        expect(s.phase, VoiceSessionPhase.idle);
      }
    });
  });

  group('WAV 规范（对齐 DSH validateWave：16kHz 单声道 PCM16）', () {
    test('构造 + 校验往返通过', () {
      final pcm = List<int>.generate(3200, (i) => i % 256); // 0.1 秒
      final wav = CanonicalWav.build(pcm);
      expect(CanonicalWav.validate(wav), closeTo(0.1, 0.001));
      expect(wav.length, 44 + 3200);
      expect(String.fromCharCodes(wav.sublist(0, 4)), 'RIFF');
      expect(String.fromCharCodes(wav.sublist(36, 40)), 'data');
    });

    test('奇数长度 PCM16 被拒绝', () {
      expect(() => CanonicalWav.build([1, 2, 3]), throwsArgumentError);
    });

    test('超过字节上限被拒绝', () {
      final pcm = List<int>.filled(200, 0);
      expect(
        () => CanonicalWav.build(pcm, maxBytes: 100),
        throwsArgumentError,
      );
    });

    test('头字段错误被拒绝（采样率/声道/位深）', () {
      final wav = CanonicalWav.build(List<int>.filled(100, 0));
      final bad = List<int>.from(wav);
      bad[24] = 0x80; // 44100 低位改成非 16000
      bad[25] = 0xBB;
      bad[26] = 0x00;
      bad[27] = 0x00;
      expect(() => CanonicalWav.validate(bad), throwsArgumentError);
    });

    test('长度字段不一致被拒绝（防止截断/拼接音频）', () {
      final wav = CanonicalWav.build(List<int>.filled(100, 0));
      final bad = List<int>.from(wav)..[40] = 99;
      expect(() => CanonicalWav.validate(bad), throwsArgumentError);
    });

    test('超过时长上限被拒绝', () {
      final wav = CanonicalWav.build(List<int>.filled(32000 * 121, 0));
      expect(
        () => CanonicalWav.validate(wav, maxDurationSeconds: 120),
        throwsArgumentError,
      );
    });
  });

  group('能力 fail-closed 与凭据隔离', () {
    test('缺投影/不支持 → 宿主方式不可用，但系统方式独立于宿主', () {
      final c = VoiceCapabilities.fromJson(null);
      final phone = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: true,
      );
      expect(c.supported, false);
      expect(c.availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.unavailable);
      expect(c.availabilityFor(VoiceMethod.deepSeekCloud),
          VoiceAvailability.unavailable);
      // 系统方式不依赖 DSH 宿主能力；宿主缺失仍可用（但未真机验证）。
      expect(c.availabilityFor(VoiceMethod.system, system: phone),
          VoiceAvailability.unverified);
      // 未传手机侧能力时 fail-closed。
      expect(c.availabilityFor(VoiceMethod.system),
          VoiceAvailability.unavailable);
    });

    test('手机侧：平台不支持/拒权/无服务 → 各自 fail-closed 语义', () {
      const platformMissing = VoiceSystemCapability(platformAvailable: false);
      const denied = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: false,
        recognizerServiceAvailable: true,
      );
      const noService = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: false,
      );
      expect(platformMissing.availability, VoiceAvailability.unavailable);
      expect(denied.availability, VoiceAvailability.unverified);
      expect(noService.availability, VoiceAvailability.unverified);
      // 即便权限与服务齐全，同段重试未真机验证，不能标 available。
      const ready = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: true,
      );
      expect(ready.availability, VoiceAvailability.unverified);
    });

    test('supported:false 即使带 provider 也不算可用', () {
      final c = VoiceCapabilities.fromJson({
        'supported': false,
        'reason': 'service-missing',
        'providers': [
          {'id': 'sensevoice-local', 'name': 'x', 'location': 'host-local'}
        ],
      });
      expect(c.availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.unavailable);
      expect(c.reason, 'service-missing');
    });

    test('本地 provider 存在才报可用；不存在不自动切换', () {
      final c = VoiceCapabilities.fromJson({
        'supported': true,
        'providers': [
          {
            'id': 'sensevoice-local',
            'name': 'SenseVoice',
            'location': 'host-local',
            'languages': ['auto', 'zh'],
            'preparation': {'phase': 'ready'}
          }
        ],
      });
      expect(c.availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.available);
      expect(c.availabilityFor(VoiceMethod.deepSeekCloud),
          VoiceAvailability.unavailable);
      expect(c.providers.first.preparation, 'ready');
    });

    test('系统方式即便宿主不支持也只标 unverified，不宣称已验证', () {
      final c = VoiceCapabilities.fromJson({
        'supported': true,
        'providers': [],
      });
      const phone = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: true,
      );
      expect(c.availabilityFor(VoiceMethod.system, system: phone),
          VoiceAvailability.unverified);
      expect(VoiceAvailability.unverified.isUsable, true);
    });

    test('偏好只存储方式 key，未知值 fail-closed 回 null', () {
      expect(VoicePreference.parseStored('system'), VoiceMethod.system);
      expect(VoicePreference.parseStored('host-local'), VoiceMethod.hostLocal);
      expect(VoicePreference.parseStored('deepseek-cloud'),
          VoiceMethod.deepSeekCloud);
      expect(VoicePreference.parseStored('deepseek'), null);
      expect(VoicePreference.serialize(VoiceMethod.deepSeekCloud),
          'deepseek-cloud');
    });

    test('VoiceTranscript 只含文字/时长，无音频或凭据字段', () {
      final t = VoiceTranscript(text: '你好', audioSeconds: 1.5);
      expect(t.text, '你好');
      expect(t.audioSeconds, 1.5);
      // 编译期即无 audio/token/key 字段；这里用运行时反射式检查兜底。
      expect(t.toString().contains('audioBase64'), false);
      expect(t.toString().contains('apiKey'), false);
    });
  });

  group('VoiceController（不自动切换/不后台上传/不自动发送/音频只留内存）', () {
    VoiceCapabilities hostCaps() => VoiceCapabilities.fromJson({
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
              'name': 'DeepSeek',
              'location': 'cloud',
              'preparation': 'ready',
              'configured': true,
            },
          ],
        });
    const phoneReady = VoiceSystemCapability(
      platformAvailable: true,
      microphoneGranted: true,
      recognizerServiceAvailable: true,
    );
    List<int> goodWav() => CanonicalWav.build(List<int>.filled(3200, 0));

    test('成功识别：调用选中的方式一次，清理内存段，不自动发送', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        capabilities: hostCaps(),
        system: phoneReady,
        method: VoiceMethod.hostLocal,
      );
      c.session.start();
      final result = await c.finishRecording(goodWav());
      expect(result.ok, true);
      expect(result.transcript!.text, '识别文字');
      expect(r.calls, [VoiceMethod.hostLocal]);
      expect(c.hasRetainedClip, false);
      expect(c.session.phase, VoiceSessionPhase.idle);
    });

    test('失败后重试：仍用同一方式，不自动切换到其他服务', () async {
      final r = FakeRecognizer(failTimes: 1);
      final c = VoiceController(
        recognizer: r,
        capabilities: hostCaps(),
        system: phoneReady,
        method: VoiceMethod.hostLocal,
      );
      c.session.start();
      final first = await c.finishRecording(goodWav());
      expect(first.ok, false);
      expect(first.reason, VoiceReason.recognitionFailed);
      // 失败段落保留供重试/丢弃。
      expect(c.hasRetainedClip, true);
      expect(c.session.phase, VoiceSessionPhase.awaitingDecision);

      final second = await c.retryRetained();
      expect(second.ok, true);
      expect(r.calls, [VoiceMethod.hostLocal, VoiceMethod.hostLocal]);
      expect(c.hasRetainedClip, false);
    });

    test('后台中断不触发识别；回前台由用户重试或丢弃', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        capabilities: hostCaps(),
        system: phoneReady,
      );
      c.session.start();
      c.interruptForBackground();
      // 后台绝不上送音频。
      expect(r.calls, isEmpty);
      expect(c.session.phase, VoiceSessionPhase.awaitingDecision);
      // 用户显式丢弃。
      c.discard();
      expect(r.calls, isEmpty);
      expect(c.session.phase, VoiceSessionPhase.idle);
      expect(c.hasRetainedClip, false);
    });

    test('方式不可用时直接失败，不把音频送去任何服务', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        // 宿主不支持 deepseek，系统方式未给平台能力 → 不可用。
        capabilities: VoiceCapabilities.fromJson(null),
        system: const VoiceSystemCapability(),
        method: VoiceMethod.deepSeekCloud,
      );
      c.session.start();
      final result = await c.finishRecording(goodWav());
      expect(result.ok, false);
      expect(result.reason, VoiceReason.methodUnavailable);
      expect(r.calls, isEmpty);
    });

    test('非法 WAV 被拒，音频不会进入识别器', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        capabilities: hostCaps(),
        system: phoneReady,
      );
      c.session.start();
      final result = await c.finishRecording(List<int>.filled(10, 0));
      expect(result.reason, VoiceReason.audioInvalid);
      expect(r.calls, isEmpty);
    });

    test('宿主稳定码透传：provider-unprepared / busy / credentials-missing', () async {
      for (final pair in {
        VoiceReason.providerUnprepared: VoiceReason.providerUnprepared,
        VoiceReason.busy: VoiceReason.busy,
        VoiceReason.credentialsMissing: VoiceReason.credentialsMissing,
      }.entries) {
        final c = VoiceController(
          recognizer: ReasonRecognizer(pair.key),
          capabilities: hostCaps(),
          system: phoneReady,
          method: VoiceMethod.hostLocal,
        );
        c.start();
        final result = await c.finishRecording(goodWav());
        expect(result.ok, false);
        expect(result.reason, pair.value);
        expect(c.lastFailure, pair.value);
      }
    });
  });

  group('§8.1 generation 守卫（迟到结果不得插入/改状态）', () {
    VoiceCapabilities hostCaps() => VoiceCapabilities.fromJson({
          'supported': true,
          'providers': [
            {
              'id': 'sensevoice-local',
              'name': 'SenseVoice',
              'location': 'host-local',
              'preparation': 'ready',
            },
          ],
        });
    const phone = VoiceSystemCapability(
      platformAvailable: true,
      microphoneGranted: true,
      recognizerServiceAvailable: true,
    );
    List<int> wav() => CanonicalWav.build(List<int>.filled(3200, 0));

    test('recognizing 中 cancel：迟到成功被丢弃，不插入、不清理别人已清的段', () async {
      final rec = ControlledRecognizer();
      final c = VoiceController(
        recognizer: rec,
        capabilities: hostCaps(),
        system: phone,
        method: VoiceMethod.hostLocal,
      );
      c.start();
      final pending = c.finishRecording(wav());
      await Future<void>.delayed(Duration.zero);
      expect(c.session.phase, VoiceSessionPhase.recognizing);

      c.cancel();
      expect(c.session.phase, VoiceSessionPhase.idle);
      expect(c.hasRetainedClip, false);

      rec.complete(const VoiceTranscript(text: '迟到的识别文字'));
      final result = await pending;
      expect(result.ok, false);
      expect(result.transcript, isNull);
      expect(result.reason, VoiceReason.recordingCancelled);
      // 状态没有被迟到的成功改成 idle/succeed 语义之外的任何东西。
      expect(c.session.phase, VoiceSessionPhase.idle);
      expect(c.hasRetainedClip, false);
    });

    test('recognizing 中 interruptForBackground：迟到成功不插入，停在等待决定', () async {
      final rec = ControlledRecognizer();
      final c = VoiceController(
        recognizer: rec,
        capabilities: hostCaps(),
        system: phone,
        method: VoiceMethod.hostLocal,
      );
      c.start();
      final pending = c.finishRecording(wav());
      await Future<void>.delayed(Duration.zero);
      c.interruptForBackground();
      expect(c.session.phase, VoiceSessionPhase.awaitingDecision);

      rec.complete(const VoiceTranscript(text: '迟到的识别文字'));
      final result = await pending;
      expect(result.ok, false);
      expect(result.reason, VoiceReason.recordingCancelled);
      expect(c.session.phase, VoiceSessionPhase.awaitingDecision);
    });

    test('discard 后迟到成功不写回；新一段录音开始后旧结果作废', () async {
      final rec = ControlledRecognizer();
      final c = VoiceController(
        recognizer: rec,
        capabilities: hostCaps(),
        system: phone,
        method: VoiceMethod.hostLocal,
      );
      c.start();
      final pending = c.finishRecording(wav());
      await Future<void>.delayed(Duration.zero);
      c.discard();
      rec.complete(const VoiceTranscript(text: '迟到'));
      expect((await pending).ok, false);

      // 新录音开始后，上一段的迟到成功同样作废。
      final rec2 = ControlledRecognizer();
      final c2 = VoiceController(
        recognizer: rec2,
        capabilities: hostCaps(),
        system: phone,
        method: VoiceMethod.hostLocal,
      );
      c2.start();
      final p2 = c2.finishRecording(wav());
      await Future<void>.delayed(Duration.zero);
      c2.cancel();
      c2.start(); // 重新开始录音
      rec2.complete(const VoiceTranscript(text: '上一段的结果'));
      final r2 = await p2;
      expect(r2.ok, false);
      expect(c2.session.phase, VoiceSessionPhase.recording);
    });
  });

  group('§8.2 可用性三态（needsPreparation / configured）', () {
    test('host-local：preparation phase 决定 available / needsPreparation', () {
      VoiceCapabilities caps(String preparation) =>
          VoiceCapabilities.fromJson({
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

      expect(caps('ready').availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.available);
      // `ready:load` 仍是 ready（只取 `:` 之前的 phase）。
      expect(caps('ready:load').availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.available);
      expect(caps('standby').availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.available);
      expect(caps('unprepared').availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.needsPreparation);
      expect(caps('downloading').availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.needsPreparation);
      expect(caps('failed').availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.needsPreparation);
      // 白名单外/缺失 → unknown → 保守按需准备。
      expect(caps('unknown').availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.needsPreparation);
      expect(caps('').availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.needsPreparation);
      // 需准备仍是「可操作」（用户可先去准备），但不等于可用。
      expect(VoiceAvailability.needsPreparation.isUsable, true);
      expect(VoiceAvailability.needsPreparation,
          isNot(VoiceAvailability.available));
    });

    test('host-local：provider 缺失或宿主不支持 → unavailable', () {
      final missing = VoiceCapabilities.fromJson({
        'supported': true,
        'providers': [
          {'id': 'other', 'name': 'x', 'location': 'host-local'},
        ],
      });
      expect(missing.availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.unavailable);
      expect(VoiceCapabilities.fromJson(null)
          .availabilityFor(VoiceMethod.hostLocal), VoiceAvailability.unavailable);
    });

    test('云端：configured true/false/缺失 三态', () {
      VoiceCapabilities cloud(Object? configured) =>
          VoiceCapabilities.fromJson({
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
      expect(cloud(true).availabilityFor(VoiceMethod.deepSeekCloud),
          VoiceAvailability.available);
      expect(cloud(false).availabilityFor(VoiceMethod.deepSeekCloud),
          VoiceAvailability.unavailable);
      // 旧宿主没有 configured 字段 → 未验证（允许尝试，失败给稳定码）。
      expect(cloud(null).availabilityFor(VoiceMethod.deepSeekCloud),
          VoiceAvailability.unverified);
      // 云端不因 preparation 未 ready 而需准备（不下载、不占磁盘）。
      final cloudPrepared = cloud(true);
      expect(cloudPrepared.providerOf(VoiceMethod.deepSeekCloud)!.isCloud, true);
      expect(cloudPrepared.availabilityFor(VoiceMethod.hostLocal),
          VoiceAvailability.unavailable);
    });

    test('系统方式恒 unverified（真机未验证，不冒充可用）', () {
      final caps = VoiceCapabilities.fromJson({
        'supported': true,
        'providers': [
          {'id': 'sensevoice-local', 'name': 'x', 'location': 'host-local'},
        ],
      });
      const phone = VoiceSystemCapability(
        platformAvailable: true,
        microphoneGranted: true,
        recognizerServiceAvailable: true,
      );
      expect(caps.availabilityFor(VoiceMethod.system, system: phone),
          VoiceAvailability.unverified);
    });

    test('setupEstimate 只认四项正数，缺失整块省略', () {
      final full = VoiceProviderInfo.fromJson({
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
      });
      expect(full.setupEstimate!.diskBytes, 250000000);
      expect(full.setupEstimate!.minutesMax, 10);
      final partial = VoiceProviderInfo.fromJson({
        'id': 'sensevoice-local',
        'name': 'SenseVoice',
        'location': 'host-local',
        'setupEstimate': {'diskBytes': 250000000},
      });
      expect(partial.setupEstimate, isNull);
    });
  });

  group('§8.3/§8.4 错误码与 provider id 映射', () {
    test('providerId 映射：云端固定 deepseek-cloud', () {
      expect(VoiceMethod.deepSeekCloud.hostProviderId, 'deepseek-cloud');
      expect(VoiceMethod.hostLocal.hostProviderId, 'sensevoice-local');
      expect(VoiceMethod.system.hostProviderId, isNull);
    });

    test('宿主错误码 → 稳定 VoiceReason（§4.4 一一映射）', () {
      expect(VoiceReason.fromHostError('speech-service-missing'),
          VoiceReason.methodUnavailable);
      expect(VoiceReason.fromHostError('snapshot-unavailable'),
          VoiceReason.methodUnavailable);
      expect(VoiceReason.fromHostError('unknown-provider'),
          VoiceReason.methodUnavailable);
      expect(VoiceReason.fromHostError('provider-not-preparable'),
          VoiceReason.methodUnavailable);
      expect(VoiceReason.fromHostError('invalid-audio'),
          VoiceReason.audioInvalid);
      expect(VoiceReason.fromHostError('audio-too-long'),
          VoiceReason.audioTooLong);
      expect(VoiceReason.fromHostError('audio-too-large'),
          VoiceReason.audioTooLong);
      expect(VoiceReason.fromHostError('provider-unprepared'),
          VoiceReason.providerUnprepared);
      expect(VoiceReason.fromHostError('busy'), VoiceReason.busy);
      expect(VoiceReason.fromHostError('credentials-missing'),
          VoiceReason.credentialsMissing);
      expect(VoiceReason.fromHostError('credentials-invalid'),
          VoiceReason.credentialsMissing);
      expect(VoiceReason.fromHostError('upstream-busy'),
          VoiceReason.recognitionFailed);
      expect(VoiceReason.fromHostError('upstream-timeout'),
          VoiceReason.recognitionFailed);
      expect(VoiceReason.fromHostError('transcription-failed'),
          VoiceReason.recognitionFailed);
      expect(VoiceReason.fromHostError('cancel-timeout'), VoiceReason.none);
      expect(VoiceReason.fromHostError(null), VoiceReason.recognitionFailed);
      expect(VoiceReason.fromHostError('something-new'),
          VoiceReason.recognitionFailed);
      // 新增码的 wireName 与契约一致。
      expect(VoiceReason.credentialsMissing.wireName, 'credentialsMissing');
      expect(VoiceReason.providerUnprepared.wireName, 'providerUnprepared');
      expect(VoiceReason.busy.wireName, 'busy');
    });

    test('系统识别事件码 → VoiceReason', () {
      expect(VoiceReason.fromSystemErrorCode('permission'),
          VoiceReason.permissionDenied);
      expect(VoiceReason.fromSystemErrorCode('audio'),
          VoiceReason.audioInvalid);
      expect(VoiceReason.fromSystemErrorCode('busy'), VoiceReason.busy);
      expect(VoiceReason.fromSystemErrorCode('no-match'),
          VoiceReason.recognitionFailed);
      expect(VoiceReason.fromSystemErrorCode('timeout'),
          VoiceReason.recognitionFailed);
      expect(VoiceReason.fromSystemErrorCode('network'),
          VoiceReason.recognitionFailed);
      expect(VoiceReason.fromSystemErrorCode(null),
          VoiceReason.recognitionFailed);
    });
  });

  group('§8.5 上限驱动 audioTooLong（catalog 为准）', () {
    VoiceCapabilities caps({int seconds = 120, int bytes = 4 * 1024 * 1024}) =>
        VoiceCapabilities.fromJson({
          'supported': true,
          'maxAudioBytes': bytes,
          'maxDurationSeconds': seconds,
          'providers': [
            {
              'id': 'sensevoice-local',
              'name': 'SenseVoice',
              'location': 'host-local',
              'preparation': 'ready',
            },
          ],
        });
    const phone = VoiceSystemCapability(
      platformAvailable: true,
      microphoneGranted: true,
      recognizerServiceAvailable: true,
    );

    test('超过 catalog 时长上限 → audioTooLong（不是 audioInvalid）', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        capabilities: caps(seconds: 1),
        system: phone,
        method: VoiceMethod.hostLocal,
      );
      c.start();
      // 2 秒音频 vs 宿主 1 秒上限。
      final tooLong = CanonicalWav.build(List<int>.filled(32000 * 2, 0));
      final result = await c.finishRecording(tooLong);
      expect(result.reason, VoiceReason.audioTooLong);
      expect(r.calls, isEmpty);
    });

    test('未超上限则正常识别（上限来自 catalog，不是硬编码 120）', () async {
      final r = FakeRecognizer();
      final c = VoiceController(
        recognizer: r,
        capabilities: caps(seconds: 3),
        system: phone,
        method: VoiceMethod.hostLocal,
      );
      c.start();
      final wav = CanonicalWav.build(List<int>.filled(32000 * 2, 0));
      final result = await c.finishRecording(wav);
      expect(result.ok, true);
      expect(c.maxDurationSeconds, 3);
      expect(c.maxAudioBytes, 4 * 1024 * 1024);
    });

    test('catalog 缺上限时回退保守默认（120 s / 4 MiB）', () {
      final c = VoiceController(
        recognizer: FakeRecognizer(),
        capabilities: VoiceCapabilities.fromJson({
          'supported': true,
          'providers': [
            {
              'id': 'sensevoice-local',
              'name': 'SenseVoice',
              'location': 'host-local',
              'preparation': 'ready',
            },
          ],
        }),
        system: phone,
        method: VoiceMethod.hostLocal,
      );
      expect(c.maxDurationSeconds, 120);
      expect(c.maxAudioBytes, 4 * 1024 * 1024);
    });

    test('云端叠加 DeepSeek 官方上限（120 s / 8 MiB）', () {
      final c = VoiceController(
        recognizer: FakeRecognizer(),
        capabilities: VoiceCapabilities.fromJson({
          'supported': true,
          'maxAudioBytes': 64 * 1024 * 1024,
          'maxDurationSeconds': 600,
          'providers': [
            {
              'id': 'deepseek-cloud',
              'name': 'DeepSeek',
              'location': 'cloud',
              'configured': true,
            },
          ],
        }),
        system: phone,
        method: VoiceMethod.deepSeekCloud,
      );
      expect(c.maxDurationSeconds, 120);
      expect(c.maxAudioBytes, 8 * 1024 * 1024);
    });
  });

  group('系统识别路径（不保留段落；失败只能重新录音）', () {
    const phone = VoiceSystemCapability(
      platformAvailable: true,
      microphoneGranted: true,
      recognizerServiceAvailable: true,
    );

    test('成功：listen 返回文字即成功；不保留任何音频段', () async {
      final c = VoiceController(
        recognizer: FakeRecognizer(),
        capabilities: VoiceCapabilities.fromJson(null),
        system: phone,
        method: VoiceMethod.system,
        retainFailedClip: false,
      );
      c.start();
      final result = await c.recognizeSystem(
        () async => const VoiceTranscript(text: '系统识别文字'),
      );
      expect(result.ok, true);
      expect(result.transcript!.text, '系统识别文字');
      expect(c.hasRetainedClip, false);
      expect(c.session.phase, VoiceSessionPhase.idle);
    });

    test('失败：retainFailedClip=false → 回 idle，且没有可重试的段', () async {
      final c = VoiceController(
        recognizer: FakeRecognizer(),
        capabilities: VoiceCapabilities.fromJson(null),
        system: phone,
        method: VoiceMethod.system,
        retainFailedClip: false,
      );
      c.start();
      final result = await c.recognizeSystem(
        () async => throw const VoiceRecognizerFailure(VoiceReason.busy),
      );
      expect(result.ok, false);
      expect(result.reason, VoiceReason.busy);
      expect(c.hasRetainedClip, false);
      expect(c.session.phase, VoiceSessionPhase.idle);
      // 没有段落 → 无法「重试同一段」。
      expect(await c.retryRetained(), isA<VoiceAttemptResult>());
      expect((await c.retryRetained()).ok, false);
    });

    test('系统方式迟到结果在 cancel 后不写回', () async {
      final c = VoiceController(
        recognizer: FakeRecognizer(),
        capabilities: VoiceCapabilities.fromJson(null),
        system: phone,
        method: VoiceMethod.system,
        retainFailedClip: false,
      );
      c.start();
      final completer = Completer<VoiceTranscript>();
      final pending = c.recognizeSystem(() => completer.future);
      await Future<void>.delayed(Duration.zero);
      c.cancel();
      completer.complete(const VoiceTranscript(text: '迟到'));
      final result = await pending;
      expect(result.ok, false);
      expect(result.reason, VoiceReason.recordingCancelled);
      expect(c.session.phase, VoiceSessionPhase.idle);
    });
  });
}
