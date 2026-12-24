// 语音输入的流程编排（UI 之下、领域层之上；无 Widget，可在纯测试里驱动）。
//
// 职责：
// - 读 catalog（权威上限/准备/凭据三态）→ 权限 → 录音或系统识别 → 转写 → 回调结果；
// - 准备流程（用户确认后才 prepare、轮询、显式取消）；
// - 云端首次告知（只存布尔）、失败不自动切换方式、后台/来电中断进入等待决定；
// - 音频只在本对象内存里过一手：成功后立刻丢，取消/丢弃/离开页面即释放。
//
// 不做：不发送消息、不写日志/事件/附件、不落盘、不持有 Key。
import 'dart:async';

import 'package:flutter/foundation.dart';

import 'api.dart';
import 'voice_host_recognizer.dart';
import 'voice_input.dart';
import 'voice_native.dart';
import 'voice_prefs.dart';

/// UI 可见阶段（契约 的用户可见状态机；系统权限弹窗由平台承担）。
enum VoiceUiPhase {
  idle,

  /// 已点麦克风、正在做 catalog/权限/原生启动等异步准备；此阶段也可能被后台打断。
  starting,
  preparing,
  recording,
  recognizing,

  /// 失败/中断后等待用户决定（宿主方式有保留段；系统方式只能重新录音）。
  awaitingDecision,
}

/// 点麦克风的结果（UI 据此给不同提示/弹窗）。
enum VoiceStartOutcome {
  started,
  permissionDenied,
  permissionPermanentlyDenied,
  needsPreparation,
  needsCloudConsent,
  cloudNotConfigured,
  unavailable,
  busy,
  failed,

  /// 启动途中被切后台/取消：什么都没启动（或已立即取消），UI 不需要再提示。
  abortedByBackground,
}

class VoiceFlow extends ChangeNotifier {
  /// 进程内实例序号：与轮次代次拼成原生会话 id（`<instance>:<generation>`）。
  ///
  /// 每个 ChatScreen 各建一个 VoiceFlow；会话 id 让原生侧能区分「谁的会话」，
  /// 旧轮次/另一个实例的迟到事件与 abort 都不会误伤（ 并发 P1）。
  static int _instanceSeq = 0;

  final Api api;
  final VoicePlatform platform;
  final VoicePrefs prefs;
  final VoiceRecognizer? recognizerOverride;

  /// 准备状态轮询间隔（生产 1 s，测试注入更短）。
  final Duration pollInterval;

  /// 准备轮询最长时长（生产 30 min，契约）。
  final Duration prepareTimeout;

  /// catalog 连续失败后的退避窗口（）。
  ///
  /// 失败后在窗口内不再自动重试（不按 3 秒轮询刷宿主日志）；用户进入设置/语音面板
  /// 或手动点「刷新状态」时走 `refreshCatalog(force: true)` 立即重试。
  final Duration catalogRetryInterval;

  /// 可注入时钟（测试用假时钟断言退避；生产用 [DateTime.now]）。
  final DateTime Function() clock;

  VoiceFlow({
    required this.api,
    required this.platform,
    this.prefs = const VoicePrefs(),
    this.recognizerOverride,
    this.pollInterval = const Duration(seconds: 1),
    this.prepareTimeout = const Duration(minutes: 30),
    this.catalogRetryInterval = const Duration(seconds: 30),
    DateTime Function()? clock,
  }) : clock = clock ?? DateTime.now {
    _recognizer = recognizerOverride ?? VoiceHostRecognizer(api);
  }

  final String _instanceId = 'vf${++_instanceSeq}';

  late final VoiceRecognizer _recognizer;
  StreamSubscription<VoiceNativeEvent>? _sub;

  VoiceCapabilities _caps = const VoiceCapabilities();
  VoiceSystemCapability _system = const VoiceSystemCapability();
  VoiceMethod _method = VoicePreference.defaultMethod;
  VoiceController? _controller;

  /// `_controller` 的归属代次（0 = 无）；旧轮清理不得动别人的 controller。
  int _controllerGeneration = 0;
  VoiceUiPhase _phase = VoiceUiPhase.idle;
  VoiceReason _reason = VoiceReason.none;
  double _level = 0;
  bool _stopping = false;
  bool _disposed = false;

  /// 是否在前台（由 UI 生命周期驱动；start 的每个 await 之后都要复核）。
  bool _foreground = true;
  int _prepareToken = 0;
  int _flowGeneration = 0;

  /// 原生会话归属：最近一次占用原生（录音 / 系统识别）的代次；0 = 无会话。
  ///
  /// 只有归属代次自己的清理才允许 abort/cancel 原生：旧轮的迟到清理绝不停掉新一轮。
  int _nativeGeneration = 0;

  /// 本实例当前应接受事件、可停止的原生会话 id；null = 本实例没有持有会话。
  ///
  /// 原生事件只有「带 id 且等于它」才接受；旧原生不带 id → 仍按原语义接受（兼容）。
  String? _liveSessionId;

  /// 原生启动串行闸门：上一轮原生启动（含其 stale 清理）真正 settle 前，
  /// 下一轮不得占用原生，避免「旧轮取消掉新轮会话」的竞态（Dart 层序列化，
  /// 不引入原生会话 ID、不改通道协议）。
  Future<void> _nativeStartBarrier = Future<void>.value();
  Timer? _autoStop;
  Timer? _pollTimer;
  Completer<void>? _pollWait;
  Completer<VoiceTranscript>? _systemResult;

  /// `_systemResult` 的归属代次（0 = 无）；只有归属轮次能完成它。
  int _systemGeneration = 0;

  /// 最近一次系统识别失败的诊断快照（；成功后/新录音时清空）。
  VoiceFailureDetails? _failureDetails;

  /// catalog 失败退避状态（）：失败时间 + 当前是否不可用 + 稳定原因。
  bool _catalogUnavailable = false;
  DateTime? _catalogFailedAt;

  /// 方式偏好跨页变更监听（设置页写入 → 本实例在 idle 时立即跟上）。
  VoidCallback? _methodRevisionListener;

  /// 原生能力探测的有界等待（通道缺失/挂起时 fail-closed，且可在 dispose 时取消）。
  Timer? _capabilityTimer;
  Completer<VoiceNativeCapability?>? _capabilityWait;

  /// 转写成功（UI 负责插入光标/选区；**不发送**）。
  void Function(VoiceTranscript transcript)? onTranscript;

  /// 失败/中断（reason 为稳定码；UI 按 reason 给文案）。
  void Function(VoiceReason reason)? onFailure;

  /// 状态变化（测试可直接挂回调；Widget 用 [ListenableBuilder] 监听本对象）。
  void Function()? onChange;

  VoiceCapabilities get capabilities => _caps;
  VoiceSystemCapability get systemCapability => _system;
  VoiceMethod get method => _method;
  VoiceUiPhase get phase => _phase;
  VoiceReason get reason => _reason;
  double get level => _level;
  bool get isRecording => _phase == VoiceUiPhase.recording;

  /// 最近一次系统识别失败的诊断快照（无失败 → null）。
  VoiceFailureDetails? get failureDetails => _failureDetails;
  bool get isBusy =>
      _phase == VoiceUiPhase.starting ||
      _phase == VoiceUiPhase.recognizing ||
      _phase == VoiceUiPhase.preparing;

  /// 当前方式的可用性（catalog + 系统能力，fail-closed）。
  VoiceAvailability get availability => capsFor(_method);

  /// 指定方式的可用性（方式面板逐项展示）。
  VoiceAvailability capsFor(VoiceMethod m) =>
      _caps.availabilityFor(m, system: _system);

  /// 当前方式的宿主 provider 投影（可能为 null）。
  VoiceProviderInfo? get provider => _caps.providerOf(_method);

  /// 当前方式录音上限（秒；系统方式也按 catalog 收敛，缺省 120）。
  int get maxDurationSeconds => _caps.maxDurationFor(_method);

  bool get hasRetainedClip => _controller?.hasRetainedClip ?? false;

  /// 本轮的原生会话 id（实例内单调，跨实例不重复）。
  String _sessionIdFor(int generation) => '$_instanceId:$generation';

  /// 读取记住的方式（未知/缺失 → 云端默认，）并刷新能力。
  Future<void> init() async {
    _method = await prefs.loadMethod();
    // 设置页写入方式后，本实例（会话页）在 idle 时立刻跟上，
    // 避免「设置说电脑端、语音面板还在系统」的双真相。
    if (_methodRevisionListener == null) {
      void listener() => _onMethodPreferenceChanged();
      _methodRevisionListener = listener;
      VoicePrefs.methodRevision.addListener(listener);
    }
    await refreshSystemCapability();
    _ensureEventSubscription();
    // 进入会话/设置（init）拉一次：首次总是现取，不受退避影响。
    await refreshCatalog(force: true);
  }

  void _onMethodPreferenceChanged() {
    if (_disposed) return;
    if (_phase != VoiceUiPhase.idle) return;
    unawaited(_reloadMethodFromPrefs());
  }

  Future<void> _reloadMethodFromPrefs() async {
    final next = await prefs.loadMethod();
    if (_disposed || _phase != VoiceUiPhase.idle || next == _method) return;
    _method = next;
    _reason = VoiceReason.none;
    _failureDetails = null;
    _notify();
  }

  /// 只在原生通道确实存在时订阅事件流。
  ///
  /// 理由：`EventChannel.receiveBroadcastStream()` 在无实现时会经
  /// `FlutterError.reportError` 报「MissingPluginException」（旧包/非 Android/单测环境），
  /// 而这属于可预期的「没有原生语音通道」，不该污染错误上报。
  void _ensureEventSubscription() {
    if (_sub != null || !_system.platformAvailable) return;
    // 订阅应用级中枢而不是平台缝：原生 EventChannel 只有单个 sink，
    // 每个 VoiceFlow 各自 listen/cancel 会覆盖/清空它（跨页面丢事件）。
    _sub = voiceEventHubFor(platform).events.listen(
      _onNativeEvent,
      onError: (_) {},
    );
  }

  /// catalog 是否处于失败退避窗口内（窗口内不发请求，直接复用缓存状态）。
  bool get catalogBackoffActive {
    final at = _catalogFailedAt;
    return _catalogUnavailable &&
        at != null &&
        clock().difference(at) < catalogRetryInterval;
  }

  /// 刷新 catalog（失败 → fail-closed，不缓存旧 true）。
  ///
  /// [force] 为 false 时若刚失败且仍在退避窗口内，直接复用缓存的失败态，不重复请求
  // 宿主（：消除不可用时的周期性重试/WARN 刷屏）。
  Future<void> refreshCatalog({bool force = false}) async {
    _caps = await _fetchCatalog(force: force);
    _notify();
  }

  Future<VoiceCapabilities> _fetchCatalog({bool force = false}) async {
    if (!force && catalogBackoffActive) return _caps;
    try {
      final caps = await api.voiceCatalog();
      _catalogUnavailable = !caps.supported;
      _catalogFailedAt = _catalogUnavailable ? clock() : null;
      return caps;
    } catch (_) {
      _catalogUnavailable = true;
      _catalogFailedAt = clock();
      return const VoiceCapabilities(reason: 'voice-unavailable');
    }
  }

  /// start 里的 catalog 刷新：陈旧轮次的迟到结果（含失败）不得覆盖新一轮的能力快照。
  Future<void> _refreshCatalogFor(int generation) async {
    final caps = await _fetchCatalog(force: false);
    if (_disposed || generation != _flowGeneration) return;
    _caps = caps;
    _notify();
  }

  Future<void> refreshSystemCapability() async {
    // 原生能力探测必须有界：通道缺失/挂起时不能卡住设置页或开录流程（fail-closed）。
    // 用可取消的 Timer 而不是 Future.timeout：dispose 时能清掉悬挂定时器
    // （widget 测试对「树销毁后仍有 pending timer」是硬失败）。
    _capabilityTimer?.cancel();
    final previous = _capabilityWait;
    if (previous != null && !previous.isCompleted) previous.complete(null);
    final completer = Completer<VoiceNativeCapability?>();
    _capabilityWait = completer;
    _capabilityTimer = Timer(const Duration(seconds: 3), () {
      if (!completer.isCompleted) completer.complete(null);
    });
    unawaited(
      platform.capability().then((value) {
        if (!completer.isCompleted) completer.complete(value);
      }).catchError((Object _) {
        if (!completer.isCompleted) completer.complete(null);
      }),
    );
    final native = await completer.future;
    if (identical(_capabilityWait, completer)) {
      _capabilityWait = null;
      _capabilityTimer?.cancel();
      _capabilityTimer = null;
    }
    if (_disposed) return;
    _system = (native ?? const VoiceNativeCapability()).toSystemCapability();
    _notify();
  }

  /// 用户切换方式（只存选择，不自动改可用性；非 idle 不允许切换）。
  Future<bool> chooseMethod(VoiceMethod next) async {
    if (_phase != VoiceUiPhase.idle) return false;
    _flowGeneration++;
    _controller?.cancel();
    _controller = null;
    _controllerGeneration = 0;
    _method = next;
    _reason = VoiceReason.none;
    _failureDetails = null;
    await prefs.saveMethod(next);
    _notify();
    return true;
  }

  Future<bool> cloudConsentGiven() => prefs.cloudConsentGiven();

  Future<void> acceptCloudConsent() async {
    await prefs.setCloudConsent(true);
    _notify();
  }

  /// 由 UI 生命周期驱动（inactive/paused/hidden → false，resumed → true）。
  ///
  /// `starting` 阶段同样立即失效：catalog/权限/原生启动的 await 返回后不得再开麦。
  Future<void> handleAppLifecycle(bool foreground) async {
    if (_disposed) return;
    _foreground = foreground;
    if (!foreground &&
        (_phase == VoiceUiPhase.starting ||
            _phase == VoiceUiPhase.recording ||
            _phase == VoiceUiPhase.recognizing)) {
      await interrupt();
    }
  }

  /// 点麦克风。返回 UI 需要处理的结果；音频/网络都在内部完成前置校验。
  ///
  /// **第一行就标记 starting 并捕获代次**：catalog、权限、原生启动任一 await 期间
  /// 切后台/取消都会让本次启动作废，绝不在 await 返回后偷偷开麦（契约）。
  ///
  /// 并发约定（复审 P1）：每次 start 都是独立「轮次」；该轮自己的 controller、
  /// 系统识别 completer、原生会话、定时器都带代次归属。陈旧轮次（代次已被
  /// 后台/取消/新一轮取代）只能清理**自己**的局部资源，不得改当前轮的
  /// phase/controller/定时器/system 结果，也不得停掉新一轮的原生会话。
  Future<VoiceStartOutcome> start({String? languageTag}) async {
    if (_phase != VoiceUiPhase.idle) return VoiceStartOutcome.busy;
    // 设置页可能刚改过方式；每次开录前现取一次偏好（同一份存储），
    // 保证「切换后立即生效」，不依赖跨页通知是否正好在 idle 时到达。
    try {
      final stored = await prefs.loadMethod();
      if (_disposed) return VoiceStartOutcome.abortedByBackground;
      if (_phase != VoiceUiPhase.idle) return VoiceStartOutcome.busy;
      _method = stored;
    } catch (_) {
      // 偏好读取失败：沿用当前方式（fail-open 只影响方式选择，不影响隐私边界）。
    }
    if (_phase != VoiceUiPhase.idle) return VoiceStartOutcome.busy;
    final generation = ++_flowGeneration;
    _phase = VoiceUiPhase.starting;
    _reason = VoiceReason.none;
    _failureDetails = null;
    _notify();
    bool stale() => _disposed || generation != _flowGeneration || !_foreground;

    await _refreshCatalogFor(generation);
    if (stale()) return _abortStart(generation);

    final availability = this.availability;
    switch (availability) {
      case VoiceAvailability.unavailable:
        if (_method == VoiceMethod.deepSeekCloud &&
            provider?.configured == false) {
          return _failStart(
            generation,
            VoiceReason.credentialsMissing,
            VoiceStartOutcome.cloudNotConfigured,
          );
        }
        return _failStart(
          generation,
          VoiceReason.methodUnavailable,
          VoiceStartOutcome.unavailable,
        );
      case VoiceAvailability.needsPreparation:
        return _failStart(
          generation,
          VoiceReason.providerUnprepared,
          VoiceStartOutcome.needsPreparation,
        );
      case VoiceAvailability.available:
      case VoiceAvailability.unverified:
        break;
    }
    if (_method == VoiceMethod.deepSeekCloud && !await cloudConsentGiven()) {
      // 陈旧轮次不得把新一轮的 starting 改成 idle/needsCloudConsent（会错误弹同意框）。
      if (stale()) return _abortStart(generation);
      return _failStart(
        generation,
        VoiceReason.none,
        VoiceStartOutcome.needsCloudConsent,
      );
    }
    if (stale()) return _abortStart(generation);

    final permission = await platform.requestPermission();
    if (stale()) return _abortStart(generation);
    _system = VoiceSystemCapability(
      platformAvailable: _system.platformAvailable,
      microphoneGranted: permission.isGranted,
      recognizerServiceAvailable: _system.recognizerServiceAvailable,
    );
    _notify();
    if (!permission.isGranted) {
      return _failStart(
        generation,
        VoiceReason.permissionDenied,
        permission == VoicePermission.permanentlyDenied
            ? VoiceStartOutcome.permissionPermanentlyDenied
            : VoiceStartOutcome.permissionDenied,
      );
    }

    final controller = VoiceController(
      recognizer: _recognizer,
      capabilities: _caps,
      system: _system,
      method: _method,
      // 系统方式无法保留同段音频（契约）：失败只能重新录音。
      retainFailedClip: _method != VoiceMethod.system,
    );
    _controller = controller;
    _controllerGeneration = generation;
    if (!controller.start()) {
      return _failStart(generation, VoiceReason.none, VoiceStartOutcome.busy);
    }
    final limit = controller.maxDurationSeconds;
    Completer<VoiceTranscript>? systemWait;
    // 原生会话一次只允许一轮占用：先排队（等上一轮原生启动及其 stale 清理 settle），
    // 再复核代次/前台；期间若有新一轮起步，本轮不占用原生、直接作废。
    final previousNativeStart = _nativeStartBarrier;
    final nativeStartDone = Completer<void>();
    _nativeStartBarrier = nativeStartDone.future;
    try {
      await previousNativeStart;
      if (stale()) {
        return _abortStart(generation, controller: controller);
      }
      final sessionId = _sessionIdFor(generation);
      _nativeGeneration = generation;
      _liveSessionId = sessionId;
      if (_method == VoiceMethod.system) {
        systemWait = Completer<VoiceTranscript>();
        // 中断/取消路径可能先完成这个 Future：先挂空监听，避免 unhandled error。
        systemWait.future.ignore();
        _systemResult = systemWait;
        _systemGeneration = generation;
        await platform.startSystemRecognition(
          languageTag: languageTag,
          maxSeconds: limit,
          sessionId: sessionId,
        );
      } else {
        await platform.startRecording(maxSeconds: limit, sessionId: sessionId);
      }
      // 原生启动回调返回后必须再复核：await 期间可能已切后台/被取消。
      if (stale()) {
        // 本轮仍握着串行闸门：此刻不可能有新一轮占用原生，停掉本轮的会话即可。
        await _cancelNative(sessionId: sessionId);
        _nativeGeneration = 0;
        if (_liveSessionId == sessionId) _liveSessionId = null;
        return _abortStart(
          generation,
          controller: controller,
          systemResult: systemWait,
        );
      }
    } on VoicePlatformException catch (e) {
      // 陈旧轮次的原生失败同样不得改新一轮的 phase/reason；只清本轮 controller。
      controller.cancel();
      if (_nativeGeneration == generation) {
        _nativeGeneration = 0;
        if (_liveSessionId == _sessionIdFor(generation)) _liveSessionId = null;
      }
      if (stale()) {
        return _abortStart(
          generation,
          controller: controller,
          systemResult: systemWait,
        );
      }
      return _failStart(
        generation,
        e.code == 'voice-permission'
            ? VoiceReason.permissionDenied
            : VoiceReason.methodUnavailable,
        VoiceStartOutcome.failed,
      );
    } finally {
      nativeStartDone.complete();
    }
    _phase = VoiceUiPhase.recording;
    _level = 0;
    // Dart 侧计时器双保险：原生到点也会发 autoStopped。回调带代次守卫：
    // 旧轮遗留的定时器不得替新一轮 stop()。
    _autoStop = Timer(Duration(seconds: limit), () {
      if (_disposed ||
          generation != _flowGeneration ||
          _phase != VoiceUiPhase.recording) {
        return;
      }
      unawaited(stop());
    });
    _notify();
    return VoiceStartOutcome.started;
  }

  /// 启动前置检查失败：只有仍是当前轮时才回到 idle 并给出稳定原因。
  VoiceStartOutcome _failStart(
    int generation,
    VoiceReason reason,
    VoiceStartOutcome outcome,
  ) {
    if (!_disposed &&
        generation == _flowGeneration &&
        _phase == VoiceUiPhase.starting) {
      _phase = VoiceUiPhase.idle;
      _reason = reason;
      _notify();
    }
    return outcome;
  }

  /// 启动途中被后台/取消：丢弃本次启动（若本轮已占用原生，调用方先停原生）。
  ///
  /// 只清理**本代次自己的**局部资源；只有代次仍是当前轮时才允许改共享状态
  /// （phase/controller/定时器/system 结果）。旧轮的迟到清理绝不碰新一轮。
  VoiceStartOutcome _abortStart(
    int generation, {
    VoiceController? controller,
    Completer<VoiceTranscript>? systemResult,
  }) {
    controller?.cancel();
    _completeSystem(
      systemResult,
      const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
    );
    if (systemResult != null && identical(_systemResult, systemResult)) {
      _systemResult = null;
      _systemGeneration = 0;
    }
    if (controller != null && identical(_controller, controller)) {
      _controller = null;
      _controllerGeneration = 0;
    }
    if (generation != _flowGeneration || _disposed) {
      return VoiceStartOutcome.abortedByBackground;
    }
    _autoStop?.cancel();
    _autoStop = null;
    if (_controllerGeneration == generation) {
      _controller?.cancel();
      _controller = null;
      _controllerGeneration = 0;
    }
    if (_systemGeneration == generation) {
      _completeSystem(
        _systemResult,
        const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
      );
      _systemResult = null;
      _systemGeneration = 0;
    }
    _phase = VoiceUiPhase.idle;
    _level = 0;
    _reason = VoiceReason.backgrounded;
    _notify();
    return VoiceStartOutcome.abortedByBackground;
  }

  /// 结束录音并识别（自动触顶/用户再点一次都走这里）。
  Future<void> stop() async {
    if (_phase != VoiceUiPhase.recording || _stopping) return;
    _stopping = true;
    _autoStop?.cancel();
    final generation = _flowGeneration;
    final controller = _controller;
    _phase = VoiceUiPhase.recognizing;
    _level = 0;
    _notify();
    VoiceAttemptResult? result;
    try {
      if (_method == VoiceMethod.system) {
        final wait = _systemResult ?? Completer<VoiceTranscript>();
        _systemResult = wait;
        wait.future.ignore();
        try {
          await platform.stopSystemRecognition(
            sessionId: _sessionIdFor(generation),
          );
        } on VoicePlatformException {
          _completeSystem(
            wait,
            const VoiceRecognizerFailure(VoiceReason.recognitionFailed),
          );
        }
        if (controller != null) {
          result = await controller.recognizeSystem(
            () => wait.future.timeout(
              const Duration(seconds: 60),
              onTimeout: () => throw const VoiceRecognizerFailure(
                VoiceReason.recognitionFailed,
              ),
            ),
          );
        }
      } else {
        final sessionId = _sessionIdFor(generation);
        final clip = await platform.stopRecording(sessionId: sessionId);
        if (clip.sessionId != null && clip.sessionId != sessionId) {
          // 迟到的、属于别的会话的缓冲：绝不转写/保留/上传（跨实例串音 P1）。
          controller?.cancel();
          _settle(
            VoiceAttemptResult.failure(VoiceReason.audioInvalid),
            generation,
          );
          return;
        }
        if (clip.pcm16le.isEmpty) {
          controller?.cancel();
          _settle(
            VoiceAttemptResult.failure(VoiceReason.audioInvalid),
            generation,
          );
          return;
        }
        List<int> wav;
        try {
          wav = CanonicalWav.build(
            clip.pcm16le,
            maxBytes: _caps.maxAudioBytesFor(_method),
          );
        } on ArgumentError {
          controller?.cancel();
          _settle(
            VoiceAttemptResult.failure(VoiceReason.audioTooLong),
            generation,
          );
          return;
        }
        if (controller != null) {
          result = await controller.finishRecording(wav);
        }
      }
    } on VoicePlatformException {
      controller?.cancel();
      _settle(VoiceAttemptResult.failure(VoiceReason.audioInvalid), generation);
      return;
    } finally {
      _stopping = false;
      // 本轮原生会话到此结束：归属清空，dispose/后续 cancel 不再发陈旧 abort。
      if (_nativeGeneration == generation) _nativeGeneration = 0;
      if (_liveSessionId == _sessionIdFor(generation)) _liveSessionId = null;
    }
    _settle(result, generation);
  }

  /// 重试保留段落（仅宿主方式；云端每次都会再次计费，由 UI 提示）。
  Future<void> retryRetained() async {
    if (_phase != VoiceUiPhase.awaitingDecision) return;
    final controller = _controller;
    // 系统方式/无保留段落时没有「同一段」可重试（契约）：保持等待决定。
    if (controller == null || !controller.hasRetainedClip) return;
    final generation = _flowGeneration;
    _phase = VoiceUiPhase.recognizing;
    _notify();
    final result = await controller.retryRetained();
    _settle(result, generation);
  }

  /// 丢弃保留段落 / 放弃当前流程。
  Future<void> discard() async {
    _flowGeneration++;
    _autoStop?.cancel();
    _autoStop = null;
    _controller?.discard();
    _controller = null;
    _controllerGeneration = 0;
    final wait = _takeSystemResult();
    _completeSystem(
      wait,
      const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
    );
    _phase = VoiceUiPhase.idle;
    _level = 0;
    _reason = VoiceReason.none;
    _failureDetails = null;
    _notify();
  }

  /// 用户取消（录音中/等待决定）：丢弃音频，回 idle。
  Future<void> cancel() async {
    final round = _flowGeneration;
    final generation = ++_flowGeneration;
    _autoStop?.cancel();
    _autoStop = null;
    _controller?.cancel();
    _controller = null;
    _controllerGeneration = 0;
    final wait = _takeSystemResult();
    _completeSystem(
      wait,
      const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
    );
    // 只停被取消那一轮的原生会话（本轮的才可能归属它；幂等）。
    await _stopNativeThrough(round);
    // await 期间可能已有新一轮起步：只清理本轮，绝不覆盖新一轮状态。
    if (_disposed || generation != _flowGeneration) return;
    _phase = VoiceUiPhase.idle;
    _level = 0;
    _reason = VoiceReason.none;
    _failureDetails = null;
    _notify();
  }

  /// 后台/来电中断：停录并进入等待决定，绝不自动上传。
  Future<void> interrupt() async {
    _autoStop?.cancel();
    _autoStop = null;
    if (_phase == VoiceUiPhase.starting) {
      // 启动途中（catalog/权限/原生启动 await）：同步作废代次并清掉本轮状态
      // （回前台的新一轮立刻可启动），再停掉**被作废的**那一轮可能已开麦的原生。
      final round = _flowGeneration;
      ++_flowGeneration;
      final controller = _controller;
      _controller = null;
      _controllerGeneration = 0;
      final wait = _takeSystemResult();
      _completeSystem(
        wait,
        const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
      );
      controller?.cancel();
      _phase = VoiceUiPhase.idle;
      _level = 0;
      _reason = VoiceReason.backgrounded;
      _notify();
      // 状态先落地、再等原生：await 期间回前台的新一轮不会被这里覆盖。
      await _stopNativeThrough(round);
      return;
    }
    if (_phase == VoiceUiPhase.recognizing) {
      // 识别中离开：迟到结果由 generation 守卫丢弃。
      _flowGeneration++;
      _controller?.interruptForBackground();
      _phase = VoiceUiPhase.idle;
      _level = 0;
      _reason = VoiceReason.backgrounded;
      _notify();
      return;
    }
    if (_phase != VoiceUiPhase.recording) return;
    final round = _flowGeneration;
    ++_flowGeneration;
    final controller = _controller;
    if (_method == VoiceMethod.system) {
      final wait = _takeSystemResult();
      _completeSystem(
        wait,
        const VoiceRecognizerFailure(VoiceReason.backgrounded),
      );
      controller?.interruptForBackground();
      _phase = VoiceUiPhase.awaitingDecision;
      _level = 0;
      _reason = VoiceReason.backgrounded;
      _notify();
      // 状态先落地、再等原生取消：await 期间的新一轮不会被这里覆盖。
      await _stopNativeThrough(round);
      return;
    }
    final generation = _flowGeneration;
    final sessionId = _sessionIdFor(round);
    try {
      final clip = await platform.stopRecording(sessionId: sessionId);
      if (clip.sessionId != null && clip.sessionId != sessionId) {
        // 拿到别的会话的缓冲：等价于 stale，按无有效音频处理（不保留、不识别）。
        throw const VoicePlatformException('voice-stale-session');
      }
      if (_nativeGeneration == round) _nativeGeneration = 0;
      if (_liveSessionId == _sessionIdFor(round)) _liveSessionId = null;
      // await 期间可能已有新一轮起步：本轮字节直接丢弃，不改新一轮状态。
      if (generation != _flowGeneration) return;
      if (clip.pcm16le.isEmpty) {
        controller?.interruptForBackground();
      } else {
        final wav = CanonicalWav.build(
          clip.pcm16le,
          maxBytes: _caps.maxAudioBytesFor(_method),
        );
        // 保留已录段落供用户回前台选择「识别已录内容」或「丢弃」。
        controller?.retainInterruptedClip(wav);
      }
    } on Object {
      if (_nativeGeneration == round) _nativeGeneration = 0;
      if (_liveSessionId == _sessionIdFor(round)) _liveSessionId = null;
      if (generation != _flowGeneration) return;
      // 原生已停/无字节：仍进入等待决定（用户可重新录音），不静默丢流程。
      controller?.interruptForBackground();
    }
    if (generation != _flowGeneration) return;
    _phase = VoiceUiPhase.awaitingDecision;
    _level = 0;
    _reason = VoiceReason.backgrounded;
    _notify();
  }

  /// 开始准备宿主本地模型（**只有用户确认后才调用**；join-or-start）。
  Future<void> prepareHostLocal() async {
    if (_phase != VoiceUiPhase.idle) return;
    final providerId = VoiceMethod.hostLocal.hostProviderId;
    if (providerId == null) return;
    final token = ++_prepareToken;
    _phase = VoiceUiPhase.preparing;
    _reason = VoiceReason.none;
    _notify();
    try {
      await api.voicePrepare(providerId);
    } on ApiException catch (e) {
      _phase = VoiceUiPhase.idle;
      _reason = VoiceReason.fromHostError(e.code);
      _notify();
      return;
    } catch (_) {
      _phase = VoiceUiPhase.idle;
      _reason = VoiceReason.methodUnavailable;
      _notify();
      return;
    }
    final deadline = DateTime.now().add(prepareTimeout);
    while (!_disposed && token == _prepareToken &&
        DateTime.now().isBefore(deadline)) {
      await _pollDelay(pollInterval);
      if (_disposed || token != _prepareToken) return;
      // 准备轮询是用户主动发起、有 30 min 上限：每次都现取，不被退避挡住进度。
      await refreshCatalog(force: true);
      if (_disposed || token != _prepareToken) return;
      final local = _caps.providerOf(VoiceMethod.hostLocal);
      if (local == null) {
        _phase = VoiceUiPhase.idle;
        _reason = VoiceReason.methodUnavailable;
        _notify();
        return;
      }
      if (local.isPrepared) {
        _phase = VoiceUiPhase.idle;
        _notify();
        return;
      }
      final phase = local.preparationPhase;
      if (phase == 'failed' || phase == 'cancelled') {
        _phase = VoiceUiPhase.idle;
        _reason = VoiceReason.recognitionFailed;
        _notify();
        return;
      }
    }
    if (!_disposed && token == _prepareToken) {
      // 轮询到点：准备仍由宿主拥有（可能仍在进行），这里只提示，不取消。
      _phase = VoiceUiPhase.idle;
      _reason = VoiceReason.providerUnprepared;
      _notify();
    }
  }

  /// 显式取消准备（轮询停止 ≠ 取消，只有这里才取消）。
  Future<void> cancelPrepare() async {
    _prepareToken++;
    _cancelPollWait();
    final providerId = VoiceMethod.hostLocal.hostProviderId;
    if (providerId != null) {
      try {
        await api.voicePrepareCancel(providerId);
      } catch (_) {
        // 取消失败只影响提示；不把用户卡在「准备中」。
      }
    }
    _phase = VoiceUiPhase.idle;
    _notify();
    await refreshCatalog(force: true);
  }

  /// 页面销毁：丢弃一切、解绑事件。
  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    final revisionListener = _methodRevisionListener;
    if (revisionListener != null) {
      VoicePrefs.methodRevision.removeListener(revisionListener);
      _methodRevisionListener = null;
    }
    _capabilityTimer?.cancel();
    _capabilityTimer = null;
    final capabilityWait = _capabilityWait;
    _capabilityWait = null;
    if (capabilityWait != null && !capabilityWait.isCompleted) {
      capabilityWait.complete(null);
    }
    _prepareToken++;
    _flowGeneration++;
    _autoStop?.cancel();
    _autoStop = null;
    _cancelPollWait();
    _controller?.cancel();
    final wait = _takeSystemResult();
    _completeSystem(
      wait,
      const VoiceRecognizerFailure(VoiceReason.recordingCancelled),
    );
    // 只有本实例确实持有原生会话才发 abort/cancel，并带上自己的会话 id：
    // 别的 ChatScreen（另一个 VoiceFlow）正在录音时，这里绝不能把它停掉。
    final sessionId =
        _nativeGeneration == 0 ? null : _sessionIdFor(_nativeGeneration);
    _nativeGeneration = 0;
    _liveSessionId = null;
    if (sessionId != null) unawaited(_cancelNative(sessionId: sessionId));
    _sub?.cancel();
    _sub = null;
    _controller = null;
    _controllerGeneration = 0;
    super.dispose();
  }

  void _settle(VoiceAttemptResult? result, int generation) {
    if (_disposed || generation != _flowGeneration) {
      // 迟到结果：不插入、不改状态。
      return;
    }
    if (result == null) {
      _phase = VoiceUiPhase.idle;
      _notify();
      return;
    }
    if (result.ok && result.transcript != null) {
      _phase = VoiceUiPhase.idle;
      _reason = VoiceReason.none;
      _failureDetails = null;
      _notify();
      onTranscript?.call(result.transcript!);
      return;
    }
    final reason = result.reason;
    _reason = reason;
    if (reason == VoiceReason.recordingCancelled) {
      _phase = VoiceUiPhase.idle;
      _notify();
      return;
    }
    // 只有系统方式有原生诊断（numeric code/环境摘要）；宿主方式的
    // 失败码已由宿主 voice-adapter 以稳定码写日志，这里不重复上报。
    // 系统方式优先用原生事件里更完整的快照；无原生事件（如 60s 超时）用短码兜底。
    if (_method == VoiceMethod.system) {
      _failureDetails ??= VoiceFailureDetails(
        method: _method,
        reasonCode: reason.wireName,
        at: DateTime.now(),
      );
    }
    final controller = _controller;
    final awaiting = _method == VoiceMethod.system ||
        (controller != null &&
            controller.session.phase == VoiceSessionPhase.awaitingDecision);
    _phase = awaiting ? VoiceUiPhase.awaitingDecision : VoiceUiPhase.idle;
    _notify();
    onFailure?.call(reason);
    // best-effort 上报：只落到电脑端日志，不改变本地 UI；旧宿主/失败一律静默。
    unawaited(_reportDiagnostic(reason));
  }

  /// 把一条已白名单化的失败摘要交给宿主日志（仅能力位为真时）。
  ///
  /// 不 await、不抛错、不重试；请求体只含 method/reason/errorCode/环境摘要/时间。
  Future<void> _reportDiagnostic(VoiceReason reason) async {
    if (!api.voiceDiagnosticsSupported) return;
    if (reason == VoiceReason.none ||
        reason == VoiceReason.recordingCancelled ||
        reason == VoiceReason.backgrounded) {
      return;
    }
    // 只上报系统方式失败：宿主本地/云端失败已由 voice-adapter 写稳定码日志。
    if (_method != VoiceMethod.system) return;
    final details = _failureDetails ??
        VoiceFailureDetails(
          method: VoiceMethod.system,
          reasonCode: reason.wireName,
          at: DateTime.now(),
        );
    if (details.method != VoiceMethod.system) return;
    final report = details.toReportJson();
    // 契约 reason 只接受原生短码；App 侧原因码（如 recognitionFailed）归并为 system。
    const nativeReasons = {
      'permission',
      'audio',
      'busy',
      'no-match',
      'timeout',
      'network',
      'system',
    };
    if (report['reason'] is! String ||
        !nativeReasons.contains(report['reason'])) {
      report['reason'] = 'system';
    }
    try {
      await api.voiceDiagnosticReport(report);
    } catch (_) {
      // 诊断上报是 best-effort：宿主未连接/旧宿主/限流都不影响用户流程。
    }
  }

  /// 可取消的轮询等待：取消准备/页面销毁时立刻醒过来，不留下悬挂定时器。
  Future<void> _pollDelay(Duration delay) {
    final wait = Completer<void>();
    _pollWait = wait;
    _pollTimer = Timer(delay, () {
      _pollTimer = null;
      _pollWait = null;
      if (!wait.isCompleted) wait.complete();
    });
    return wait.future;
  }

  void _cancelPollWait() {
    _pollTimer?.cancel();
    _pollTimer = null;
    final wait = _pollWait;
    _pollWait = null;
    if (wait != null && !wait.isCompleted) wait.complete();
  }

  /// 停掉原生会话：只允许对**已被取代/被取消**的轮次执行（`owner <= round`）。
  ///
  /// 新一轮已占用的原生会话绝不触碰；无会话时是空操作（幂等）。
  Future<void> _stopNativeThrough(int round) async {
    final owner = _nativeGeneration;
    if (owner == 0 || owner > round) return;
    final sessionId = _sessionIdFor(owner);
    _nativeGeneration = 0;
    if (_liveSessionId == sessionId) _liveSessionId = null;
    await _cancelNative(sessionId: sessionId);
  }

  Future<void> _cancelNative({String? sessionId}) async {
    // 两条消息必须先发出去再等结果：否则 await abort 期间新一轮的
    // startSystemRecognition 可能先到，随后这条 cancel 会误杀它的会话。
    // sessionId 让原生侧只停本实例的会话（旧轮/别的实例不匹配 → no-op）。
    final abort = _quietly(() => platform.abortRecording(sessionId: sessionId));
    final cancelSystem =
        _quietly(() => platform.cancelSystemRecognition(sessionId: sessionId));
    await abort;
    await cancelSystem;
  }

  Future<void> _quietly(Future<void> Function() op) async {
    try {
      await op();
    } catch (_) {}
  }

  Completer<VoiceTranscript>? _takeSystemResult() {
    final wait = _systemResult;
    _systemResult = null;
    _systemGeneration = 0;
    return wait;
  }

  void _completeSystem(Completer<VoiceTranscript>? wait, Object error) {
    if (wait != null && !wait.isCompleted) {
      wait.completeError(error);
    }
  }

  void _onNativeEvent(VoiceNativeEvent event) {
    if (_disposed) return;
    // 迟到旧轮次 / 另一个 VoiceFlow 实例的事件：丢弃（旧原生不带 id → 按原语义接受）。
    final sessionId = event.sessionId;
    if (sessionId != null && sessionId != _liveSessionId) return;
    switch (event.type) {
      case 'level':
        if (_phase == VoiceUiPhase.recording) {
          _level = event.rms ?? 0;
          _notify();
        }
        break;
      case 'autoStopped':
        // 触顶自动结束并识别已录内容（契约）。
        unawaited(stop());
        break;
      case 'interrupted':
        // 来电/抢焦点：停录进入等待决定。
        unawaited(interrupt());
        break;
      case 'final':
        final wait = _systemResult;
        if (wait != null && !wait.isCompleted) {
          wait.complete(VoiceTranscript(text: event.text ?? ''));
        }
        break;
      case 'error':
        // 保留稳定短码 + numeric code + 环境摘要，供失败卡片/复制/上报。
        // 后台取消（code null / reason audio）也会走这里，但最终 reason 由 Dart 侧
        // interrupt 的 backgrounded 覆盖，且 backgrounded 不会上报。
        _failureDetails = VoiceFailureDetails(
          method: VoiceMethod.system,
          reasonCode: event.reason,
          errorCode: event.errorCode,
          diagnostics: event.diagnostics,
          at: DateTime.now(),
        );
        _completeSystem(
          _systemResult,
          VoiceRecognizerFailure(VoiceReason.fromSystemErrorCode(event.reason)),
        );
        break;
      case 'partial':
        // 契约：partial 只用于本地 UI 预览，默认不展示、不上报。
        break;
    }
  }

  void _notify() {
    if (_disposed) return;
    onChange?.call();
    notifyListeners();
  }
}
