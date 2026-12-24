// 会话输入区语音输入——领域层（纯 Dart，无 Flutter 依赖）。
//
// 设计基线来自 issue  评论 4237；这里是**可隔离测试**的规则实现，不宣称真机能力。
//
// 核心不变量：
// - 语音转文字，录音结束后统一显示；插入当前光标/选区，保留其余草稿；用户手动发送。
// - 三种方式：system / host-local / deepseek-cloud；失败或不可用**不自动切换**。
// - 草稿不因识别失败丢失；失败段落保留供重试或丢弃；后台/来电停录，回前台由用户决定。
// - 不在日志、会话事件、持久附件或本层的返回值里泄露音频字节与凭据。
// - 系统识别器同段音频重试依赖真实设备的 onAudioBuffer 行为 → 本层只标记 unverified，
//   不把它伪装成已支持。

/// 用户可选识别方式。顺序稳定，用于偏好持久化与 UI 展示。
enum VoiceMethod {
  /// 手机系统识别（Android SpeechRecognizer）。
  system,

  /// DSH 电脑端本地识别（SenseVoice，模型可能需准备）。
  hostLocal,

  /// DeepSeek 官方云端 ASR（复用电脑端凭据；按音频时长计费）。
  deepSeekCloud,
  ;

  /// 稳定存储键（与宿主/服务端 id 无关，避免服务端改名污染偏好）。
  String get storageKey => switch (this) {
        VoiceMethod.system => 'system',
        VoiceMethod.hostLocal => 'host-local',
        VoiceMethod.deepSeekCloud => 'deepseek-cloud',
      };

  /// 服务端 provider id 的可选映射；系统方式没有宿主 provider。
  String? get hostProviderId => switch (this) {
        VoiceMethod.system => null,
        VoiceMethod.hostLocal => 'sensevoice-local',
        // 契约§8.4：云端 provider id 固定 `deepseek-cloud`（不是 `deepseek`）。
        VoiceMethod.deepSeekCloud => 'deepseek-cloud',
      };

  static VoiceMethod? fromStorageKey(String? key) {
    for (final m in VoiceMethod.values) {
      if (m.storageKey == key) return m;
    }
    return null;
  }
}

/// 识别方式的当前可用性（能力优先，不按宿主版本推断）。
enum VoiceAvailability {
  /// 实测可用。
  available,

  /// 明确不可用（宿主缺服务、凭据未配置、权限被拒）。
  unavailable,

  /// 依赖真实设备/宿主验证，当前未验证；允许尝试但必须如实提示用户。
  unverified,

  /// 宿主 provider 存在但模型未准备好（含状态未知）：可先准备再用。
  ///
  /// 这是独立三态（契约）：既不能报 [available]（先录必失败），也不能报
  /// [unavailable]（用户点「准备」后就能用）。
  needsPreparation,
  ;

  bool get isUsable => this != VoiceAvailability.unavailable;

  String get wireName => switch (this) {
        VoiceAvailability.available => 'available',
        VoiceAvailability.unavailable => 'unavailable',
        VoiceAvailability.unverified => 'unverified',
        VoiceAvailability.needsPreparation => 'needsPreparation',
      };
}

/// 宿主给出的模型准备资源估算（只含数字；缺失即整块缺省，UI 用兜底文案）。
class VoiceSetupEstimate {
  final int diskBytes;
  final int memoryBytes;
  final int minutesMin;
  final int minutesMax;

  const VoiceSetupEstimate({
    required this.diskBytes,
    required this.memoryBytes,
    required this.minutesMin,
    required this.minutesMax,
  });

  /// 四项数字齐备才认；任何一项非法/缺失返回 null（不猜、不放大）。
  static VoiceSetupEstimate? fromJson(Object? raw) {
    if (raw is! Map) return null;
    int? positive(Object? v) {
      if (v is! num || !v.isFinite || v <= 0) return null;
      return v.toInt();
    }

    final disk = positive(raw['diskBytes']);
    final mem = positive(raw['memoryBytes']);
    final minMin = positive(raw['minutesMin']);
    final minMax = positive(raw['minutesMax']);
    if (disk == null || mem == null || minMin == null || minMax == null) {
      return null;
    }
    return VoiceSetupEstimate(
      diskBytes: disk,
      memoryBytes: mem,
      minutesMin: minMin,
      minutesMax: minMax,
    );
  }
}

/// 服务端/宿主投影过来的一个识别 provider（不含凭据、路径、密钥）。
class VoiceProviderInfo {
  final String id;
  final String name;

  /// `host-local` / `cloud` / `system`。
  final String location;
  final List<String> languages;

  /// 资源准备状态：扁平字符串 `phase[:step]`；空字符串表示未知。
  final String preparation;

  /// 云端 provider 的凭据配置状态（契约§8.2）。
  ///
  /// - `true`：电脑端已配置 Key；
  /// - `false`：未配置（UI 提示去电脑端配置，且不发起请求）；
  /// - `null`：旧宿主没有该字段 → 允许尝试但标未验证。
  final bool? configured;

  /// 宿主给出的准备资源估算；缺失为 null（UI 用兜底文案，不硬编码体积）。
  final VoiceSetupEstimate? setupEstimate;

  /// 下载进度（0..1），仅 `downloading` 阶段由宿主给出。
  final double? preparationProgress;

  /// 宿主显式标记的可用性。
  ///
  /// - `false`：明确不可用（如电脑端未启用语音服务），UI 必须按不可用处理；
  /// - `null`：旧宿主没有该字段 → 沿用原有推导（不把缺失当不可用）。
  final bool? available;

  /// 不可用的稳定原因码（仅 `available == false` 时出现；绝不含路径/凭据）。
  final String reason;

  const VoiceProviderInfo({
    required this.id,
    required this.name,
    required this.location,
    this.languages = const [],
    this.preparation = '',
    this.configured,
    this.setupEstimate,
    this.preparationProgress,
    this.available,
    this.reason = '',
  });

  factory VoiceProviderInfo.fromJson(Map<String, dynamic> json) {
    final rawPrep = json['preparation'];
    final prep = rawPrep is Map
        ? (rawPrep['phase']?.toString() ?? '')
        : rawPrep?.toString() ?? '';
    final progress = json['preparationProgress'];
    double? progressFraction;
    if (progress is Map) {
      final done = progress['completedBytes'];
      final total = progress['totalBytes'];
      if (done is num && total is num && total > 0) {
        final f = done / total;
        progressFraction = f.isFinite ? f.clamp(0.0, 1.0).toDouble() : null;
      }
    }
    return VoiceProviderInfo(
      id: json['id']?.toString() ?? '',
      name: json['name']?.toString() ?? '',
      location: json['location']?.toString() ?? '',
      languages: (json['languages'] is List)
          ? (json['languages'] as List).map((e) => e.toString()).toList()
          : const [],
      preparation: prep,
      configured: json['configured'] is bool ? json['configured'] as bool : null,
      setupEstimate: VoiceSetupEstimate.fromJson(json['setupEstimate']),
      preparationProgress: progressFraction,
      // 只接受显式布尔；旧宿主缺字段 → null（保持原有可用性推导）。
      available: json['available'] is bool ? json['available'] as bool : null,
      reason: json['reason']?.toString() ?? '',
    );
  }

  /// 准备阶段：只取 `:` 之前的 phase（`ready:load` 仍是 ready）。
  ///
  /// 契约：判可用性**不得**整串比较；白名单外/缺失归为 `unknown`。
  String get preparationPhase {
    final phase = preparation.split(':').first.trim();
    return phase.isEmpty ? 'unknown' : phase;
  }

  /// 是否已可转写（ready / standby）；其余（含 `unknown`）都视为需准备。
  bool get isPrepared {
    final phase = preparationPhase;
    return phase == 'ready' || phase == 'standby';
  }

  bool get isCloud => location == 'cloud';
}

/// 手机侧系统识别能力（与 DSH 宿主无关；由平台通道/权限实测填写）。
///
/// 系统识别走 Android SpeechRecognizer，**不依赖**宿主 speech 能力：即便 DSH 没有
/// speechToText，默认的系统方式仍应可选。这里只描述手机本地事实，绝不承载音频/凭据。
class VoiceSystemCapability {
  /// 平台是否提供 SpeechRecognizer（由原生通道探测，缺省 false=fail-closed）。
  final bool platformAvailable;

  /// 麦克风权限是否已授予（未授予不等于不可用，UI 应引导申请）。
  final bool microphoneGranted;

  /// 有至少一个能处理识别的系统服务（Android 上 SpeechRecognizer 需系统服务）。
  final bool recognizerServiceAvailable;

  /// 系统识别服务包名（仅设置页/诊断展示；旧原生不带 → 空串）。
  final String recognizerService;

  const VoiceSystemCapability({
    this.platformAvailable = false,
    this.microphoneGranted = false,
    this.recognizerServiceAvailable = false,
    this.recognizerService = '',
  });

  /// 平台不支持 → unavailable；支持但未授权/无服务 → unverified（可引导用户授权/检查服务）；
  /// 三者齐备仍只是 unverified——同段音频重试依赖真实设备 onAudioBuffer，未真机验证。
  VoiceAvailability get availability {
    if (!platformAvailable) return VoiceAvailability.unavailable;
    if (!microphoneGranted || !recognizerServiceAvailable) {
      return VoiceAvailability.unverified;
    }
    return VoiceAvailability.unverified; // 同段重试未真机验证，绝不标 available。
  }
}

/// 系统识别失败时原生返回的环境摘要（）。
///
/// 只含白名单字段：识别器可用性、服务包名、实际下发的 language、设备 locale、SDK。
/// **绝不含**音频、转写文本、路径、用户名或凭据；上报/复制都只走这里。
class VoiceRecognitionDiagnostics {
  final bool recognitionAvailable;
  final String recognizerService;
  final String languageTag;
  final String deviceLocale;
  final int sdkInt;

  const VoiceRecognitionDiagnostics({
    this.recognitionAvailable = false,
    this.recognizerService = '',
    this.languageTag = '',
    this.deviceLocale = '',
    this.sdkInt = 0,
  });

  /// 旧原生不带该字段 → null（不猜环境）。
  static VoiceRecognitionDiagnostics? fromJson(Object? raw) {
    if (raw is! Map) return null;
    String str(Object? v, int max) {
      final s = v?.toString() ?? '';
      final oneLine = s.replaceAll(RegExp(r'[\s\x00-\x1f]'), '_');
      return oneLine.length <= max ? oneLine : oneLine.substring(0, max);
    }

    final sdk = raw['sdkInt'];
    return VoiceRecognitionDiagnostics(
      recognitionAvailable: raw['recognitionAvailable'] == true,
      recognizerService: str(raw['recognizerService'], 128),
      languageTag: str(raw['languageTag'], 35),
      deviceLocale: str(raw['deviceLocale'], 35),
      sdkInt: sdk is int ? sdk : 0,
    );
  }

  Map<String, dynamic> toJson() => {
        'recognitionAvailable': recognitionAvailable,
        'recognizerService': recognizerService,
        'languageTag': languageTag,
        'deviceLocale': deviceLocale,
        'sdkInt': sdkInt,
      };
}

/// 一次失败的诊断快照（；UI 复制与宿主上报共用同一份数据）。
///
/// [reasonCode] 是契约 的稳定短码；[errorCode] 是 Android numeric code。
/// 宿主方式/云端方式没有原生 numeric code（null），仍可上报 method + reason。
class VoiceFailureDetails {
  final VoiceMethod method;
  final String? reasonCode;
  final int? errorCode;
  final VoiceRecognitionDiagnostics? diagnostics;
  final DateTime at;

  const VoiceFailureDetails({
    required this.method,
    required this.at,
    this.reasonCode,
    this.errorCode,
    this.diagnostics,
  });

  /// 上报给宿主的白名单 JSON（不包含音频/文本/令牌/路径/会话 id）。
  Map<String, dynamic> toReportJson() => {
        'schema': 1,
        'method': method.storageKey,
        if (reasonCode != null) 'reason': reasonCode,
        'errorCode': errorCode,
        if (diagnostics != null) 'diagnostics': diagnostics!.toJson(),
        'occurredAt': at.toUtc().toIso8601String(),
      };
}

/// Android `SpeechRecognizer.ERROR_*` numeric code → 常量名（未知值给 ERROR_CODE_n）。
///
/// 纯展示映射：不改语义、不猜原因；数值与 Android 公开常量一致。
String systemErrorConstantName(int? code) {
  if (code == null) return '';
  return switch (code) {
    1 => 'ERROR_NETWORK_TIMEOUT',
    2 => 'ERROR_NETWORK',
    3 => 'ERROR_AUDIO',
    4 => 'ERROR_SERVER',
    5 => 'ERROR_CLIENT',
    6 => 'ERROR_SPEECH_TIMEOUT',
    7 => 'ERROR_NO_MATCH',
    8 => 'ERROR_RECOGNIZER_BUSY',
    9 => 'ERROR_INSUFFICIENT_PERMISSIONS',
    10 => 'ERROR_TOO_MANY_REQUESTS',
    11 => 'ERROR_SERVER_DISCONNECTED',
    12 => 'ERROR_LANGUAGE_NOT_SUPPORTED',
    13 => 'ERROR_LANGUAGE_UNAVAILABLE',
    14 => 'ERROR_CANNOT_CHECK_SUPPORT',
    _ => 'ERROR_CODE_$code',
  };
}

/// 宿主语音能力投影（fail-closed：缺字段即不可用，不猜测）。
class VoiceCapabilities {
  /// 宿主是否真的挂了 speech 能力并成功投影。
  final bool supported;

  /// 不支持时的稳定原因码（用于 UI 提示，绝不带路径/凭据）。
  final String reason;

  /// 录音限制（来自宿主 /catalog；默认保守，不冒充已验证）。
  final int maxAudioBytes;
  final int maxDurationSeconds;

  final List<VoiceProviderInfo> providers;

  const VoiceCapabilities({
    this.supported = false,
    this.reason = 'not-projected',
    this.maxAudioBytes = 0,
    this.maxDurationSeconds = 0,
    this.providers = const [],
  });

  factory VoiceCapabilities.fromJson(Map<String, dynamic>? json) {
    if (json == null || json['supported'] != true) {
      return VoiceCapabilities(
        reason: json?['reason']?.toString() ?? 'not-projected',
      );
    }
    final providers = <VoiceProviderInfo>[];
    final raw = json['providers'];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map<String, dynamic>) {
          providers.add(VoiceProviderInfo.fromJson(item));
        }
      }
    }
    return VoiceCapabilities(
      supported: true,
      maxAudioBytes: (json['maxAudioBytes'] is num)
          ? (json['maxAudioBytes'] as num).toInt()
          : 0,
      maxDurationSeconds: (json['maxDurationSeconds'] is num)
          ? (json['maxDurationSeconds'] as num).toInt()
          : 0,
      providers: providers,
    );
  }

  /// 某方式在当前投影下的可用性（契约）。
  ///
  /// [system] 是手机侧能力，必须单独传入；宿主投影不支持时 host/cloud 不可用，
  /// 但**不影响**系统方式。缺 [system] 时系统方式 fail-closed 为 unavailable。
  VoiceAvailability availabilityFor(
    VoiceMethod method, {
    VoiceSystemCapability? system,
  }) {
    switch (method) {
      case VoiceMethod.system:
        // 系统识别不依赖宿主 speech 能力；只看手机侧实测能力，且永远是 unverified。
        return (system ?? const VoiceSystemCapability()).availability;
      case VoiceMethod.hostLocal:
        if (!supported) return VoiceAvailability.unavailable;
        final local = providerOf(method);
        if (local == null) return VoiceAvailability.unavailable;
        // 宿主显式标记不可用（如电脑端未启用语音服务）→ 不得降级成「需准备」。
        if (local.available == false) return VoiceAvailability.unavailable;
        // provider 存在但未 ready/standby（含 unknown）→ 需准备，不是「可用」。
        return local.isPrepared
            ? VoiceAvailability.available
            : VoiceAvailability.needsPreparation;
      case VoiceMethod.deepSeekCloud:
        if (!supported) return VoiceAvailability.unavailable;
        final cloud = providerOf(method);
        if (cloud == null) return VoiceAvailability.unavailable;
        if (cloud.available == false) return VoiceAvailability.unavailable;
        // 云端只看凭据配置三态：true 可用 / false 明确不可用 / 缺失（旧宿主）未验证。
        switch (cloud.configured) {
          case true:
            return VoiceAvailability.available;
          case false:
            return VoiceAvailability.unavailable;
          case null:
            return VoiceAvailability.unverified;
        }
    }
  }

  /// 按方式取宿主 provider 投影（不存在为 null；不按名称/位置猜）。
  VoiceProviderInfo? providerOf(VoiceMethod method) {
    final id = method.hostProviderId;
    if (id == null) return null;
    for (final p in providers) {
      if (p.id == id) return p;
    }
    return null;
  }

  /// 录音上限（字节）：宿主投影缺失时回退保守默认，绝不放大。
  int get effectiveMaxAudioBytes =>
      maxAudioBytes > CanonicalWav.headerBytes + 2
          ? maxAudioBytes
          : 4 * 1024 * 1024;

  /// 录音上限（秒）：宿主投影缺失时回退 120 秒。
  int get effectiveMaxDurationSeconds =>
      maxDurationSeconds > 0 ? maxDurationSeconds : 120;

  /// 云端方式还要叠加 DeepSeek 官方上限（120 秒）——两种方式取更严者。
  int maxDurationFor(VoiceMethod method) {
    final host = effectiveMaxDurationSeconds;
    return method == VoiceMethod.deepSeekCloud && host > 120 ? 120 : host;
  }

  /// 云端方式还要叠加 DeepSeek 官方上限（8 MiB）——两种方式取更严者。
  int maxAudioBytesFor(VoiceMethod method) {
    final host = effectiveMaxAudioBytes;
    const cloudMax = 8 * 1024 * 1024;
    return method == VoiceMethod.deepSeekCloud && host > cloudMax
        ? cloudMax
        : host;
  }
}

/// 一次转写结果（只含文字与时长元数据，不含音频/凭据）。
class VoiceTranscript {
  final String text;
  final double audioSeconds;
  final double inferenceSeconds;

  const VoiceTranscript({
    required this.text,
    this.audioSeconds = 0,
    this.inferenceSeconds = 0,
  });
}

/// 语音会话状态。
enum VoiceSessionPhase {
  idle,
  recording,
  recognizing,

  /// 后台/来电中断后等待用户选择「识别已录段落」或「丢弃」。
  awaitingDecision,
  ;

  String get wireName => switch (this) {
        VoiceSessionPhase.idle => 'idle',
        VoiceSessionPhase.recording => 'recording',
        VoiceSessionPhase.recognizing => 'recognizing',
        VoiceSessionPhase.awaitingDecision => 'awaitingDecision',
      };
}

/// 失败/提示原因码（稳定、可本地化，不含敏感信息）。
enum VoiceReason {
  none,
  permissionDenied,
  recordingCancelled,
  audioTooLong,
  audioInvalid,
  recognitionFailed,
  methodUnavailable,
  backgrounded,
  serviceInterrupted,
  notVerified,

  /// 云端无凭据 / 凭据无效（宿主的 `credentials-missing`/`credentials-invalid`）。
  credentialsMissing,

  /// 宿主 provider 未准备好（`provider-unprepared`）：先准备再录。
  providerUnprepared,

  /// 宿主并发或识别服务忙（`busy` / ERROR_RECOGNIZER_BUSY）。
  busy,
  ;

  String get wireName => switch (this) {
        VoiceReason.none => 'none',
        VoiceReason.permissionDenied => 'permissionDenied',
        VoiceReason.recordingCancelled => 'recordingCancelled',
        VoiceReason.audioTooLong => 'audioTooLong',
        VoiceReason.audioInvalid => 'audioInvalid',
        VoiceReason.recognitionFailed => 'recognitionFailed',
        VoiceReason.methodUnavailable => 'methodUnavailable',
        VoiceReason.backgrounded => 'backgrounded',
        VoiceReason.serviceInterrupted => 'serviceInterrupted',
        VoiceReason.notVerified => 'notVerified',
        VoiceReason.credentialsMissing => 'credentialsMissing',
        VoiceReason.providerUnprepared => 'providerUnprepared',
        VoiceReason.busy => 'busy',
      };

  /// 宿主语音端点错误码 → 稳定的 App 原因码（契约）。
  ///
  /// 只认稳定码；未知/缺失一律 [recognitionFailed]（不解析自由文本，不切换方式）。
  static VoiceReason fromHostError(String? code) => switch (code) {
        'speech-service-missing' ||
        'snapshot-unavailable' ||
        'projection-failed' ||
        'unknown-provider' ||
        'provider-not-preparable' =>
          VoiceReason.methodUnavailable,
        'invalid-audio' => VoiceReason.audioInvalid,
        'audio-too-long' || 'audio-too-large' => VoiceReason.audioTooLong,
        'provider-unprepared' => VoiceReason.providerUnprepared,
        'busy' => VoiceReason.busy,
        'credentials-missing' || 'credentials-invalid' =>
          VoiceReason.credentialsMissing,
        'upstream-busy' ||
        'upstream-timeout' ||
        'transcription-failed' =>
          VoiceReason.recognitionFailed,
        // cancel-timeout 只提示，不改状态（契约）。
        'cancel-timeout' => VoiceReason.none,
        _ => VoiceReason.recognitionFailed,
      };

  /// 原生系统识别事件码 → 原因码（契约；绝不透传系统原文）。
  static VoiceReason fromSystemErrorCode(String? code) => switch (code) {
        'permission' => VoiceReason.permissionDenied,
        'audio' => VoiceReason.audioInvalid,
        'busy' => VoiceReason.busy,
        'no-match' || 'timeout' || 'network' || 'system' || null =>
          VoiceReason.recognitionFailed,
        _ => VoiceReason.recognitionFailed,
      };
}

/// 识别器抛出的稳定失败（传输层只给原因码；绝不携带音频/凭据/上游原文）。
class VoiceRecognizerFailure implements Exception {
  final VoiceReason reason;

  const VoiceRecognizerFailure(this.reason);

  @override
  String toString() => 'VoiceRecognizerFailure(${reason.wireName})';
}

/// 语音会话状态机（同步、无 I/O；I/O 由调用方注入）。
///
/// 不在本类持有音频字节：调用方只在内存里短暂持有，失败段落的保留由调用方按
/// [retainFailedClip] 决定，本类只给状态与原因。
class VoiceSession {
  VoiceSessionPhase _phase = VoiceSessionPhase.idle;
  VoiceReason _reason = VoiceReason.none;
  VoiceMethod method;
  final bool retainFailedClip;

  VoiceSession({
    this.method = VoiceMethod.system,
    this.retainFailedClip = true,
  });

  VoiceSessionPhase get phase => _phase;
  VoiceReason get reason => _reason;

  /// 开始录音：只在 idle/awaitingDecision 时可开始（后者视为用户丢弃旧段后重来）。
  bool start() {
    if (_phase != VoiceSessionPhase.idle &&
        _phase != VoiceSessionPhase.awaitingDecision) {
      return false;
    }
    _phase = VoiceSessionPhase.recording;
    _reason = VoiceReason.none;
    return true;
  }

  /// 录音结束 → 进入识别。
  bool stop() {
    if (_phase != VoiceSessionPhase.recording) return false;
    _phase = VoiceSessionPhase.recognizing;
    _reason = VoiceReason.none;
    return true;
  }

  /// 用户取消：回到 idle，销毁当前段落语义。
  bool cancel() {
    if (_phase == VoiceSessionPhase.idle) return false;
    _phase = VoiceSessionPhase.idle;
    _reason = VoiceReason.recordingCancelled;
    return true;
  }

  /// 后台/来电/服务中断：停录并等待用户决定，绝不自动上传。
  bool interrupt() {
    if (_phase == VoiceSessionPhase.idle) return false;
    _phase = VoiceSessionPhase.awaitingDecision;
    _reason = VoiceReason.backgrounded;
    return true;
  }

  /// 成功：回到 idle。
  void succeed() {
    _phase = VoiceSessionPhase.idle;
    _reason = VoiceReason.none;
  }

  /// 失败：按配置保留段落回到 awaitingDecision，否则回 idle。
  bool fail(VoiceReason reason) {
    if (_phase == VoiceSessionPhase.idle) return false;
    _reason = reason;
    _phase = retainFailedClip
        ? VoiceSessionPhase.awaitingDecision
        : VoiceSessionPhase.idle;
    return true;
  }

  /// 用户选择「重试」当前保留段落 → 进入识别。
  bool retry() {
    if (_phase != VoiceSessionPhase.awaitingDecision) return false;
    _phase = VoiceSessionPhase.recognizing;
    _reason = VoiceReason.none;
    return true;
  }

  /// 用户选择「丢弃」当前保留段落 → 回到 idle。
  bool discard() {
    if (_phase != VoiceSessionPhase.awaitingDecision) return false;
    _phase = VoiceSessionPhase.idle;
    _reason = VoiceReason.recordingCancelled;
    return true;
  }

  /// 用户切换方式：识别中/保留段落时不允许切换（避免把音频送到未确认的服务）。
  bool selectMethod(VoiceMethod next) {
    if (_phase == VoiceSessionPhase.recording ||
        _phase == VoiceSessionPhase.recognizing ||
        _phase == VoiceSessionPhase.awaitingDecision) {
      return false;
    }
    method = next;
    return true;
  }
}

/// 草稿编辑结果。
class DraftEdit {
  final String text;
  final int cursor;
  final int insertedLength;

  const DraftEdit({
    required this.text,
    required this.cursor,
    this.insertedLength = 0,
  });
}

/// 把识别文字插入草稿的当前光标位置（有选区则替换选区），保留其余内容。
///
/// 不做 trim / 不加空格 / 不发送；发送始终是用户显式动作。
DraftEdit applyTranscriptToDraft({
  required String draft,
  required int selectionStart,
  required int selectionEnd,
  required String transcript,
}) {
  final start = selectionStart.clamp(0, draft.length).toInt();
  final end = selectionEnd.clamp(start, draft.length).toInt();
  final updated = draft.replaceRange(start, end, transcript);
  return DraftEdit(
    text: updated,
    cursor: start + transcript.length,
    insertedLength: transcript.length,
  );
}

/// 跨会话/跨连接代守卫（契约）：识别结果只有「录音开始时捕获的会话 + 连接代」
/// 与当前完全一致时才允许插入草稿；否则丢弃，不写回旧会话。
bool voiceTranscriptStillValid({
  required String? capturedSessionId,
  required String? currentSessionId,
  required int capturedConnectionEpoch,
  required int currentConnectionEpoch,
}) =>
    capturedSessionId != null &&
    capturedSessionId == currentSessionId &&
    capturedConnectionEpoch == currentConnectionEpoch;

/// 构造规范 16kHz 单声道 PCM16 WAV（录音结束后才调用）。
///
/// 只接受偶数长度的 PCM16 样本；长度上限按字节数换算并显式拒绝。
/// 返回的字节可直接交给宿主 speechToText 的 transcribe；本函数不做网络与持久化。
class CanonicalWav {
  static const int headerBytes = 44;
  static const int sampleRate = 16000;
  static const int bytesPerSample = 2;
  static const int channels = 1;

  /// 构造 WAV；[pcm16le] 必须是小端 PCM16 单声道、16kHz 采样。
  static List<int> build(List<int> pcm16le, {int maxBytes = 4 * 1024 * 1024}) {
    if (pcm16le.length.isOdd) {
      throw ArgumentError('PCM16 samples must have even byte length');
    }
    final dataLen = pcm16le.length;
    final total = headerBytes + dataLen;
    if (total > maxBytes) {
      throw ArgumentError('Audio exceeds configured byte limit');
    }
    final byteRate = sampleRate * channels * bytesPerSample; // 32000
    final out = <int>[
      0x52, 0x49, 0x46, 0x46, // RIFF
      ..._u32(total - 8),
      0x57, 0x41, 0x56, 0x45, // WAVE
      0x66, 0x6D, 0x74, 0x20, // fmt
      ..._u32(16), // PCM chunk size
      0x01, 0x00, // PCM format
      0x01, 0x00, // mono
      ..._u32(sampleRate),
      ..._u32(byteRate),
      0x02, 0x00, // block align
      0x10, 0x00, // bits per sample
      0x64, 0x61, 0x74, 0x61, // data
      ..._u32(dataLen),
      ...pcm16le,
    ];
    return out;
  }

  /// 校验宿主契约要求的规范 WAV（与 DSH validateWave 同规则）。
  static double validate(List<int> wav, {int maxDurationSeconds = 120}) {
    if (wav.length < 46 || _ascii(wav, 0, 4) != 'RIFF' ||
        _ascii(wav, 8, 12) != 'WAVE' || _ascii(wav, 12, 16) != 'fmt ') {
      throw ArgumentError('Audio must be a canonical 16 kHz mono PCM16 WAV recording');
    }
    if (_u32At(wav, 16) != 16 ||
        _u16At(wav, 20) != 1 || _u16At(wav, 22) != 1 ||
        _u32At(wav, 24) != 16000 || _u32At(wav, 28) != 32000 ||
        _u16At(wav, 32) != 2 || _u16At(wav, 34) != 16 ||
        _ascii(wav, 36, 40) != 'data' ||
        _u32At(wav, 4) != wav.length - 8 ||
        _u32At(wav, 40) != wav.length - 44 ||
        (wav.length - 44).isOdd) {
      throw ArgumentError('Audio must be a canonical 16 kHz mono PCM16 WAV recording');
    }
    final seconds = (wav.length - 44) / 32000;
    if (seconds > maxDurationSeconds) {
      throw ArgumentError('Audio exceeds $maxDurationSeconds seconds');
    }
    return seconds;
  }

  static List<int> _u32(int v) => [
        v & 0xff,
        (v >> 8) & 0xff,
        (v >> 16) & 0xff,
        (v >> 24) & 0xff,
      ];

  static int _u16At(List<int> b, int i) => b[i] | (b[i + 1] << 8);

  static int _u32At(List<int> b, int i) =>
      b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);

  static String _ascii(List<int> b, int from, int to) => String.fromCharCodes(
        b.sublist(from, to),
      );
}

/// 识别持久化偏好（只存选中的方式 key，不存凭据/音频）。
class VoicePreference {
  /// （2026-12-03 用户裁决）：默认方式由「系统识别」改为 DeepSeek 云端 ASR。
  ///
  /// 理由：国行 ROM/部分机型的系统识别服务不可用（实机小米 14 上识别服务被指向 TTS，
  /// 调用即 `ERROR_INSUFFICIENT_PERMISSIONS(9)`），而  后云端 ASR 不再依赖宿主
  /// `speechToText`；用户只需在电脑端配置 `DEEPSEEK_API_KEY`。系统识别降为可选方式。
  static const String defaultKey = 'deepseek-cloud';

  /// 默认方式的强类型常量（缺失/未知偏好都回落到它，不再回落系统识别）。
  static const VoiceMethod defaultMethod = VoiceMethod.deepSeekCloud;

  /// 解析未知值为 null；调用方用 [defaultMethod] 兜底，不猜测。
  static VoiceMethod? parseStored(String? raw) => VoiceMethod.fromStorageKey(raw);

  static String serialize(VoiceMethod method) => method.storageKey;
}

/// 识别传输的抽象接口（由具体 UI 注入系统通道 / 宿主桥实现）。
///
/// 关键：本接口**只**返回文字与时长，不接受/返回凭据；[wav] 是内存中的临时字节，
/// 实现方不得持久化，也不得自动发送。
abstract class VoiceRecognizer {
  Future<VoiceTranscript> recognize(
    VoiceMethod method,
    List<int> wav, {
    String? language,
  });
}

/// 一次会话的结果（供 UI 决定如何提示；不含音频）。
class VoiceAttemptResult {
  final bool ok;
  final VoiceReason reason;
  final VoiceTranscript? transcript;

  const VoiceAttemptResult._(this.ok, this.reason, this.transcript);

  factory VoiceAttemptResult.success(VoiceTranscript t) =>
      VoiceAttemptResult._(true, VoiceReason.none, t);
  factory VoiceAttemptResult.failure(VoiceReason r) =>
      VoiceAttemptResult._(false, r, null);
}

/// 语音会话控制器：协调状态机 + 临时音频段 + 注入的识别器。
///
/// 强制不变量（评论 4237）：
/// - 失败不自动切换服务：始终用会话选中的 method 重试；
/// - 后台/来电停录、不后台上传；回前台仅由用户 trigger 重试或丢弃；
/// - 音频段只在内存保留，从不写日志/事件/附件；不自动发送识别结果。
class VoiceController {
  final VoiceRecognizer recognizer;
  final VoiceSession session;
  final VoiceCapabilities capabilities;
  final VoiceSystemCapability system;

  /// 当前保留的 WAV 段（只在内存，失败/中断供用户决定）。
  List<int>? _retainedWav;
  String? _retainedLanguage;

  /// 识别代（契约）：任何使当前识别失效的动作都递增；迟到的成功结果
  /// 只有 generation 未变时才允许写入状态/返回成功。
  int _generation = 0;

  /// 最近一次失败的原因（供 UI 显示状态；成功/重试时清 none）。
  VoiceReason _lastFailure = VoiceReason.none;

  VoiceController({
    required this.recognizer,
    required this.capabilities,
    required this.system,
    VoiceMethod method = VoiceMethod.system,
    bool retainFailedClip = true,
  }) : session = VoiceSession(
          method: method,
          retainFailedClip: retainFailedClip,
        );

  /// 当前是否仍保留一段音频（供 UI 显示「重试/丢弃」）。
  bool get hasRetainedClip => _retainedWav != null;

  /// 最近一次失败原因（成功后回 [VoiceReason.none]）。
  VoiceReason get lastFailure => _lastFailure;

  /// 当前方式是否可用（fail-closed）。
  VoiceAvailability get availability =>
      capabilities.availabilityFor(session.method, system: system);

  /// 本次录音的硬上限（秒）：系统方式与宿主方式都按 catalog 收敛。
  int get maxDurationSeconds => capabilities.maxDurationFor(session.method);

  /// 本次录音的硬上限（字节）：云端叠加 DeepSeek 8 MiB。
  int get maxAudioBytes => capabilities.maxAudioBytesFor(session.method);

  /// 开始录音：使上一次识别失效并回到 recording。
  bool start() {
    _generation++;
    _lastFailure = VoiceReason.none;
    return session.start();
  }

  /// 录音结束：缓存规范 WAV 并进入识别。
  ///
  /// [wav] 必须是 16kHz 单声道 PCM16 WAV；调用方负责用 [CanonicalWav] 构造。
  /// 不在本类写盘或发消息。
  Future<VoiceAttemptResult> finishRecording(
    List<int> wav, {
    String? language,
  }) async {
    _generation++;
    if (!session.stop()) {
      return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
    }
    double seconds;
    try {
      // 先按 WAV 形状校验（不含时长），再按 catalog 上限判「超长」与「格式非法」。
      seconds = CanonicalWav.validate(wav, maxDurationSeconds: 24 * 3600);
    } on ArgumentError {
      session.fail(VoiceReason.audioInvalid);
      _lastFailure = VoiceReason.audioInvalid;
      return VoiceAttemptResult.failure(VoiceReason.audioInvalid);
    }
    if (seconds > maxDurationSeconds) {
      session.fail(VoiceReason.audioTooLong);
      _lastFailure = VoiceReason.audioTooLong;
      return VoiceAttemptResult.failure(VoiceReason.audioTooLong);
    }
    _retainedWav = wav;
    _retainedLanguage = language;
    return _recognizeRetained();
  }

  /// 系统识别：音频由系统识别服务采集，本层**不持有段落**（契约）。
  ///
  /// [listen] 由调用方发起 `SpeechRecognizer` 并返回最终文字；失败抛
  /// [VoiceRecognizerFailure]（或任意异常 → recognitionFailed）。
  Future<VoiceAttemptResult> recognizeSystem(
    Future<VoiceTranscript> Function() listen,
  ) async {
    _generation++;
    final generation = _generation;
    _lastFailure = VoiceReason.none;
    if (!session.stop()) {
      return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
    }
    if (availability == VoiceAvailability.unavailable) {
      session.fail(VoiceReason.methodUnavailable);
      _lastFailure = VoiceReason.methodUnavailable;
      return VoiceAttemptResult.failure(VoiceReason.methodUnavailable);
    }
    try {
      final t = await listen();
      if (generation != _generation) {
        // 已取消/已换段：丢弃迟到结果，不改状态、不动别人的段。
        return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
      }
      session.succeed();
      _clearClip();
      return VoiceAttemptResult.success(t);
    } catch (e) {
      final reason = e is VoiceRecognizerFailure
          ? e.reason
          : VoiceReason.recognitionFailed;
      if (generation == _generation) {
        session.fail(reason);
        _lastFailure = reason;
      }
      return VoiceAttemptResult.failure(reason);
    }
  }

  /// 识别当前保留段（仅用户显式触发；失败/中断后使用）。
  Future<VoiceAttemptResult> retryRetained() async {
    if (_retainedWav == null || !session.retry()) {
      return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
    }
    _generation++;
    _lastFailure = VoiceReason.none;
    return _recognizeRetained();
  }

  Future<VoiceAttemptResult> _recognizeRetained() async {
    final wav = _retainedWav;
    if (wav == null) {
      return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
    }
    if (availability == VoiceAvailability.unavailable) {
      session.fail(VoiceReason.methodUnavailable);
      _lastFailure = VoiceReason.methodUnavailable;
      return VoiceAttemptResult.failure(VoiceReason.methodUnavailable);
    }
    // 捕获选中方式；重试不会换成其他服务（即使当前方式失败）。
    final pinned = session.method;
    final generation = _generation;
    try {
      final t = await recognizer.recognize(
        pinned,
        wav,
        language: _retainedLanguage,
      );
      if (generation != _generation) {
        // 迟到成功：cancel/discard/interrupt/新录音已经让这次识别失效。
        return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
      }
      session.succeed();
      _clearClip();
      return VoiceAttemptResult.success(t);
    } catch (e) {
      // 不记录异常详情（可能含凭据/音频）；只给稳定原因码。
      final reason = e is VoiceRecognizerFailure
          ? e.reason
          : VoiceReason.recognitionFailed;
      if (generation != _generation) {
        return VoiceAttemptResult.failure(VoiceReason.recordingCancelled);
      }
      session.fail(reason);
      _lastFailure = reason;
      return VoiceAttemptResult.failure(reason);
    }
  }

  /// 后台/来电中断：停录进入等待决定；绝不自动上传/识别。
  void interruptForBackground() {
    _generation++;
    if (session.interrupt()) {
      // 保留录音中的段（若已缓存），等待用户回前台选择识别或丢弃。
    }
  }

  /// 中断时保留**已录段落但不识别**：进入等待决定，供用户回前台选择
  /// 「识别已录内容」（[retryRetained]）或丢弃（[discard]）。
  ///
  /// 与 [interruptForBackground] 的区别：这里拿到的是采集停止前的完整字节，
  /// 所以可以在用户确认后按同一方式送识别（仍不自动上传）。
  void retainInterruptedClip(List<int> wav, {String? language}) {
    _generation++;
    _retainedWav = wav;
    _retainedLanguage = language;
    _lastFailure = VoiceReason.backgrounded;
    session.interrupt();
  }

  /// 用户取消：清空保留段，回 idle。
  void cancel() {
    _generation++;
    _lastFailure = VoiceReason.none;
    session.cancel();
    _clearClip();
  }

  /// 用户丢弃保留段：清空，回 idle。
  void discard() {
    _generation++;
    _lastFailure = VoiceReason.none;
    session.discard();
    _clearClip();
  }

  /// 切换识别方式（只在 idle 允许）；换方式后旧段落一律丢弃，避免送错服务。
  bool selectMethod(VoiceMethod method) {
    if (!session.selectMethod(method)) return false;
    _generation++;
    _lastFailure = VoiceReason.none;
    _clearClip();
    return true;
  }

  void _clearClip() {
    _retainedWav = null;
    _retainedLanguage = null;
  }
}
