// 语音传输层单测——请求体（providerId + 规范 WAV base64）、错误码映射、不切换方式。
import 'dart:convert';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/voice_host_recognizer.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// 记录请求、按需返回错误的假宿主。
class FakeHost {
  final List<String> paths = [];
  final List<Map<String, dynamic>> bodies = [];
  int status = 200;
  Map<String, dynamic> response = {
    'ok': true,
    'text': '识别结果',
    'audioSeconds': 0.4,
    'inferenceSeconds': 0.1,
  };
  String? errorCode;

  Api get api {
    final client = MockClient((request) async {
      paths.add(request.url.path);
      if (request.body.isNotEmpty) {
        bodies.add(jsonDecode(request.body) as Map<String, dynamic>);
      }
      if (status != 200) {
        return http.Response(
          jsonEncode({'error': errorCode ?? 'transcription-failed'}),
          status,
          headers: {'content-type': 'application/json'},
        );
      }
      return http.Response(
        jsonEncode(response),
        200,
        headers: {'content-type': 'application/json'},
      );
    });
    return Api(client: client)
      ..baseUrl = 'http://voice.test'
      ..path = '/m'
      ..token = 't';
  }
}

void main() {
  List<int> wav() => CanonicalWav.build(List<int>.filled(3200, 7));

  group('VoiceHostRecognizer：只发 providerId + 规范 WAV base64', () {
    test('宿主本地：POST /m/api/voice/transcribe，base64 就是规范 WAV 字节', () async {
      final host = FakeHost();
      final r = VoiceHostRecognizer(host.api);
      final t = await r.recognize(VoiceMethod.hostLocal, wav());
      expect(t.text, '识别结果');
      expect(t.audioSeconds, 0.4);
      expect(host.paths, ['/m/api/voice/transcribe']);
      final body = host.bodies.single;
      expect(body['providerId'], 'sensevoice-local');
      expect(base64Decode(body['audioBase64'] as String), wav());
      // 手机侧绝不带 Key / 语言猜测（语言由宿主默认 auto 决定）。
      expect(body.containsKey('language'), false);
      expect(body.keys.any((k) => k.toLowerCase().contains('key')), false);
    });

    test('云端：providerId 固定 deepseek-cloud', () async {
      final host = FakeHost();
      final r = VoiceHostRecognizer(host.api);
      await r.recognize(VoiceMethod.deepSeekCloud, wav());
      expect(host.bodies.single['providerId'], 'deepseek-cloud');
    });

    test('系统方式不走上送途（误入即 methodUnavailable，不切换方式）', () async {
      final host = FakeHost();
      final r = VoiceHostRecognizer(host.api);
      await expectLater(
        r.recognize(VoiceMethod.system, wav()),
        throwsA(
          isA<VoiceRecognizerFailure>().having(
            (e) => e.reason,
            'reason',
            VoiceReason.methodUnavailable,
          ),
        ),
      );
      expect(host.paths, isEmpty);
    });

    test('空音频直接拒绝，不发起请求', () async {
      final host = FakeHost();
      final r = VoiceHostRecognizer(host.api);
      await expectLater(
        r.recognize(VoiceMethod.hostLocal, const []),
        throwsA(isA<VoiceRecognizerFailure>()),
      );
      expect(host.paths, isEmpty);
    });
  });

  group('宿主错误码 → 稳定 VoiceReason（不解析自由文本、不回退）', () {
    Future<VoiceReason> reasonFor(int status, String code) async {
      final host = FakeHost()
        ..status = status
        ..errorCode = code;
      final r = VoiceHostRecognizer(host.api);
      try {
        await r.recognize(VoiceMethod.deepSeekCloud, wav());
        fail('应当失败');
      } on VoiceRecognizerFailure catch (e) {
        return e.reason;
      }
    }

    test('服务/方式不可用', () async {
      expect(await reasonFor(503, 'speech-service-missing'),
          VoiceReason.methodUnavailable);
      expect(await reasonFor(400, 'unknown-provider'),
          VoiceReason.methodUnavailable);
      expect(await reasonFor(400, 'provider-not-preparable'),
          VoiceReason.methodUnavailable);
    });

    test('音频问题', () async {
      expect(await reasonFor(400, 'invalid-audio'), VoiceReason.audioInvalid);
      expect(await reasonFor(400, 'audio-too-long'), VoiceReason.audioTooLong);
      expect(await reasonFor(413, 'audio-too-large'), VoiceReason.audioTooLong);
    });

    test('准备/并发/凭据/上游', () async {
      expect(await reasonFor(409, 'provider-unprepared'),
          VoiceReason.providerUnprepared);
      expect(await reasonFor(409, 'busy'), VoiceReason.busy);
      expect(await reasonFor(502, 'credentials-missing'),
          VoiceReason.credentialsMissing);
      expect(await reasonFor(502, 'credentials-invalid'),
          VoiceReason.credentialsMissing);
      expect(await reasonFor(503, 'upstream-busy'),
          VoiceReason.recognitionFailed);
      expect(await reasonFor(504, 'upstream-timeout'),
          VoiceReason.recognitionFailed);
      expect(await reasonFor(502, 'transcription-failed'),
          VoiceReason.recognitionFailed);
    });

    test('网络异常（无 HTTP 响应）→ recognitionFailed', () async {
      final client = MockClient((_) async => throw http.ClientException('boom'));
      final api = Api(client: client)
        ..baseUrl = 'http://voice.test'
        ..path = '/m';
      final r = VoiceHostRecognizer(api);
      await expectLater(
        r.recognize(VoiceMethod.hostLocal, wav()),
        throwsA(
          isA<VoiceRecognizerFailure>().having(
            (e) => e.reason,
            'reason',
            VoiceReason.recognitionFailed,
          ),
        ),
      );
    });
  });
}
