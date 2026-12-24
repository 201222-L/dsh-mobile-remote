// 语音输入的 Widget 片段（麦克风按钮 / 状态卡片 / 方式面板 / 云端告知）。
//
// 只负责呈现与用户显式动作；音频、请求、状态机都在 `VoiceFlow`（可单测）。
// 文案遵循契约：必须写出「可能联网」「无法保留这段音频」「重试会再次计费」
// 「会话已切换」等诚实口径，绝不把未验证/不可用画成可用。
import 'package:flutter/material.dart';

import '../l10n.dart';
import '../theme.dart';
import '../voice_flow.dart';
import '../voice_input.dart';
import '../voice_settings.dart';

/// 方式可用性的诚实标签（面板逐项展示用）。
String voiceAvailabilityLabel(
  VoiceMethod method,
  VoiceAvailability availability, {
  String reason = '',
  bool configuredMissing = false,
}) {
  switch (availability) {
    case VoiceAvailability.available:
      return L10n.t('可用', 'Available');
    case VoiceAvailability.unverified:
      return method == VoiceMethod.system
          ? L10n.t('未验证（真机未验收）', 'Unverified (no device test yet)')
          : L10n.t('未验证（允许尝试）', 'Unverified (may fail)');
    case VoiceAvailability.needsPreparation:
      return L10n.t('需先准备模型', 'Needs model preparation');
    case VoiceAvailability.unavailable:
      // /：宿主明确给出的 host-local 不可用原因照实说，并给下一步动作。
      if (method == VoiceMethod.hostLocal) {
        return voiceHostLocalStateText(voiceHostLocalStateForReason(reason));
      }
      // Key 未配置时点名 DEEPSEEK_API_KEY；其它原因保持笼统。
      if (method == VoiceMethod.deepSeekCloud && configuredMissing) {
        return L10n.t(
          '不可用（电脑端未配置 DEEPSEEK_API_KEY）',
          'Unavailable (DEEPSEEK_API_KEY is not configured on the computer)',
        );
      }
      return method == VoiceMethod.deepSeekCloud
          ? L10n.t('不可用（云端未就绪）', 'Unavailable (cloud not ready)')
          : L10n.t('不可用', 'Unavailable');
  }
}

/// 稳定原因码 → 用户文案（含诚实提示，不暴露宿主/上游原文）。
String voiceReasonText(VoiceReason reason) {
  switch (reason) {
    case VoiceReason.none:
      return '';
    case VoiceReason.permissionDenied:
      return L10n.t(
        '需要麦克风权限才能语音输入；文字输入不受影响。',
        'Microphone permission is required for voice input; typing still works.',
      );
    case VoiceReason.recordingCancelled:
      return L10n.t('已取消录音。', 'Recording cancelled.');
    case VoiceReason.audioTooLong:
      return L10n.t(
        '录音超出长度上限，已丢弃这一段。',
        'Recording exceeded the limit and was discarded.',
      );
    case VoiceReason.audioInvalid:
      return L10n.t(
        '录音数据异常（未能生成有效音频），请重新录音。',
        'The recording was invalid; please record again.',
      );
    case VoiceReason.recognitionFailed:
      return L10n.t('识别失败。', 'Recognition failed.');
    case VoiceReason.methodUnavailable:
      return L10n.t(
        '该方式当前不可用（电脑端未连接或未启用语音服务）；系统识别仍可用。',
        'This method is unavailable (host not connected or speech service disabled); system recognition still works.',
      );
    case VoiceReason.backgrounded:
      return L10n.t(
        '录音已停止（切到后台或被来电中断）。',
        'Recording stopped (app backgrounded or interrupted).',
      );
    case VoiceReason.serviceInterrupted:
      return L10n.t('识别服务被中断。', 'Recognition service was interrupted.');
    case VoiceReason.notVerified:
      return L10n.t(
        '该方式尚未在真实设备/宿主上验收，可能失败。',
        'This method has not been verified on a real device/host; it may fail.',
      );
    case VoiceReason.credentialsMissing:
      // 默认方式为云端，Key 缺失时停用并给完整配置指引（不自动回退）。
      return L10n.t(
        '电脑端未配置 DEEPSEEK_API_KEY：请在电脑端 设置 → 模型 填写，保存后重启宿主。云端方式不可用（不会自动切换到系统识别）。',
        'DEEPSEEK_API_KEY is not configured on the computer: set it in Settings → Models, save, then restart the host. Cloud recognition is unavailable (the app will not fall back to system recognition).',
      );
    case VoiceReason.providerUnprepared:
      return L10n.t(
        '电脑端模型尚未准备好，请先准备模型再录音。',
        'The host model is not ready; prepare it before recording.',
      );
    case VoiceReason.busy:
      return L10n.t(
        '识别服务忙（并发上限），请稍后重试。',
        'Recognition service is busy; try again shortly.',
      );
  }
}

/// 准备资源估算文案（只用宿主给的数字；缺失用兜底，不硬编码 239 MB）。
String voiceSetupEstimateText(VoiceSetupEstimate? estimate) {
  if (estimate == null) {
    return L10n.t(
      '模型需要下载并在电脑端占用磁盘与内存（大小以电脑端提示为准）。',
      'The model must be downloaded and will use disk and memory on the computer.',
    );
  }
  String mb(int bytes) => '${(bytes / (1024 * 1024)).ceil()} MB';
  return L10n.t(
    '约 ${mb(estimate.diskBytes)} 磁盘、${mb(estimate.memoryBytes)} 内存，'
        '预计 ${estimate.minutesMin}–${estimate.minutesMax} 分钟。',
    'About ${mb(estimate.diskBytes)} disk and ${mb(estimate.memoryBytes)} memory, '
        'est. ${estimate.minutesMin}–${estimate.minutesMax} min.',
  );
}

/// 失败卡片的稳定错误码标签：`ERROR_CLIENT(5)`；无 numeric code 时只给短码。
String voiceErrorCodeLabel(VoiceFailureDetails details) {
  final code = details.errorCode;
  if (code == null) return details.reasonCode ?? '';
  return '${systemErrorConstantName(code)}($code)';
}

/// 识别器环境摘要（失败卡片第二行；只含白名单字段）。
String voiceDiagnosticEnvironment(VoiceRecognitionDiagnostics? diagnostics) {
  if (diagnostics == null) return '';
  final parts = <String>[
    diagnostics.recognitionAvailable
        ? L10n.t('系统识别服务可用', 'System recognizer available')
        : L10n.t('无系统识别服务', 'No system recognizer'),
    if (diagnostics.recognizerService.isNotEmpty) diagnostics.recognizerService,
    diagnostics.languageTag.isEmpty
        ? L10n.t('language=系统默认', 'language=system default')
        : 'language=${diagnostics.languageTag}',
    if (diagnostics.deviceLocale.isNotEmpty) 'locale=${diagnostics.deviceLocale}',
    if (diagnostics.sdkInt > 0) 'SDK ${diagnostics.sdkInt}',
  ];
  return parts.join(' · ');
}

/// 按 numeric code / 稳定短码给出可操作提示（不静默降级、不自动换服务）。
String voiceFailureHint(VoiceFailureDetails details) {
  final code = details.errorCode;
  final reason = details.reasonCode;
  if (code == 12 || code == 13) {
    return L10n.t(
      '系统缺少所需语言包，请安装语言包，或改用电脑端识别。',
      'The system is missing the required language pack; install it or use computer recognition.',
    );
  }
  if (code == 1 || code == 2 || code == 4 || code == 11 || reason == 'network') {
    return L10n.t(
      '系统识别服务的网络不可达，请检查网络，或改用电脑端识别。',
      'The system recognizer cannot reach the network; check your connection or use computer recognition.',
    );
  }
  if (code == 8 || code == 10 || reason == 'busy') {
    return L10n.t(
      '系统识别服务忙，请稍后重试，或改用电脑端识别。',
      'The system recognizer is busy; try again shortly or use computer recognition.',
    );
  }
  if (code == 9 || reason == 'permission') {
    return L10n.t(
      '系统识别缺少麦克风权限，请在系统设置中允许后重试。',
      'The system recognizer lacks microphone permission; allow it in system settings and retry.',
    );
  }
  if (code == 3 || code == 5 || reason == 'audio') {
    return L10n.t(
      '录音链路异常（麦克风可能被其它应用占用），请重新录音或改用电脑端识别。',
      'The audio path failed (the microphone may be in use by another app); record again or use computer recognition.',
    );
  }
  if (code == 6 || code == 7 || reason == 'no-match') {
    return L10n.t(
      '没有检测到语音或没听清，请靠近麦克风重新录音。',
      'No speech was detected or it was unclear; move closer and record again.',
    );
  }
  if (details.diagnostics?.recognitionAvailable == false) {
    return L10n.t(
      '设备没有可用的系统语音识别服务，请改用电脑端识别。',
      'No system speech recognition service is available; use computer recognition instead.',
    );
  }
  return L10n.t(
    '系统识别失败；请重新录音，或改用电脑端识别。',
    'System recognition failed; record again or use computer recognition.',
  );
}

/// 「复制诊断信息」的纯文本（不含音频、转写文本、令牌、用户名、路径）。
String voiceDiagnosticText(VoiceFailureDetails details) {
  final b = StringBuffer();
  b.writeln(L10n.t('语音识别诊断', 'Voice recognition diagnostics'));
  b.writeln('method: ${details.method.storageKey}');
  final reason = details.reasonCode;
  if (reason != null && reason.isNotEmpty) b.writeln('reason: $reason');
  final code = details.errorCode;
  if (code != null) {
    b.writeln('errorCode: $code (${systemErrorConstantName(code)})');
  }
  final diagnostics = details.diagnostics;
  if (diagnostics != null) {
    b.writeln('recognitionAvailable: ${diagnostics.recognitionAvailable}');
    if (diagnostics.recognizerService.isNotEmpty) {
      b.writeln('recognizerService: ${diagnostics.recognizerService}');
    }
    b.writeln(
      'languageTag: ${diagnostics.languageTag.isEmpty ? '(system default)' : diagnostics.languageTag}',
    );
    if (diagnostics.deviceLocale.isNotEmpty) {
      b.writeln('deviceLocale: ${diagnostics.deviceLocale}');
    }
    if (diagnostics.sdkInt > 0) b.writeln('sdkInt: ${diagnostics.sdkInt}');
  }
  b.writeln('occurredAt: ${details.at.toUtc().toIso8601String()}');
  return b.toString().trimRight();
}

/// 麦克风按钮（视觉 32×32，命中区 44dp；录音中同位置变「停止」）。
///
/// 方式切换已收口到设置页，长按不再承担选择方式（也不再有隐藏手势）。
class VoiceMicButton extends StatelessWidget {
  final VoiceFlow flow;
  final VoidCallback onTap;
  final bool enabled;

  const VoiceMicButton({
    super.key,
    required this.flow,
    required this.onTap,
    this.enabled = true,
  });

  @override
  Widget build(BuildContext context) {
    final recording = flow.isRecording;
    final busy = flow.isBusy;
    final color = recording
        ? DshColors.danger(context)
        : DshColors.ink2(context);
    final tooltip = recording
        ? L10n.t('结束录音', 'Stop recording')
        : L10n.t('语音输入', 'Voice input');
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: enabled && !busy ? onTap : null,
        borderRadius: BorderRadius.circular(22),
        child: SizedBox(
          width: 44,
          height: 44,
          child: Center(
            child: Container(
              width: 32,
              height: 32,
              decoration: BoxDecoration(
                color: recording
                    ? DshColors.danger(context).withValues(alpha: 0.12)
                    : DshColors.line(context),
                borderRadius: BorderRadius.circular(9),
              ),
              child: Icon(
                recording ? Icons.stop_rounded : Icons.mic_none_rounded,
                size: 18,
                color: enabled ? color : DshColors.ink3(context),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 录音/识别/准备/等待决定的状态条（放在输入框上方，composer 内顶部）。
class VoiceStatusCard extends StatelessWidget {
  final VoiceFlow flow;
  final VoidCallback onRetry;
  final VoidCallback onStopRecording;

  /// 录音中「取消」：必须让原生真正停采（与等待决定里的「丢弃」不同）。
  final VoidCallback onCancelRecording;
  final VoidCallback onDiscard;
  final VoidCallback onCancelPrepare;

  /// 失败恢复动作「改用电脑端」（不是方式选择器；点击后持久化切换）。
  final VoidCallback onUseComputer;

  /// 复制诊断信息（纯文本；由调用方写剪贴板并提示）。
  final VoidCallback onCopyDiagnostics;

  const VoiceStatusCard({
    super.key,
    required this.flow,
    required this.onRetry,
    required this.onStopRecording,
    required this.onCancelRecording,
    required this.onDiscard,
    required this.onCancelPrepare,
    required this.onUseComputer,
    required this.onCopyDiagnostics,
  });

  /// 当前方式是云端但电脑端未配置 `DEEPSEEK_API_KEY`。
  ///
  /// 默认方式已改为云端，Key 缺失时面板必须**常驻**给出「停用原因 + 在哪配 +
  /// 配完重启宿主」，不能只在点麦克风时弹一个转瞬即逝的 toast，也不能悄悄切系统识别。
  bool get _cloudMissingCredentials =>
      flow.method == VoiceMethod.deepSeekCloud &&
      flow.availability == VoiceAvailability.unavailable &&
      flow.capabilities.providerOf(VoiceMethod.deepSeekCloud)?.configured ==
          false;

  bool get _visible =>
      flow.phase != VoiceUiPhase.idle ||
      flow.hasRetainedClip ||
      _cloudMissingCredentials;

  @override
  Widget build(BuildContext context) {
    if (!_visible) return const SizedBox.shrink();
    final cloud = flow.method == VoiceMethod.deepSeekCloud;
    if (flow.phase == VoiceUiPhase.idle && _cloudMissingCredentials) {
      return _shell(
        context,
        icon: Icons.key_off_outlined,
        title: L10n.t(
          '云端识别不可用：电脑端未配置 DEEPSEEK_API_KEY',
          'Cloud recognition unavailable: DEEPSEEK_API_KEY is not configured on the computer',
        ),
        body: [
          Text(
            L10n.t(
              '请在电脑端 DSH「设置 → 模型」填写 DEEPSEEK_API_KEY，保存后重启宿主；密钥不会下发手机。也可到「设置 → 语音识别方式」手动选择手机系统识别或电脑端本地识别。',
              'Enter DEEPSEEK_API_KEY in DSH Settings → Models on your computer, save, then restart the host; the key never reaches the phone. You can also pick phone system recognition or computer recognition in Settings → Voice input method.',
            ),
            style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
          ),
        ],
        actions: const [],
      );
    }
    switch (flow.phase) {
      case VoiceUiPhase.starting:
        return _shell(
          context,
          icon: Icons.mic_none_rounded,
          title: L10n.t('正在启动麦克风…', 'Starting microphone…'),
          body: [
            Text(
              L10n.t(
                '切到后台会立即中止，不会在后台录音或上传。',
                'Going to background aborts immediately; nothing records or uploads in background.',
              ),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
          ],
          actions: [
            TextButton(
              onPressed: onCancelRecording,
              child: Text(L10n.t('取消', 'Cancel')),
            ),
          ],
        );
      case VoiceUiPhase.preparing:
        final provider = flow.capabilities.providerOf(VoiceMethod.hostLocal);
        return _shell(
          context,
          icon: Icons.downloading_rounded,
          title: L10n.t('正在准备电脑端模型…', 'Preparing host model…'),
          body: [
            Text(
              voiceSetupEstimateText(provider?.setupEstimate),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
            if (provider?.preparationProgress case final progress?)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: LinearProgressIndicator(value: progress, minHeight: 3),
              ),
          ],
          actions: [
            TextButton(
              onPressed: onCancelPrepare,
              child: Text(L10n.t('取消准备', 'Cancel preparation')),
            ),
          ],
        );
      case VoiceUiPhase.recording:
        return _shell(
          context,
          icon: Icons.graphic_eq_rounded,
          title: cloud
              ? L10n.t('录音中 · 云端 · DeepSeek', 'Recording · Cloud · DeepSeek')
              : L10n.t('录音中', 'Recording'),
          body: [
            Text(
              [
                L10n.t('最长 ${flow.maxDurationSeconds} 秒', 'up to ${flow.maxDurationSeconds}s'),
                if (flow.method == VoiceMethod.system)
                  L10n.t('语音由系统识别服务处理，可能联网。', 'Processed by the system recognizer; may use the network.'),
              ].join(' · '),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
            if (cloud)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  L10n.t('音频将发送到 DeepSeek 官方 ASR，按音频时长计费。', 'Audio is sent to DeepSeek ASR and billed by duration.'),
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                ),
              ),
          ],
          actions: [
            TextButton(
              onPressed: onStopRecording,
              child: Text(L10n.t('结束并识别', 'Stop & recognize')),
            ),
            TextButton(
              onPressed: onCancelRecording,
              child: Text(L10n.t('取消', 'Cancel')),
            ),
          ],
        );
      case VoiceUiPhase.recognizing:
        return _shell(
          context,
          icon: Icons.hourglass_top_rounded,
          title: cloud
              ? L10n.t('识别中 · 云端 · DeepSeek', 'Recognizing · Cloud · DeepSeek')
              : L10n.t('识别中…', 'Recognizing…'),
          body: [
            Text(
              L10n.t(
                '结果只插入输入框，不会自动发送。',
                'The result is inserted into the composer; nothing is sent automatically.',
              ),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
          ],
          actions: const [],
        );
      case VoiceUiPhase.awaitingDecision:
        final retained = flow.hasRetainedClip;
        final interrupted = flow.reason == VoiceReason.backgrounded;
        final failure = interrupted ? null : flow.failureDetails;
        final codeLabel = failure == null ? '' : voiceErrorCodeLabel(failure);
        final environment = failure == null
            ? ''
            : voiceDiagnosticEnvironment(failure.diagnostics);
        return _shell(
          context,
          icon: Icons.info_outline_rounded,
          title: interrupted
              ? L10n.t('录音已停止（切后台或被来电中断）', 'Recording stopped (backgrounded or interrupted)')
              : retained
                  ? L10n.t('识别失败，这段音频已保留（仅内存）', 'Recognition failed; clip kept in memory')
                  : L10n.t('系统识别失败', 'System recognition failed'),
          body: [
            Text(
              interrupted
                  ? (retained
                      ? L10n.t(
                          '可以识别刚才已录的内容，或直接丢弃。',
                          'You can recognize the recorded clip or discard it.',
                        )
                      : L10n.t(
                          '这一段已作废，需要重新录音。',
                          'This attempt was dropped; record again.',
                        ))
                  : retained
                      ? L10n.t(
                          '重试仍用当前方式。${cloud ? '重试会再次计费。' : ''}',
                          'Retry keeps the current method. ${cloud ? 'Retrying is billed again.' : ''}',
                        )
                      : L10n.t(
                          '系统识别无法保留这段音频（Android 限制），只能重新录音；你也可以改用电脑端识别。',
                          'Android cannot retain this clip for system recognition; record again or use the computer.',
                        ),
              style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
            ),
            if (interrupted || (flow.reason != VoiceReason.none))
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  voiceReasonText(flow.reason),
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                ),
              ),
            // 电脑端本地识别不可用时，面板也给出与设置页同源的可操作原因
            // （未启用 / 已启用待重启 / 服务缺失），不只停在笼统「不可用」。
            if (!interrupted &&
                flow.reason == VoiceReason.methodUnavailable &&
                flow.method == VoiceMethod.hostLocal)
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  voiceHostLocalStateText(voiceHostLocalStateForReason(
                    flow.capabilities.providerOf(VoiceMethod.hostLocal)?.reason ??
                        '',
                  )),
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink2(context)),
                ),
              ),
            // 失败时显示稳定原因 + numeric code + 环境摘要 + 可操作提示，
            // 让用户能贴出来定位（只含白名单字段，不含音频/转写文本/路径）。
            if (failure != null) ...[
              if (codeLabel.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 4),
                  child: Text(
                    (failure.errorCode != null
                            ? L10n.t('错误码：', 'Error code: ')
                            : L10n.t('原因：', 'Reason: ')) +
                        codeLabel,
                    style: TextStyle(
                      fontSize: 11.5,
                      fontWeight: FontWeight.w600,
                      color: DshColors.ink2(context),
                    ),
                  ),
                ),
              if (environment.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 2),
                  child: Text(
                    environment,
                    style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
                  ),
                ),
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Text(
                  voiceFailureHint(failure),
                  style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                ),
              ),
            ],
          ],
          actions: [
            if (retained)
              TextButton(
                onPressed: onRetry,
                child: Text(
                  cloud
                      ? L10n.t('重试（再次计费）', 'Retry (billed again)')
                      : L10n.t('重试这一段', 'Retry this clip'),
                ),
              )
            else
              TextButton(
                onPressed: onRetry,
                child: Text(L10n.t('重新录音', 'Record again')),
              ),
            TextButton(
              onPressed: onUseComputer,
              child: Text(L10n.t('改用电脑端', 'Use computer')),
            ),
            if (failure != null)
              TextButton(
                onPressed: onCopyDiagnostics,
                child: Text(L10n.t('复制诊断信息', 'Copy diagnostics')),
              ),
            TextButton(
              onPressed: onDiscard,
              child: Text(L10n.t('丢弃', 'Discard')),
            ),
          ],
        );
      case VoiceUiPhase.idle:
        return const SizedBox.shrink();
    }
  }

  Widget _shell(
    BuildContext context, {
    required IconData icon,
    required String title,
    required List<Widget> body,
    required List<Widget> actions,
  }) {
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.fromLTRB(10, 8, 6, 4),
      decoration: BoxDecoration(
        color: DshColors.brandSoft(context),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Icon(icon, size: 15, color: DshColors.brand(context)),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  title,
                  style: const TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
          ...body,
          if (actions.isNotEmpty)
            Wrap(spacing: 2, alignment: WrapAlignment.end, children: actions),
        ],
      ),
    );
  }
}

/// 云端首次启用告知（一次性；只存布尔，不存任何音频/凭据）。
///
/// 返回 true = 用户明确同意。
Future<bool> showVoiceCloudConsent(BuildContext context) async {
  final ok = await showDialog<bool>(
    context: context,
    barrierDismissible: false,
    builder: (ctx) => AlertDialog(
      title: Text(L10n.t('启用 DeepSeek 云端识别？', 'Enable DeepSeek cloud recognition?')),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              L10n.t(
                '音频将发送到 DeepSeek 官方 ASR（api.deepseek.com），由电脑端已配置的 DeepSeek 凭据调用。',
                'Audio will be sent to DeepSeek ASR (api.deepseek.com) using the DeepSeek credentials configured on your computer.',
              ),
              style: const TextStyle(fontSize: 13),
            ),
            const SizedBox(height: 8),
            Text(
              L10n.t(
                '按音频时长计费（官方文档：0.78 元/小时，限时 0.39 元/小时；以使用时官方文档为准）。最长 120 秒，重试会再次计费，取消不退费。',
                'Billed by audio duration (official: ¥0.78/hour, limited-time ¥0.39/hour; see official docs). Max 120 s; retries are billed again and cancellation is not refunded.',
              ),
              style: const TextStyle(fontSize: 13),
            ),
            const SizedBox(height: 8),
            Text(
              L10n.t(
                '音频不落盘、不进会话、不进日志，请求结束即从内存释放。',
                'Audio is never written to disk, sessions, or logs; it is released from memory when the request ends.',
              ),
              style: const TextStyle(fontSize: 13),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(ctx).pop(false),
          child: Text(L10n.t('取消', 'Cancel')),
        ),
        FilledButton(
          onPressed: () => Navigator.of(ctx).pop(true),
          child: Text(L10n.t('同意并继续', 'Agree and continue')),
        ),
      ],
    ),
  );
  return ok == true;
}
