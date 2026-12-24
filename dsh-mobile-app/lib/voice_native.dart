// 语音输入的平台缝——原生录音 / 系统识别的唯一通道封装。
//
// 契约：命令走 `MethodChannel('dsh/voice')`，事件走 `EventChannel('dsh/voice_events')`。
// 关键边界：
// - 原生**只回裸 PCM16LE 单声道 16 kHz**；WAV 头只在 Dart 用 `CanonicalWav.build` 生成
//   （单一真相，避免 Kotlin/Dart 两套头）。
// - 本文件不决定业务状态、不构造 WAV、不写日志、不落盘；音频只在内存里过一手。
// - 错误只用稳定短码（`voice-permission` / `voice-recorder-busy` / …），不透传原生原文。
import 'dart:async';

import 'package:flutter/services.dart';

import 'voice_input.dart';

/// 原生侧探测到的系统识别能力（对应 `capability` 命令）。
class VoiceNativeCapability {
  final bool platformAvailable;
  final bool recognizerServiceAvailable;
  final bool onDeviceAvailable;

  /// 当前是否已授予 RECORD_AUDIO（只读探测，不触发系统弹窗）。
  final bool microphoneGranted;
  final int sdkInt;

  /// 系统识别服务包名（；旧原生不带 → 空串）。
  final String recognizerService;

  const VoiceNativeCapability({
    this.platformAvailable = false,
    this.recognizerServiceAvailable = false,
    this.onDeviceAvailable = false,
    this.microphoneGranted = false,
    this.sdkInt = 0,
    this.recognizerService = '',
  });

  factory VoiceNativeCapability.fromMap(Map<Object?, Object?> map) {
    bool flag(Object? v) => v == true;
    final sdk = map['sdkInt'];
    final service = map['recognizerService']?.toString() ?? '';
    return VoiceNativeCapability(
      platformAvailable: flag(map['platformAvailable']),
      recognizerServiceAvailable: flag(map['recognizerServiceAvailable']),
      onDeviceAvailable: flag(map['onDeviceAvailable']),
      microphoneGranted: flag(map['microphoneGranted']),
      sdkInt: sdk is int ? sdk : 0,
      recognizerService: service.length <= 128 ? service : service.substring(0, 128),
    );
  }

  /// 转成领域层的手机侧能力。
  VoiceSystemCapability toSystemCapability() => VoiceSystemCapability(
        platformAvailable: platformAvailable,
        microphoneGranted: microphoneGranted,
        recognizerServiceAvailable: recognizerServiceAvailable,
        recognizerService: recognizerService,
      );
}

/// 麦克风权限三态（契约）。
enum VoicePermission {
  granted,
  denied,

  /// 系统不再弹窗（用户勾了「不再询问」）：只能去系统设置。
  permanentlyDenied;

  bool get isGranted => this == VoicePermission.granted;
}

/// 一段裸 PCM16LE 录音（**没有** WAV 头；头由 `CanonicalWav.build` 生成）。
class VoicePcmClip {
  final List<int> pcm16le;
  final int sampleRate;
  final int channels;
  final int frames;
  final int durationMs;

  /// 这段字节的原生会话归属（新原生返回；旧原生不带 → null，按原语义接受）。
  ///
  /// Dart 收到后必须核对：和本轮会话 id 不同就丢弃（迟到/别人的缓冲绝不转写）。
  final String? sessionId;

  const VoicePcmClip({
    required this.pcm16le,
    this.sampleRate = 16000,
    this.channels = 1,
    this.frames = 0,
    this.durationMs = 0,
    this.sessionId,
  });
}

/// 原生事件（`dsh/voice_events` 的稳定投影）。
class VoiceNativeEvent {
  /// level | interrupted | autoStopped | partial | final | error
  final String type;
  final double? rms;
  final String? cause;

  /// 稳定短码（契约）。旧原生把短码放在 `code` 里，这里做兼容读取。
  final String? reason;
  final String? text;

  /// 原始 numeric code（；仅 `error`，旧原生/后台取消可能为 null）。
  final int? errorCode;

  /// 识别器环境摘要（；旧原生不带 → null）。
  final VoiceRecognitionDiagnostics? diagnostics;

  /// 事件发生那一刻的原生会话 id（`<instance>:<generation>`）。
  ///
  /// 旧原生不带该字段（null）→ 按原语义接受；带了就只认当前轮（ P1）。
  final String? sessionId;

  const VoiceNativeEvent(
    this.type, {
    this.rms,
    this.cause,
    this.reason,
    this.text,
    this.errorCode,
    this.diagnostics,
    this.sessionId,
  });

  static VoiceNativeEvent? fromMap(Object? raw) {
    if (raw is! Map) return null;
    final type = raw['type']?.toString() ?? '';
    if (type.isEmpty) return null;
    final rms = raw['rms'];
    // 新原生给 reason + numeric code；旧原生只有字符串 code。
    final rawReason = raw['reason'];
    final rawCode = raw['code'];
    final legacyCode = rawCode is String ? rawCode : null;
    final numericCode = rawCode is num ? rawCode.toInt() : null;
    return VoiceNativeEvent(
      type,
      rms: rms is num ? rms.toDouble() : null,
      cause: raw['cause']?.toString(),
      reason: rawReason?.toString() ?? legacyCode,
      text: raw['text']?.toString(),
      errorCode: numericCode,
      diagnostics: VoiceRecognitionDiagnostics.fromJson(raw['diagnostics']),
      sessionId: raw['sessionId']?.toString(),
    );
  }
}

/// 平台调用失败（稳定短码；不含原生 message/路径）。
class VoicePlatformException implements Exception {
  final String code;

  const VoicePlatformException(this.code);

  @override
  String toString() => 'VoicePlatformException($code)';
}

/// 平台缝接口（测试注入假实现；生产用 [MethodChannelVoicePlatform]）。
abstract class VoicePlatform {
  /// 原生事件流（单订阅语义由实现保证；不要在上层再缓存音频）。
  Stream<VoiceNativeEvent> get events;

  Future<VoiceNativeCapability> capability();

  Future<VoicePermission> requestPermission();

  Future<bool> openAppSettings();

  /// 开始录音（`maxSeconds` 是原生侧的硬上限；Dart 侧另有计时器双保险）。
  ///
  /// [sessionId] 是本次录音的会话归属（`<VoiceFlow 实例>:<轮次>`）：旧原生忽略它；
  /// 新原生据此拒绝别的实例/旧轮次的 abort，并给事件打上归属（ P1）。
  Future<void> startRecording({int maxSeconds = 120, String? sessionId});

  /// 结束录音并取回裸 PCM16LE（只在 recording 有效）。
  ///
  /// [sessionId] 不匹配时原生必须 no-op（不停别人的采集、不交出别人的缓冲），
  /// 并回 `stale` 标记 → 这里抛 [VoicePlatformException]（code `voice-stale-session`）。
  Future<VoicePcmClip> stopRecording({String? sessionId});

  /// 放弃当前录音（丢弃字节，不返回）；只作用于 [sessionId] 指定的会话。
  Future<void> abortRecording({String? sessionId});

  /// 开始系统识别（SpeechRecognizer 自己开麦；音频不出手机由系统处理）。
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  });

  /// 停止系统识别（等系统回调 onResults）；[sessionId] 不匹配时 no-op + stale 标记。
  Future<void> stopSystemRecognition({String? sessionId});

  /// 取消系统识别（不等结果，立即 destroy）；只作用于 [sessionId] 指定的会话。
  Future<void> cancelSystemRecognition({String? sessionId});
}

/// 生产实现：`MethodChannel('dsh/voice')` + `EventChannel('dsh/voice_events')`。
class MethodChannelVoicePlatform implements VoicePlatform {
  static const MethodChannel _channel = MethodChannel('dsh/voice');
  static const EventChannel _eventChannel = EventChannel('dsh/voice_events');

  const MethodChannelVoicePlatform();

  @override
  Stream<VoiceNativeEvent> get events => _eventChannel
      .receiveBroadcastStream()
      .map(VoiceNativeEvent.fromMap)
      .where((e) => e != null)
      .cast<VoiceNativeEvent>();

  @override
  Future<VoiceNativeCapability> capability() async {
    try {
      final map = await _channel.invokeMapMethod<Object?, Object?>('capability');
      if (map == null) return const VoiceNativeCapability();
      return VoiceNativeCapability.fromMap(map);
    } on PlatformException {
      // 通道报错 → fail-closed，不猜能力。
      return const VoiceNativeCapability();
    } on MissingPluginException {
      // 通道不存在（旧包/非 Android）→ fail-closed。
      return const VoiceNativeCapability();
    }
  }

  @override
  Future<VoicePermission> requestPermission() async {
    try {
      final raw = await _channel.invokeMethod<String>('requestPermission');
      return switch (raw) {
        'granted' => VoicePermission.granted,
        'permanentlyDenied' => VoicePermission.permanentlyDenied,
        _ => VoicePermission.denied,
      };
    } on PlatformException {
      return VoicePermission.denied;
    } on MissingPluginException {
      return VoicePermission.denied;
    }
  }

  @override
  Future<bool> openAppSettings() async {
    try {
      return await _channel.invokeMethod<bool>('openAppSettings') ?? false;
    } on PlatformException {
      return false;
    } on MissingPluginException {
      return false;
    }
  }

  @override
  Future<void> startRecording({int maxSeconds = 120, String? sessionId}) async {
    await _invoke('startRecording', {
      'sampleRate': 16000,
      'channels': 1,
      'maxSeconds': maxSeconds,
      if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
    });
  }

  @override
  Future<VoicePcmClip> stopRecording({String? sessionId}) async {
    final raw = await _invokeRaw(
      'stopRecording',
      sessionId == null || sessionId.isEmpty ? null : {'sessionId': sessionId},
    );
    if (raw is! Map) throw const VoicePlatformException('voice-no-audio');
    final map = Map<Object?, Object?>.from(raw);
    if (map['stale'] == true) {
      // 不属于本会话：原生没停别人的采集、也没交出任何字节。
      throw const VoicePlatformException('voice-stale-session');
    }
    final bytes = map['pcm16le'];
    if (bytes is! Uint8List) throw const VoicePlatformException('voice-no-audio');
    int asInt(Object? v, int fallback) => v is int ? v : fallback;
    return VoicePcmClip(
      pcm16le: bytes,
      sampleRate: asInt(map['sampleRate'], 16000),
      channels: asInt(map['channels'], 1),
      frames: asInt(map['frames'], bytes.length ~/ 2),
      durationMs: asInt(map['durationMs'], 0),
      sessionId: map['sessionId']?.toString(),
    );
  }

  @override
  Future<void> abortRecording({String? sessionId}) => _invoke(
        'abortRecording',
        sessionId == null || sessionId.isEmpty ? null : {'sessionId': sessionId},
      );

  @override
  Future<void> startSystemRecognition({
    String? languageTag,
    int maxSeconds = 120,
    String? sessionId,
  }) =>
      _invoke('startSystemRecognition', {
        if (languageTag != null && languageTag.isNotEmpty) 'languageTag': languageTag,
        'maxSeconds': maxSeconds,
        if (sessionId != null && sessionId.isNotEmpty) 'sessionId': sessionId,
      });

  @override
  Future<void> stopSystemRecognition({String? sessionId}) async {
    final raw = await _invokeRaw(
      'stopSystemRecognition',
      sessionId == null || sessionId.isEmpty ? null : {'sessionId': sessionId},
    );
    if (raw is Map && raw['stale'] == true) {
      throw const VoicePlatformException('voice-stale-session');
    }
  }

  @override
  Future<void> cancelSystemRecognition({String? sessionId}) => _invoke(
        'cancelSystemRecognition',
        sessionId == null || sessionId.isEmpty ? null : {'sessionId': sessionId},
      );

  Future<void> _invoke(String method, Object? args) async {
    await _invokeRaw(method, args);
  }

  Future<Object?> _invokeRaw(String method, Object? args) async {
    try {
      return await _channel.invokeMethod<Object?>(method, args);
    } on PlatformException catch (e) {
      throw VoicePlatformException(e.code);
    } on MissingPluginException {
      throw const VoicePlatformException('voice-unavailable');
    }
  }
}

/// 应用级原生事件中枢：进程内**只**建立一次原生 EventChannel 订阅，再 fan-out。
///
/// 为什么需要（ 并发 P1）：`EventChannel.receiveBroadcastStream()` 的每个订阅者
/// 都会向原生发 `listen`；Kotlin `VoiceBridge` 只有单个 `eventSink`——新订阅会覆盖
/// 旧 sink，任一订阅取消又会 `onCancel` 把它置 null。双页面（fork 出第二个 ChatScreen）
/// 时，B 页哪怕从未录音，它的订阅/销毁也会让 A 之后的 `autoStopped/interrupted/final`
/// 全部丢失，A 的 UI 状态与转写随之失步。
///
/// 约定：
/// - 第一个使用者触发唯一一次原生订阅；后续复用；订阅者各自取消只影响自己。
/// - 中枢常驻（即使暂时没有订阅者也保持原生订阅），因此原生 `onListen` 只发生一次、
///   `onCancel` 只在通道销毁/进程退出时发生——不会出现「谁的取消把 sink 置空」。
/// - 内存：中枢本身无状态、不缓存事件（无订阅者时事件直接丢弃）；订阅者由各自
///   `StreamSubscription.cancel()` 释放，不存在订阅者泄漏。
class VoiceNativeEventHub {
  VoiceNativeEventHub({Stream<VoiceNativeEvent>? source})
      : _source = source ?? const MethodChannelVoicePlatform().events;

  /// 全进程共用的原生通道中枢（`MethodChannelVoicePlatform` 的多个实例共用同一通道）。
  static final VoiceNativeEventHub methodChannelHub = VoiceNativeEventHub();

  final Stream<VoiceNativeEvent>? _source;
  final StreamController<VoiceNativeEvent> _broadcast =
      StreamController<VoiceNativeEvent>.broadcast();
  StreamSubscription<VoiceNativeEvent>? _upstream;
  bool _listening = false;
  bool _closed = false;

  /// 应用级事件流（VoiceFlow 等订阅这里，而不是直接订阅平台缝）。
  Stream<VoiceNativeEvent> get events {
    _ensureUpstream();
    return _broadcast.stream;
  }

  /// 幂等：只有第一次调用会真正订阅原生通道。
  void _ensureUpstream() {
    if (_listening || _closed) return;
    _listening = true;
    final source = _source;
    if (source == null) return;
    _upstream = source.listen(
      _broadcast.add,
      // 旧包/非 Android/单测环境没有原生实现：静默，能力位已负责 fail-closed。
      onError: (Object _) {},
    );
  }

  /// 测试/进程销毁用：取消唯一的上游订阅并关闭 re-broadcast。
  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _upstream?.cancel();
    _upstream = null;
    await _broadcast.close();
  }
}

/// 取该平台缝对应的应用级事件中枢。
///
/// - 生产：`MethodChannelVoicePlatform` 的多个实例共用同一个原生通道，必须是**同一**
///   中枢（否则每个 ChatScreen 各 listen 一次，又会覆盖原生单 sink）；
/// - 测试：每个 fake 实例一个中枢（同一 fake 上的多个 VoiceFlow 共享一个订阅，
///   正好用来验证「B 的订阅/销毁不再吞掉 A 的事件」）。
final Expando<VoiceNativeEventHub> _voiceEventHubs =
    Expando<VoiceNativeEventHub>('voice-event-hubs');

VoiceNativeEventHub voiceEventHubFor(VoicePlatform platform) {
  if (platform is MethodChannelVoicePlatform) {
    return VoiceNativeEventHub.methodChannelHub;
  }
  return _voiceEventHubs[platform] ??= VoiceNativeEventHub(source: platform.events);
}
