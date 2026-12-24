// 语音输入传输层——把 (方式, 规范 WAV) 送到宿主 `/m/api/voice/transcribe`。
//
// 边界（契约）：
// - 只做一次 HTTP 调用 + 稳定错误码映射；不解析自由文本、不重试、不切换方式；
// - 云端走宿主凭据（手机零 Key）；本文件没有任何 Key 字段，也不写日志；
// - 音频 base64 只在本调用内存里存在，请求结束即释放（不落盘、不进事件/附件）。
import 'dart:convert';

import 'api.dart';
import 'voice_input.dart';

/// 宿主转写识别器（宿主本地 SenseVoice / DeepSeek 云端共用）。
class VoiceHostRecognizer implements VoiceRecognizer {
  final Api api;

  const VoiceHostRecognizer(this.api);

  @override
  Future<VoiceTranscript> recognize(
    VoiceMethod method,
    List<int> wav, {
    String? language,
  }) async {
    final providerId = method.hostProviderId;
    if (providerId == null) {
      // 系统方式不走宿主；误入即视为方式不可用，绝不回退到别的 provider。
      throw const VoiceRecognizerFailure(VoiceReason.methodUnavailable);
    }
    if (wav.isEmpty) {
      throw const VoiceRecognizerFailure(VoiceReason.audioInvalid);
    }
    try {
      return await api.voiceTranscribe(
        providerId: providerId,
        audioBase64: base64Encode(wav),
      );
    } on ApiException catch (e) {
      throw VoiceRecognizerFailure(VoiceReason.fromHostError(e.code));
    } catch (_) {
      // 网络/DNS/超时/解析失败：稳定码，不带原始细节（可能含地址）。
      throw const VoiceRecognizerFailure(VoiceReason.recognitionFailed);
    }
  }
}
