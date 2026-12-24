// 设置页「语音识别方式」卡片内容。
//
// 方式切换的唯一入口（语音面板与 `+` 菜单里的入口已删除）。同一份 VoicePrefs 偏好、
// 同一份 VoiceFlow/VoiceCapabilities 能力投影：设置页与语音面板/失败卡片不会各说一套。
//
// 纪律：
// - 三方式全部可见；不可用也显示原因（不静默隐藏）；
// - 每条前置条件给出「满足 / 不满足+原因 / 无法预验证」三态，不把未验证画成可用；
// - 本地模型准备必须由用户点击确认；准备中/失败可重试，失败原因只显示稳定码；
// - 云端只显示「电脑端已配置凭据」布尔与计费提示，密钥永不下发手机。
import 'package:flutter/material.dart';

import '../l10n.dart';
import '../theme.dart';
import '../voice_flow.dart';
import '../voice_input.dart';
import '../voice_settings.dart';
import 'voice_input.dart' as voice_widgets;

class VoiceMethodSettingsSection extends StatelessWidget {
  final VoiceFlow flow;

  /// 重新读取宿主 catalog + 手机侧能力（连接建立后手动刷新）。
  final Future<void> Function() onRefresh;

  /// 用户点选某方式（由设置页持久化并提示）。
  final Future<void> Function(VoiceMethod method) onSelect;

  /// 云端首次告知是否已接受（只影响展示，不触发任何请求）。
  final bool cloudConsentGiven;

  const VoiceMethodSettingsSection({
    super.key,
    required this.flow,
    required this.onRefresh,
    required this.onSelect,
    this.cloudConsentGiven = false,
  });

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: flow,
      builder: (context, _) {
        final local = flow.capabilities.providerOf(VoiceMethod.hostLocal);
        final localAvailability = flow.capsFor(VoiceMethod.hostLocal);
        final preparing = flow.phase == VoiceUiPhase.preparing;
        final phase = local?.preparationPhase ?? '';
        final failed = phase == 'failed' || phase == 'cancelled';
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            // 云端置顶（推荐/默认），系统识别与电脑端本地识别随后。
            for (final method in voiceMethodDisplayOrder)
              _methodTile(
                context,
                method: method,
                extra: method == VoiceMethod.hostLocal
                    ? _hostLocalExtra(
                        context,
                        provider: local,
                        availability: localAvailability,
                        preparing: preparing,
                        failed: failed,
                      )
                    : method == VoiceMethod.deepSeekCloud
                        ? _cloudExtra(context)
                        : null,
              ),
            Padding(
              padding: const EdgeInsets.only(top: 2, bottom: 4),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      L10n.t(
                        '切换后立即生效并记住；语音面板不再提供方式选择。',
                        'Changes apply immediately and are remembered; the voice panel no longer offers method selection.',
                      ),
                      style: TextStyle(
                        fontSize: 11,
                        color: DshColors.ink3(context),
                      ),
                    ),
                  ),
                  TextButton(
                    onPressed: () => onRefresh(),
                    child: Text(L10n.t('刷新状态', 'Refresh')),
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }

  Widget _methodTile(
    BuildContext context, {
    required VoiceMethod method,
    Widget? extra,
  }) {
    final availability = flow.capsFor(method);
    final selected = flow.method == method;
    final selectable =
        availability != VoiceAvailability.unavailable &&
        flow.phase == VoiceUiPhase.idle;
    final conditions = voiceConditionsFor(
      method,
      capabilities: flow.capabilities,
      system: flow.systemCapability,
      cloudConsentGiven: cloudConsentGiven,
    );
    return InkWell(
      key: Key('voice-method-${method.storageKey}'),
      onTap: selectable ? () => onSelect(method) : null,
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 10),
        decoration: BoxDecoration(
          border: Border(
            bottom: BorderSide(color: DshColors.line(context), width: 1),
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(
                  selected
                      ? Icons.radio_button_checked
                      : Icons.radio_button_unchecked,
                  size: 20,
                  color: selected
                      ? DshColors.brand(context)
                      : DshColors.ink3(context),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        voiceMethodTitle(method),
                        style: const TextStyle(fontSize: 14),
                      ),
                      // 每种方式的固定说明（推荐理由/前置条件/机型风险）。
                      Padding(
                        padding: const EdgeInsets.only(top: 1),
                        child: Text(
                          voiceMethodNote(method),
                          style: TextStyle(
                            fontSize: 11,
                            color: DshColors.ink3(context),
                          ),
                        ),
                      ),
                      Padding(
                        padding: const EdgeInsets.only(top: 1),
                        child: Text(
                          voice_widgets.voiceAvailabilityLabel(
                            method,
                            availability,
                            reason: flow
                                    .capabilities
                                    .providerOf(method)
                                    ?.reason ??
                                '',
                            // Key 未配置时状态行直接说「电脑端未配置
                            // DEEPSEEK_API_KEY」，不笼统报「不可用」。
                            configuredMissing: flow.capabilities
                                    .providerOf(method)
                                    ?.configured ==
                                false,
                          ),
                          style: TextStyle(
                            fontSize: 11,
                            color: availability == VoiceAvailability.available
                                ? DshColors.ok(context)
                                : DshColors.ink3(context),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                // 默认方式标记（云端「推荐 · 默认」）。
                if (voiceMethodDefaultBadge(method).isNotEmpty)
                  Container(
                    margin: const EdgeInsets.only(left: 6),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 6,
                      vertical: 2,
                    ),
                    decoration: BoxDecoration(
                      color: DshColors.brandSoft(context),
                      borderRadius: BorderRadius.circular(6),
                    ),
                    child: Text(
                      voiceMethodDefaultBadge(method),
                      style: TextStyle(
                        fontSize: 10,
                        fontWeight: FontWeight.w600,
                        color: DshColors.brand(context),
                      ),
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 2),
            for (final condition in conditions)
              _conditionLine(context, method: method, condition: condition),
            ?extra,
          ],
        ),
      ),
    );
  }

  Widget _conditionLine(
    BuildContext context, {
    required VoiceMethod method,
    required VoiceCondition condition,
  }) {
    final (icon, color) = switch (condition.state) {
      VoiceConditionState.satisfied => (
          Icons.check_circle_outline,
          DshColors.ok(context),
        ),
      VoiceConditionState.unsatisfied => (
          Icons.error_outline,
          DshColors.danger(context),
        ),
      VoiceConditionState.unknown => (
          Icons.help_outline,
          DshColors.ink3(context),
        ),
    };
    final text = _conditionText(method, condition);
    return Padding(
      padding: const EdgeInsets.only(left: 30, top: 3),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 1),
            child: Icon(icon, size: 13, color: color),
          ),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              text,
              style: TextStyle(
                fontSize: 11,
                color: DshColors.ink3(context),
              ),
            ),
          ),
        ],
      ),
    );
  }

  String _conditionText(VoiceMethod method, VoiceCondition condition) {
    final detail = condition.detail;
    switch (condition.id) {
      case 'system.service':
        final label = L10n.t('系统语音识别服务', 'System speech recognition service');
        if (condition.state == VoiceConditionState.satisfied) {
          return detail.isEmpty ? label : '$label：$detail';
        }
        return L10n.t(
          '$label：未检测到（系统没有可用的语音识别服务）',
          '$label: not detected (no usable system recognizer)',
        );
      case 'system.microphone':
        return condition.state == VoiceConditionState.satisfied
            ? L10n.t('麦克风权限：已授予', 'Microphone permission: granted')
            : L10n.t(
                '麦克风权限：未授予（首次录音时会请求）',
                'Microphone permission: not granted (requested on first recording)',
              );
      case 'system.languagePack':
        return L10n.t(
          '所需语言包：无法在设置页预验证；缺失时由系统识别服务在失败时提示',
          'Required language pack: cannot be verified here; the recognizer reports it on failure',
        );
      case 'system.network':
        return L10n.t(
          '识别服务联网：无法预验证；系统识别可能联网',
          'Recognizer network access: cannot be pre-checked; the recognizer may use the network',
        );
      case 'host.speech':
        if (condition.state == VoiceConditionState.satisfied) {
          return detail.isEmpty
              ? L10n.t('电脑端语音服务：已启用', 'Host speech service: enabled')
              : L10n.t(
                  '电脑端语音服务：已启用（$detail）',
                  'Host speech service: enabled ($detail)',
                );
        }
        // 按 bundle 启用/加载状态给可操作文案（未知/旧宿主保持笼统说法）。
        switch (voiceHostLocalStateForReason(detail)) {
          case VoiceHostLocalState.bundleDisabled:
            return L10n.t(
              '电脑端语音服务：未启用（请在电脑端插件管理启用 $voiceInputBundlePackage）',
              'Host speech service: not enabled (enable $voiceInputBundlePackage in the computer plugin manager)',
            );
          case VoiceHostLocalState.bundlePendingRestart:
            return L10n.t(
              '电脑端语音服务：已启用但未生效（重启电脑端 DSH 后可用）',
              'Host speech service: enabled but not active yet (restart DSH on the computer)',
            );
          case VoiceHostLocalState.serviceMissing:
            return L10n.t(
              '电脑端语音服务：电脑端未启用语音服务',
              'Host speech service: speech service is not enabled on the computer',
            );
          case VoiceHostLocalState.ready:
          case VoiceHostLocalState.needsPreparation:
          case VoiceHostLocalState.unavailable:
            return L10n.t(
              '电脑端语音服务：不可用（电脑端未连接或未启用语音服务）',
              'Host speech service: unavailable (host not connected or speech service disabled)',
            );
        }
      case 'host.model':
        return switch (condition.state) {
          VoiceConditionState.satisfied =>
            L10n.t('本地模型：已准备好', 'Local model: ready'),
          VoiceConditionState.unknown => detail == 'speech-not-loaded'
              // 语音服务未加载时模型状态不可知，不诱导用户下载。
              ? L10n.t(
                  '本地模型：待电脑端语音服务启用后检查',
                  'Local model: checked once the host speech service is enabled',
                )
              : L10n.t('本地模型：准备中…', 'Local model: preparing…'),
          VoiceConditionState.unsatisfied => detail == 'failed' ||
                  detail == 'cancelled'
              ? L10n.t(
                  '本地模型：上次准备失败，可重试',
                  'Local model: last preparation failed; you can retry',
                )
              : L10n.t(
                  '本地模型：未准备（需你确认后下载）',
                  'Local model: not prepared (downloaded only after you confirm)',
                ),
        };
      case 'cloud.credentials':
        return switch (condition.state) {
          VoiceConditionState.satisfied => L10n.t(
              '电脑端凭据：已配置 DEEPSEEK_API_KEY（密钥不下发手机）',
              'Host credentials: DEEPSEEK_API_KEY configured (the key never leaves the computer)',
            ),
          // Key 缺失时明确「停用并引导」，给出在哪配、配完重启宿主；
          // 不自动回退系统识别（保持 「不自动换服务」语义）。
          VoiceConditionState.unsatisfied => L10n.t(
              '电脑端未配置 DEEPSEEK_API_KEY（密钥不下发手机；请在电脑端 设置 → 模型 填写，保存后重启宿主；不会自动切换到系统识别）',
              'DEEPSEEK_API_KEY is not configured on the computer (the key never leaves the computer; set it in Settings → Models, save, then restart the host; the app will not fall back to system recognition)',
            ),
          VoiceConditionState.unknown => L10n.t(
              '电脑端凭据：旧宿主未报告配置状态（允许尝试，可能失败）',
              'Host credentials: the old host does not report configuration (you may try; it may fail)',
            ),
        };
      case 'cloud.consent':
        return condition.state == VoiceConditionState.satisfied
            ? L10n.t('云端告知：已同意', 'Cloud notice: accepted')
            : L10n.t(
                '云端告知：首次启用时会先询问',
                'Cloud notice: asked on first use',
              );
      default:
        return condition.id;
    }
  }

  Widget? _hostLocalExtra(
    BuildContext context, {
    required VoiceProviderInfo? provider,
    required VoiceAvailability availability,
    required bool preparing,
    required bool failed,
  }) {
    if (availability != VoiceAvailability.needsPreparation && !preparing) {
      return null;
    }
    final progress = provider?.preparationProgress;
    return Padding(
      padding: const EdgeInsets.only(left: 30, top: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            voice_widgets.voiceSetupEstimateText(provider?.setupEstimate),
            style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
          ),
          if (preparing && progress != null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: LinearProgressIndicator(value: progress, minHeight: 3),
            ),
          Row(
            children: [
              if (preparing)
                TextButton(
                  onPressed: () => flow.cancelPrepare(),
                  child: Text(L10n.t('取消准备', 'Cancel preparation')),
                )
              else
                TextButton(
                  onPressed: () => flow.prepareHostLocal(),
                  child: Text(
                    failed
                        ? L10n.t('重试准备模型', 'Retry model preparation')
                        : L10n.t('准备模型', 'Prepare model'),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget? _cloudExtra(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(left: 30, top: 3),
      child: Text(
        L10n.t(
          '计费：音频上行到 DeepSeek 官方 ASR，按音频时长计费（官方 0.78 元/小时，限时 0.39 元/小时；以官方文档为准）。最长 120 秒，重试会再次计费。',
          'Billing: audio is sent to DeepSeek ASR and billed by duration (official ¥0.78/hour, limited-time ¥0.39/hour; see official docs). Max 120 s; retries are billed again.',
        ),
        style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
      ),
    );
  }
}
