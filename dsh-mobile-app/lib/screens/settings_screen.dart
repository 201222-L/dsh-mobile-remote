// 设置页（对齐网页端 settings screen）：连接/默认配置/账户/显示/关于
import 'connection_profiles_screen.dart';
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import '../api.dart';
import '../app_icon.dart';
import '../app_icon_switcher.dart';
import '../floating.dart';
import '../git_models.dart';
import '../attention.dart';
import '../keep_alive.dart';
import '../l10n.dart';
import '../local_notifications.dart';
import '../logger.dart';
import '../notify_diag.dart';
import '../models.dart';
import '../turn_process.dart';
import '../store.dart';
import '../theme.dart';
import '../toast.dart';
import '../fmt.dart';
import '../voice_flow.dart';
import '../voice_input.dart';
import '../voice_native.dart';
import '../voice_prefs.dart';
import '../voice_settings.dart';
import '../widgets/voice_settings_card.dart';
import 'host_settings_screen.dart';
import 'sheets.dart';
import 'providers_screen.dart';
import 'usage_screen.dart';
import 'update_screen.dart';

/// issue #135：环境诊断的中文名与纯文本渲染（从 State 抽出，便于单测）。
///
/// 约束：
/// - 已知 key 只显示本地化名称，不再重复 `中文（key）`；未知 key 原样回退，便于复制排障。
/// - 常用状态值友好化（ok→正常、up-to-date→已是最新、config→配置；npm 源保留）。
/// - 不删版本号/路径/IP/插件名，保留可对照信息。

String diagnosticFormText(Object? form) {
  if (form == 'desktop') return L10n.t('桌面版', 'DSH Desktop');
  if (form == 'cli') return L10n.t('命令行 / 网页', 'CLI / Web');
  if (form == null || '$form'.isEmpty) return L10n.t('未知', 'unknown');
  return '$form';
}

String diagnosticMetricName(String key) {
  switch (key) {
    case 'mobileOnline':
      return L10n.t('手机在线连接', 'Phone connections');
    case 'mobileOldestAgeMs':
      return L10n.t('最旧连接年龄（毫秒）', 'Oldest connection age (ms)');
    case 'mobileOldestIdleMs':
      return L10n.t('最久未写连接（毫秒）', 'Longest idle connection (ms)');
    case 'mobileStalled':
      return L10n.t('停滞连接', 'Stalled connections');
    case 'mobileEvicted':
      return L10n.t('累计驱逐连接', 'Connections evicted');
    case 'mobileRejected':
      return L10n.t('累计拒绝连接', 'Connections rejected');
    case 'agents':
      return L10n.t('运行中 Agent', 'Live agents');
    case 'sessions':
      return L10n.t('会话数', 'Sessions');
    case 'workspaces':
      return L10n.t('工作区数', 'Workspaces');
    case 'pushChannels':
      return L10n.t('推送通道', 'Push channels');
    default:
      return key;
  }
}

String diagnosticItemName(String section, String key) {
  if (section == 'services') {
    switch (key) {
      case 'webServer':
        return L10n.t('网页服务', 'Web server');
      case 'agents':
        return L10n.t('Agent 服务', 'Agents');
      case 'sessions':
        return L10n.t('会话服务', 'Sessions');
      case 'llm':
        return L10n.t('模型服务', 'LLM');
      case 'permissionPresets':
        return L10n.t('权限预设', 'Permission presets');
      case 'agentPresets':
        return L10n.t('Agent 预设', 'Agent presets');
      case 'workspaceRegistry':
        return L10n.t('工作区服务', 'Workspaces');
      case 'approval':
        return L10n.t('审批服务', 'Approval');
      case 'credentials':
        return L10n.t('凭据服务', 'Credentials');
      case 'messageFeedback':
        return L10n.t('消息反馈', 'Message feedback');
      case 'userQuestions':
        return L10n.t('问询服务', 'Questions');
      case 'pluginManager':
        return L10n.t('插件管理（免重启更新）', 'Plugin manager (restart-free)');
      case 'hmr':
        return L10n.t('热更新（HMR）', 'Hot reload (HMR)');
      case 'apiProxy':
        return L10n.t(
          '旧帧桥 apiProxy（0.1.1 内核）',
          'Legacy apiProxy (0.1.1 kernel)',
        );
      default:
        return key;
    }
  }
  switch (key) {
    case 'modelsRpc':
      return L10n.t('模型目录 RPC', 'Model catalog RPC');
    case 'sessionsList':
      return L10n.t('会话列表', 'Session list');
    case 'directories':
      return L10n.t('目录浏览', 'Directory browse');
    case 'workspaces':
      return L10n.t('工作区列表', 'Workspace list');
    case 'notifications':
      return L10n.t('通知中心', 'Notifications');
    case 'actions':
      return L10n.t('动作区', 'Actions');
    case 'approvalMode':
      return L10n.t('审批策略', 'Approval mode');
    case 'remoteEvents':
      return L10n.t('双端审批通道', 'Dual-end channel');
    case 'respondBridge':
      return L10n.t('旧帧桥应答（0.1.1 内核）', 'Legacy respond (0.1.1 kernel)');
    case 'frameBridge':
      return L10n.t('旧帧桥循环（0.1.1 内核）', 'Legacy frame loop (0.1.1 kernel)');
    case 'pendingFrames':
      return L10n.t('挂起待答', 'Pending frames');
    case 'pendingApprovals':
      return L10n.t('待处理审批', 'Pending approvals');
    case 'pendingQuestions':
      return L10n.t('待处理问询', 'Pending questions');
    case 'sseConnections':
      return L10n.t('SSE 连接', 'SSE connections');
    case 'hostCapabilities':
      return L10n.t('宿主能力', 'Host capabilities');
    case 'hostCapabilityReasons':
      return L10n.t('能力降级原因', 'Capability reasons');
    case 'hostGeneration':
      return L10n.t('宿主代际', 'Host generation');
    case 'appAlignment':
      return L10n.t('两端版本对齐', 'App/plugin alignment');
    case 'pluginUpdate':
      return L10n.t('插件更新', 'Plugin update');
    case 'appArtifact':
      return L10n.t('App 分发包', 'App artifact');
    case 'currentRelease':
      return L10n.t('当前发布', 'Current release');
    case 'currentReleaseHealth':
      return L10n.t('当前发布健康', 'Current release health');
    case 'updateTarget':
      return L10n.t('更新目标', 'Update target');
    case 'updateDir':
      return L10n.t('更新目录', 'Update dir');
    default:
      return key;
  }
}

/// 单个稳定状态码/短语的友好文案（未知码原样返回，便于对照日志）。
String diagnosticStatusToken(String token) {
  switch (token) {
    case 'ok':
      return L10n.t('正常', 'OK');
    case 'fail':
    case 'failed':
      return L10n.t('失败', 'failed');
    case 'up-to-date':
      return L10n.t('已是最新', 'up to date');
    case 'outdated':
      return L10n.t('有更新', 'update available');
    case 'config':
      return L10n.t('配置', 'config');
    case 'generated':
      return L10n.t('已生成', 'generated');
    case 'default':
      return L10n.t('默认', 'default');
    case 'npm':
      return 'npm';
    case 'ready':
      return L10n.t('就绪', 'ready');
    case 'not-ready':
      return L10n.t('未就绪', 'not ready');
    case 'missing':
      return L10n.t('缺失', 'missing');
    case 'drift':
      return L10n.t('状态漂移', 'drift');
    case 'unknown':
      return L10n.t('未知', 'unknown');
    case 'none':
      return L10n.t('无', 'none');
    case 'unavailable':
      return L10n.t('不可用', 'unavailable');
    case 'idle':
      return L10n.t('空闲', 'idle');
    case 'stalled':
      return L10n.t('停滞', 'stalled');
    case 'legacy':
      return L10n.t('旧代', 'legacy');
    case 'controlArg':
      return L10n.t('控制参数', 'control arg');
    case 'legacyArg':
      return L10n.t('旧参数', 'legacy arg');
    case 'get':
      return L10n.t('读取', 'get');
    case 'describe':
      return L10n.t('描述', 'describe');
    case 'sessionId':
      return L10n.t('按会话', 'sessionId');
    case 'agent':
      return L10n.t('按 Agent', 'agent');
    case 'createPeer':
      return L10n.t('进程内 Peer', 'in-process Peer');
    case 'operatorPeer':
      return L10n.t('网关 Peer', 'gateway Peer');
    case 'descendants':
      return L10n.t('后代目录', 'descendants');
    case 'children':
      return L10n.t('子会话', 'children');
    case 'user':
      return L10n.t('用户中断', 'user');
    case 'parent':
      return L10n.t('父级中断', 'parent');
    case 'both':
      return L10n.t('双端同卡，先答生效', 'both ends, first answer wins');
    case 'mobile':
      return L10n.t('手机在线独占', 'phone-exclusive while online');
    case 'desktop':
      return L10n.t('仅桌面 GUI', 'desktop GUI only');
    default:
      return token;
  }
}

/// 状态字符串友好化：**只做确切 token 映射**。
///
/// 路径/URL/版本/任意 unknown 字符串原样返回。禁止对任意字符串做逐词替换——
/// 那会把 `/home/u/config/npm` 改成 `/home/u/配置/npm`、把 `https://host/ready`
/// 改成 `https://host/就绪`，破坏可复制排障（review P2）。
String diagnosticStatusText(String value) => diagnosticStatusToken(value);

/// 允许做状态友好化的顶层 check key 白名单（其余 key 的值一律原样）。
const Set<String> _diagStatusStringKeys = {'currentReleaseHealth'};

/// 单条 check 值渲染：仅白名单字段/语义化格式做翻译；Map 按明确子 key 白名单；
/// 未知 key/value 原样保留。
String diagnosticCheckValueText(String key, Object? value) {
  if (value is Map) {
    final parts = <String>[];
    value.forEach((k, v) {
      parts.add('$k: ${_diagnosticNestedValueText(key, '$k', v)}');
    });
    return '{${parts.join(', ')}}';
  }
  if (value is Iterable) {
    return '[${value.map(diagnosticValueText).join(', ')}]';
  }
  if (value is String) return _diagnosticCheckString(key, value);
  return '$value';
}

String _diagnosticCheckString(String key, String value) {
  if (key == 'sseConnections') {
    // 服务端摘要已是中文，只替换独立词 stalled；数字/路径/URL 不碰。
    return value.replaceAll(
      RegExp(r'(?<![A-Za-z-])stalled(?![A-Za-z-])'),
      L10n.t('停滞', 'stalled'),
    );
  }
  if (key == 'currentRelease') {
    if (value.startsWith('current ')) {
      return '${L10n.t('当前', 'current')} ${value.substring(8)}';
    }
    return diagnosticStatusToken(value);
  }
  if (key == 'updateTarget') {
    if (value.startsWith('target ')) {
      return '${L10n.t('目标', 'target')} ${value.substring(7)}';
    }
    return diagnosticStatusToken(value);
  }
  if (key == 'appArtifact' || key == 'updateDir') {
    final pair = RegExp(r'^([a-z][a-z-]*)\(([^()]*)\)$').firstMatch(value);
    if (pair != null) {
      return '${diagnosticStatusToken(pair.group(1)!)}（${diagnosticStatusToken(pair.group(2)!)}）';
    }
    return diagnosticStatusToken(value);
  }
  if (key.startsWith('push:')) {
    final prefix = RegExp(r'^(ok|fail|idle)(?=\s|$)').firstMatch(value);
    if (prefix != null) {
      return '${diagnosticStatusToken(prefix.group(1)!)}${value.substring(prefix.end)}';
    }
    return value;
  }
  if (_diagStatusStringKeys.contains(key)) {
    return diagnosticStatusToken(value);
  }
  return value;
}

String _diagnosticNestedValueText(
  String parentKey,
  String childKey,
  Object? value,
) {
  if (value is Map || value is Iterable) return diagnosticValueText(value);
  if (value is! String) return '$value';
  // 明确白名单：只有这些父/子字段的值是稳定状态码。
  switch (parentKey) {
    case 'hostCapabilities':
    case 'hostCapabilityReasons':
    case 'hostGeneration':
      return diagnosticStatusToken(value);
    case 'appAlignment':
      return (childKey == 'state' || childKey == 'reason')
          ? diagnosticStatusToken(value)
          : value;
    case 'pluginUpdate':
      return (childKey == 'state' || childKey == 'installShape')
          ? diagnosticStatusToken(value)
          : value;
    default:
      return value;
  }
}

/// 仅保留结构的通用值渲染（**不做任何状态词替换**）；未知/任意字符串原样。
String diagnosticValueText(Object? value) {
  if (value is Map) {
    final parts = <String>[];
    value.forEach((k, v) {
      parts.add('$k: ${diagnosticValueText(v)}');
    });
    return '{${parts.join(', ')}}';
  }
  if (value is Iterable) {
    return '[${value.map(diagnosticValueText).join(', ')}]';
  }
  return '$value';
}

/// 环境诊断纯文本（设置页「环境诊断」与复制按钮共用）。
String buildDiagnosticsText(Map<String, dynamic>? d) {
  if (d == null) return L10n.t('检测失败', 'Check failed');
  final buf = StringBuffer();
  final runtime = d['runtime'] as Map<String, dynamic>? ?? {};
  final formText = diagnosticFormText(runtime['form']);
  final version = runtime['dshVersion'];
  if (version is String && version.isNotEmpty) {
    buf.writeln("${L10n.t('DSH 内核', 'DSH runtime')} $version");
  }
  buf.writeln(
    '${L10n.t('运行形态: ', 'Mode: ')}$formText${runtime['authEnabled'] == true ? L10n.t(' · 口令已启用', ' · auth on') : L10n.t(' · 口令未启用', ' · auth off')}',
  );
  buf.writeln(
    '${L10n.t('监听: ', 'Listen: ')}${runtime['host']}:${runtime['port']}',
  );
  buf.writeln('${L10n.t('进程目录: ', 'CWD: ')}${runtime['cwd']}');
  final metrics = runtime['metrics'] as Map<String, dynamic>?;
  if (metrics != null && metrics.isNotEmpty) {
    buf.writeln();
    buf.writeln(L10n.t('实时指标:', 'Live metrics:'));
    metrics.forEach((k, v) {
      buf.writeln('  • ${diagnosticMetricName(k)} = $v');
    });
  }
  buf.writeln();
  final services = d['services'] as Map<String, dynamic>? ?? {};
  buf.writeln(L10n.t('服务:', 'Services:'));
  services.forEach((k, v) {
    buf.writeln(
      '  ${v == true ? '✅' : '❌'} ${diagnosticItemName('services', k)}',
    );
  });
  buf.writeln();
  final checks = d['checks'] as Map<String, dynamic>? ?? {};
  buf.writeln(L10n.t('端点实测:', 'Endpoint checks:'));
  checks.forEach((k, v) {
    final shown = diagnosticItemName('checks', k);
    if (k == 'approvalMode') {
      final m = v == 'both'
          ? L10n.t('双端同卡，先答生效', 'both ends, first answer wins')
          : v == 'mobile'
          ? L10n.t('手机在线独占', 'phone-exclusive while online')
          : v == 'desktop'
          ? L10n.t('仅桌面 GUI', 'desktop GUI only')
          : '${v ?? '?'}';
      buf.writeln('  ℹ $shown：$m');
    } else if (v == true) {
      buf.writeln('  ✅ $shown');
    } else if (v == false) {
      buf.writeln('  ❌ $shown');
    } else if (v is num) {
      buf.writeln(
        '  ${v == 0 ? '✅' : '⚠'} $shown = $v${v == 0 ? '' : L10n.t('（有审批/问询待处理）', ' (approval/question pending)')}',
      );
    } else {
      buf.writeln('  ℹ $shown = ${diagnosticCheckValueText(k, v)}');
    }
  });
  final notes = d['notes'] as List? ?? [];
  if (notes.isNotEmpty) {
    buf.writeln();
    buf.writeln(L10n.t('备注:', 'Notes:'));
    for (final n in notes) {
      buf.writeln('  • $n');
    }
  }
  final plugin = d['plugin'] as Map<String, dynamic>? ?? {};
  buf.writeln();
  buf.writeln(
    '${L10n.t('插件: ', 'Plugin: ')}${plugin['name']} v${plugin['version']}',
  );
  return buf.toString();
}

class SettingsScreen extends StatefulWidget {
  final AppStore store;
  final Future<void> Function() onReconfigure;
  /// 语音方式设置的能力来源（测试注入假实现；生产用原生通道）。
  final VoicePlatform? voicePlatform;
  final VoicePrefs? voicePrefs;
  const SettingsScreen({
    super.key,
    required this.store,
    required this.onReconfigure,
    this.voicePlatform,
    this.voicePrefs,
  });

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  bool _showInlineGitLimit = false;
  UsageSnapshot? _usage;
  String? _usageError; // partial | outdated | failed；build 时再翻译
  bool _usageBusy = false; // 用量与额度刷新中
  bool _alertShown = false; // 本次会话内余额预警已提示过
  Map<String, dynamic>? _diag;
  bool _diagLoaded = false;
  String _diagTime = '';
  String _appVersion = ''; // App 自身版本（package_info_plus，构建时打包）
  bool _bubbleOn = false; // 悬浮球开关状态（与服务实际运行状态同步）
  bool _keepAliveOn = false; // 后台保活（常驻通知）开关，默认关
  Timer? _diagTimer; // 设置页打开时每 5s 刷新原生轮询状态
  // 语音识别方式（与语音面板同一份偏好/能力投影）。
  VoiceFlow? _voiceFlow;
  bool _voiceCloudConsentGiven = false;
  bool _voiceSettingsLoading = true;
  String _voiceConnState = '';

  @override
  void initState() {
    super.initState();
    _refreshUsage();
    _loadAppVersion();
    _initBubbleState();
    _initKeepAliveState();
    _voiceConnState = widget.store.connState;
    unawaited(_initVoiceSettings());
    // 连接状态等 store 变化实时刷新（修复：旧版离开页面重进才能看到状态更新）
    widget.store.addListener(_onStoreChanged);
  }

  /// 设置页的语音方式 flow（与 ChatScreen 各建一个实例，共享同一份 VoicePrefs 偏好；
  /// 方式变更通过 VoicePrefs.methodRevision 双向同步）。
  Future<void> _initVoiceSettings() async {
    final flow = VoiceFlow(
      api: widget.store.api,
      platform: widget.voicePlatform ?? const MethodChannelVoicePlatform(),
      prefs: widget.voicePrefs ?? const VoicePrefs(),
    );
    // 立即持有引用：init 尚未完成时页面被销毁，dispose 也能取消能力探测定时器。
    _voiceFlow = flow;
    try {
      await flow.init();
      _voiceCloudConsentGiven = await flow.cloudConsentGiven();
    } catch (_) {
      // 能力/偏好读取失败：保留卡片但显示 fail-closed 状态，文字输入不受影响。
    }
    if (!mounted) {
      if (identical(_voiceFlow, flow)) _voiceFlow = null;
      flow.dispose();
      return;
    }
    setState(() => _voiceSettingsLoading = false);
  }

  Future<void> _refreshVoiceSettings() async {
    final flow = _voiceFlow;
    if (flow == null) return;
    await flow.refreshSystemCapability();
    // 手动刷新/连接建立时必须现取（忽略失败退避窗口）。
    await flow.refreshCatalog(force: true);
    final consent = await flow.cloudConsentGiven();
    if (!mounted) return;
    setState(() => _voiceCloudConsentGiven = consent);
  }

  Future<void> _selectVoiceMethod(VoiceMethod method) async {
    final flow = _voiceFlow;
    if (flow == null) return;
    final changed = await flow.chooseMethod(method);
    if (!mounted) return;
    if (!changed) {
      showToast(
        context,
        L10n.t(
          '当前状态不允许切换语音识别方式，请先结束录音/识别。',
          'Cannot switch voice recognition method right now; finish recording or recognition first.',
        ),
      );
      return;
    }
    showToast(
      context,
      L10n.t(
        '已切换为「${voiceMethodTitle(method)}」，立即生效并记住。',
        'Switched to "${voiceMethodTitle(method)}"; applied immediately and remembered.',
      ),
    );
  }

  Future<void> _initBubbleState() async {
    final on = await Floating.isRunning();
    // 互斥兜底（build 31）：设置页在 IndexedStack 里随 App 启动就 initState，
    // 保活开着时不能按残留的旧偏好把宠物拉回来。
    final prefs = await SharedPreferences.getInstance();
    final keepAliveOn = prefs.getBool(BackgroundKeepAlive.prefKey) ?? false;
    if (keepAliveOn && widget.store.floatingEnabled) {
      await widget.store.setFloatingEnabled(false); // 纠正偏好，下次启动不再冲突
    }
    final want = keepAliveOn ? false : widget.store.floatingEnabled;
    final canOverlay = await Floating.canDrawOverlay();
    // v2.7.2：偏好是开但服务没跑（清理后台/重启后）→ 自动拉起，开关保持开
    if (want && !on && canOverlay) {
      await Floating.setPetConfig(
        height: widget.store.petHeight,
        reducedMotion: widget.store.petReducedMotion,
        edgeHide: widget.store.petEdgeHide,
        hideInApp: widget.store.petHideInApp,
      );
      await Floating.start();
      unawaited(
        Floating.setBalanceAlert(
          widget.store.balanceAlert,
          widget.store.balanceThreshold,
        ),
      );
    }
    // v2.7.2 review(M7)：权限被撤销时开关显示关（此前 want||on 会假开——球实际不在）
    if (mounted) setState(() => _bubbleOn = on || (want && canOverlay));
  }

  /// 桌面宠物开关：打开需悬浮窗权限（未授权 → 居中弹窗引导），关闭即停止服务。
  /// 读取后台保活开关（默认关）。
  Future<void> _initKeepAliveState() async {
    final prefs = await SharedPreferences.getInstance();
    final on = prefs.getBool(BackgroundKeepAlive.prefKey) ?? false;
    if (!mounted) return;
    setState(() => _keepAliveOn = on);
    // 开关是"开"但服务没跑（冷启动时 Activity 尚未 resumed、或被系统杀过）：
    // 设置页在前台，这里补一次启动，失败把原因显示出来。
    if (on && !BackgroundKeepAlive.instance.running) {
      final ok = await BackgroundKeepAlive.instance.setEnabled(
        true,
        appVisible: true,
      );
      NotifyDiag.keepAliveRunning = ok;
      AppLog.instance.log(
        '保活：设置页补启动 → $ok（${BackgroundKeepAlive.instance.lastError ?? "无错误"}）',
      );
      if (mounted) setState(() {});
    }
    // 读一次原生状态（服务是否真在跑、跑了多久），并每 5 秒刷新，便于现场观察。
    await BackgroundKeepAlive.instance.refreshStatus();
    if (mounted) setState(() {});
    _diagTimer?.cancel();
    _diagTimer = Timer.periodic(const Duration(seconds: 5), (_) async {
      await BackgroundKeepAlive.instance.refreshStatus();
      if (mounted) setState(() {});
    });
  }

  /// 后台保活开关：与桌面宠物互斥（同时开会有两条常驻通知）。
  Future<void> _toggleKeepAlive(bool v) async {
    if (v) {
      // 评审 P1-4：通知权限被拒时服务能跑但提醒看不见，插件还会误判"在线"。
      // 先把权限要到，拿不到就不启动，并说明原因。
      final granted = await LocalNotifier.instance.ensurePermission();
      if (!granted) {
        if (!mounted) return;
        setState(() => _keepAliveOn = false);
        showToast(
          context,
          L10n.t(
            '需要通知权限才能后台提醒，请在系统设置中允许',
            'Notification permission is required for background alerts',
          ),
        );
        return;
      }
      if (_bubbleOn) {
        // 互斥：先停掉宠物服务（它会自己管理前台服务与 SSE）。
        await Floating.stop();
        // 持久化也要一起改，否则重启后 restoreFloating() 会按旧偏好把宠物拉回来。
        await widget.store.setFloatingEnabled(false);
        if (!mounted) return;
        setState(() => _bubbleOn = false);
        showToast(
          context,
          L10n.t(
            '已关闭桌面宠物（两者互斥）',
            'Desktop pet turned off (mutually exclusive)',
          ),
        );
      }
    }
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(BackgroundKeepAlive.prefKey, v);
    final ok = await BackgroundKeepAlive.instance.setEnabled(
      v,
      appVisible: true,
    );
    if (!mounted) return;
    setState(() => _keepAliveOn = v);
    if (v && !ok) {
      // 失败就把开关退回去：之前是"点了开着、实际没跑"，用户无从判断。
      await prefs.setBool(BackgroundKeepAlive.prefKey, false);
      if (!mounted) return;
      setState(() => _keepAliveOn = false);
      showToast(
        context,
        '${L10n.t('启动失败：', 'Start failed: ')}'
        '${BackgroundKeepAlive.instance.lastError ?? L10n.t('请回到前台后再试', 'try again in the foreground')}',
      );
    }
  }

  Future<void> _toggleBubble(bool v) async {
    if (v) {
      // 互斥的另一半（评审 P1-7）：开宠物要先停保活，否则两条常驻通知并存。
      if (_keepAliveOn) {
        await BackgroundKeepAlive.instance.setEnabled(false, appVisible: true);
        final prefs = await SharedPreferences.getInstance();
        await prefs.setBool(BackgroundKeepAlive.prefKey, false);
        if (mounted) {
          setState(() => _keepAliveOn = false);
          showToast(
            context,
            L10n.t(
              '已关闭后台提醒（两者互斥）',
              'Background alerts turned off (mutually exclusive)',
            ),
          );
        }
      }
      final ok = await Floating.canDrawOverlay();
      if (!ok) {
        if (!mounted) return;
        final go = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: Text(L10n.t('需要悬浮窗权限', 'Overlay permission needed')),
            content: Text(
              L10n.t(
                '开启桌面宠物需要在系统设置中允许「显示在其他应用上层」。\n点击【去开启】跳转系统设置。',
                'The desktop pet needs the "display over other apps" permission.\nTap Open Settings to grant it.',
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(false),
                child: Text(L10n.t('取消', 'Cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.of(ctx).pop(true),
                child: Text(L10n.t('去开启', 'Open Settings')),
              ),
            ],
          ),
        );
        if (go == true) {
          await Floating.openOverlaySettings();
        }
        return; // 授权后由用户重新打开开关（或重进页面状态同步）
      }
      try {
        await Floating.setPetConfig(
          height: widget.store.petHeight,
          reducedMotion: widget.store.petReducedMotion,
          edgeHide: widget.store.petEdgeHide,
          hideInApp: widget.store.petHideInApp,
        );
        await Floating.start();
      } catch (e) {
        if (mounted) {
          setState(() => _bubbleOn = false);
          showToast(context, '${L10n.t('桌面宠物启动失败：', 'Pet start failed: ')}$e');
        }
        return;
      }
      await widget.store.setFloatingEnabled(true); // v2.7.2：持久化开关（await 确保落盘）
      if (mounted) setState(() => _bubbleOn = true);
    } else {
      await Floating.stop();
      await widget.store.setFloatingEnabled(false); // v2.7.2：持久化开关
      if (mounted) setState(() => _bubbleOn = false);
    }
  }

  @override
  void dispose() {
    _diagTimer?.cancel();
    _voiceFlow?.dispose();
    _voiceFlow = null;
    widget.store.removeListener(_onStoreChanged);
    super.dispose();
  }

  void _onStoreChanged() {
    final conn = widget.store.connState;
    if (conn != _voiceConnState) {
      final becameConnected = conn == 'connected';
      _voiceConnState = conn;
      // 设置页常驻 IndexedStack；连接建立后现取一次语音能力，避免停留在启动时
      // 的 fail-closed 快照。
      if (becameConnected) unawaited(_refreshVoiceSettings());
    }
    if (mounted) setState(() {});
  }

  Future<void> _loadAppVersion() async {
    try {
      final info = await PackageInfo.fromPlatform();
      if (!mounted) return;
      setState(() {
        _appVersion = '${info.version}+${info.buildNumber}';
      });
    } catch (_) {
      // 读取失败时版本行显示 App 端为「…」
    }
  }

  /// 手动切换连接地址（回家想切回局域网 / 出门想切蒲公英时用）。
  Future<void> _pickAddress() async {
    final candidates = api.baseUrls;
    if (candidates.isEmpty) return;
    final current = api.baseUrl;
    final choice = await showModalBottomSheet<String>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
              child: Text(
                L10n.t('选择连接地址', 'Choose address'),
                style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700),
              ),
            ),
            // 候选地址随使用动态累积（局域网/组网/历史地址），列表区可滚动防溢出
            Flexible(
              child: ListView(
                shrinkWrap: true,
                children: [
                  for (final c in candidates)
                    ListTile(
                      dense: true,
                      leading: Icon(
                        c == current
                            ? Icons.check_circle
                            : Icons.circle_outlined,
                        size: 18,
                        color: c == current
                            ? DshColors.brand(context)
                            : DshColors.ink3(context),
                      ),
                      title: Text(
                        c,
                        style: TextStyle(
                          fontSize: 13.5,
                          color: c == current ? DshColors.brand(context) : null,
                        ),
                      ),
                      onTap: () => Navigator.of(ctx).pop(c),
                    ),
                ],
              ),
            ),
            const SizedBox(height: 6),
          ],
        ),
      ),
    );
    if (choice == null || choice == current || !mounted) return;
    final err = await widget.store.switchBase(choice);
    if (!mounted) return;
    if (err != null) {
      ScaffoldMessenger.of(context)
        ..clearSnackBars()
        ..showSnackBar(
          SnackBar(
            content: Text(err),
            duration: const Duration(milliseconds: 2000),
            behavior: SnackBarBehavior.floating,
          ),
        );
    } else {
      showToast(context, L10n.t('已切换 → ', 'Switched to ') + choice);
    }
  }

  String _gitTabName(String id) => switch (id) {
    'branches' => L10n.t('分支', 'Branches'),
    'graph' => L10n.t('图谱', 'Graph'),
    'worktree' => L10n.t('工作区', 'Worktree'),
    'fileHistory' => L10n.t('文件历史', 'History'),
    _ => id,
  };

  String get _gitTabsSummary =>
      widget.store.gitTabs.map(_gitTabName).join(' · ');

  String get _gitGraphLimitSummary => switch (widget.store.gitGraphBranchLimit) {
    GitGraphBranchLimit.five => '5',
    GitGraphBranchLimit.ten => '10',
    GitGraphBranchLimit.unlimited => L10n.t('不限', 'Unlimited'),
  };

  String get _gitGraphLimitSub => switch (widget.store.gitGraphBranchLimit) {
    GitGraphBranchLimit.five => L10n.t(
      '最多同时选中 5 个分支（默认）；下次打开分支图时生效',
      'Up to 5 selected branches (default); applies the next time you open the branch graph',
    ),
    GitGraphBranchLimit.ten => L10n.t(
      '最多同时选中 10 个分支；下次打开分支图时生效',
      'Up to 10 selected branches; applies the next time you open the branch graph',
    ),
    GitGraphBranchLimit.unlimited => L10n.t(
      '不限制已选分支数；大仓库可能较慢，30 秒超时会提示改回 10 档',
      'No cap on selected branches; large repos may be slow, and a 30s timeout suggests switching to 10',
    ),
  };

  Future<void> _pickGitGraphLimit() async {
    setState(() => _showInlineGitLimit = !_showInlineGitLimit);
  }

  Widget _inlineGitLimitOptions() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            L10n.t('Git 分支图上限', 'Git branch graph limit'),
            style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
          ),
          Text(
            L10n.t(
              '对所有仓库生效；下次打开分支图时生效',
              'Applies to all repositories; takes effect the next time the branch graph opens',
            ),
            style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
          ),
          for (final limit in GitGraphBranchLimit.values)
            InkWell(
              key: Key('git-graph-limit-${limit.storageValue}'),
              onTap: () async {
                await widget.store.setGitGraphBranchLimit(limit);
                if (mounted) setState(() => _showInlineGitLimit = false);
              },
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 10),
                child: Text(
                  limit == widget.store.gitGraphBranchLimit
                      ? '${_inlineLimitLabel(limit)}  ${L10n.t('当前', 'Current')}'
                      : _inlineLimitLabel(limit),
                  style: const TextStyle(fontSize: 14),
                ),
              ),
            ),
          InkWell(
            key: const Key('git-graph-limit-cancel'),
            onTap: () => setState(() => _showInlineGitLimit = false),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 10),
              child: Text(L10n.t('取消', 'Cancel')),
            ),
          ),
        ],
      ),
    );
  }

  String _inlineLimitLabel(GitGraphBranchLimit limit) => switch (limit) {
    GitGraphBranchLimit.five => '5',
    GitGraphBranchLimit.ten => '10',
    GitGraphBranchLimit.unlimited => L10n.t('不限', 'Unlimited'),
  };

  Future<void> _pickGitTabs() async {
    var selected = List<String>.of(widget.store.gitTabs);
    final result = await showDialog<List<String>>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: Text(L10n.t('Git 标签页', 'Git tabs')),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                L10n.t(
                  '选择 1–3 项并调整顺序；第一项为默认页。',
                  'Choose 1–3 tabs and reorder them; the first is the default.',
                ),
              ),
              const SizedBox(height: 4),
              Text(
                L10n.t(
                  '“文件历史”需要宿主支持；旧版宿主上该 tab 会降级为不可用提示。',
                  'File history requires host support; on older hosts the tab degrades to an unavailable notice.',
                ),
                key: const Key('git-tabs-file-history-note'),
                style: Theme.of(context).textTheme.bodySmall,
              ),
              const SizedBox(height: 8),
              for (final id in [
                ...selected,
                ...AppStore.gitTabIds.where((id) => !selected.contains(id)),
              ])
                Builder(
                  builder: (context) {
                    final isSelected = selected.contains(id);
                    final index = selected.indexOf(id);
                    return Semantics(
                      label: _gitTabName(id),
                      child: CheckboxListTile(
                        contentPadding: EdgeInsets.zero,
                        title: Text(_gitTabName(id)),
                        value: isSelected,
                        onChanged:
                            (isSelected && selected.length == 1) ||
                                (!isSelected && selected.length == 3)
                            ? null
                            : (value) {
                                if (value == true && selected.length < 3) {
                                  setDialogState(() => selected.add(id));
                                } else if (value == false &&
                                    selected.length > 1) {
                                  setDialogState(() => selected.remove(id));
                                }
                              },
                        secondary: isSelected
                            ? Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  IconButton(
                                    tooltip: L10n.t(
                                      '上移 ${_gitTabName(id)}',
                                      'Move ${_gitTabName(id)} up',
                                    ),
                                    onPressed: index > 0
                                        ? () => setDialogState(() {
                                            selected.removeAt(index);
                                            selected.insert(index - 1, id);
                                          })
                                        : null,
                                    icon: const Icon(Icons.arrow_upward),
                                  ),
                                  IconButton(
                                    tooltip: L10n.t(
                                      '下移 ${_gitTabName(id)}',
                                      'Move ${_gitTabName(id)} down',
                                    ),
                                    onPressed: index < selected.length - 1
                                        ? () => setDialogState(() {
                                            selected.removeAt(index);
                                            selected.insert(index + 1, id);
                                          })
                                        : null,
                                    icon: const Icon(Icons.arrow_downward),
                                  ),
                                ],
                              )
                            : null,
                      ),
                    );
                  },
                ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext),
              child: Text(L10n.t('取消', 'Cancel')),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialogContext, selected),
              child: Text(L10n.t('保存', 'Save')),
            ),
          ],
        ),
      ),
    );
    if (result != null) await widget.store.setGitTabs(result);
  }

  Future<void> _refreshUsage() async {
    if (_usageBusy) return;
    setState(() {
      _usageBusy = true;
      _usageError = null;
    });
    try {
      final snapshot = await api.accountUsage();
      if (!mounted) return;
      final deepSeek = snapshot.sourceOf('deepseek');
      final total = deepSeek?.amountNumber;
      setState(() {
        _usage = snapshot;
        _usageError = snapshot.failedCount > 0 ? 'partial' : null;
      });
      // 余额联动悬浮球与预警仍只使用 DeepSeek 金额余额。
      if (total != null) unawaited(Floating.notifyBalance(total));
      if (widget.store.balanceAlert &&
          total != null &&
          total < widget.store.balanceThreshold &&
          !_alertShown) {
        _alertShown = true;
        showToast(
          context,
          L10n.t('余额不足 ¥', 'Low balance ¥') +
              total.toStringAsFixed(1) +
              L10n.t('，建议及时充值', ' — consider topping up'),
        );
      }
    } catch (e) {
      if (!mounted) return;
      final oldPlugin = e is ApiException && e.code == 'not-found';
      setState(() {
        // 保留最后一次成功快照，避免短暂网络失败把账户摘要清空。
        _usageError = oldPlugin ? 'outdated' : 'failed';
      });
    } finally {
      if (mounted) setState(() => _usageBusy = false);
    }
  }

  /// 阈值显示格式：整数不带小数（¥10），非整数两位（¥12.50）。
  String _fmtThreshold(double v) =>
      v == v.roundToDouble() ? v.round().toString() : v.toStringAsFixed(2);

  /// v3.1.2：发送测试通知——逐个通道验证（服务端绕过节流）。
  Future<void> _sendTestPush() async {
    try {
      final r = await api.pushTest();
      final results = (r['results'] as List? ?? []).whereType<Map>().toList();
      final okCount = results.where((e) => e['ok'] == true).length;
      if (mounted) {
        showToast(
          context,
          L10n.t(
            '测试通知已发送（$okCount/${results.length} 个通道成功）',
            'Test sent ($okCount/${results.length} channels OK)',
          ),
        );
      }
    } catch (e) {
      if (mounted) showToast(context, '${L10n.t('发送失败：', 'Send failed: ')}$e');
    }
  }

  /// 余额预警阈值选择：¥5 / ¥10 / ¥20 / ¥50 / 自定义输入。
  Future<void> _pickThreshold() async {
    final presets = [5.0, 10.0, 20.0, 50.0];
    final current = widget.store.balanceThreshold;
    final scheme = Theme.of(context);
    final brand = DshColors.brand(context);
    final selected = await showModalBottomSheet<double>(
      context: context,
      backgroundColor: scheme.scaffoldBackgroundColor,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 16, 20, 4),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  L10n.t('余额预警阈值', 'Low-balance threshold'),
                  style: const TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ),
            ...presets.map(
              (p) => ListTile(
                dense: true,
                title: Text(
                  '¥${_fmtThreshold(p)}',
                  style: const TextStyle(fontSize: 15),
                ),
                trailing: p == current
                    ? Icon(Icons.check, size: 18, color: brand)
                    : null,
                onTap: () => Navigator.of(ctx).pop(p),
              ),
            ),
            ListTile(
              dense: true,
              title: Text(
                L10n.t('自定义…', 'Custom…'),
                style: const TextStyle(fontSize: 15),
              ),
              onTap: () async {
                Navigator.of(ctx).pop();
                final ctrl = TextEditingController(
                  text: current == current.roundToDouble()
                      ? current.round().toString()
                      : current.toStringAsFixed(2),
                );
                final v = await showDialog<String>(
                  context: context,
                  builder: (dctx) => AlertDialog(
                    title: Text(
                      L10n.t('自定义阈值（元）', 'Custom threshold (¥)'),
                      style: const TextStyle(fontSize: 16),
                    ),
                    content: TextField(
                      controller: ctrl,
                      autofocus: true,
                      keyboardType: const TextInputType.numberWithOptions(
                        decimal: true,
                      ),
                      decoration: const InputDecoration(hintText: '10'),
                    ),
                    actions: [
                      TextButton(
                        onPressed: () => Navigator.of(dctx).pop(),
                        child: Text(L10n.t('取消', 'Cancel')),
                      ),
                      TextButton(
                        onPressed: () => Navigator.of(dctx).pop(ctrl.text),
                        child: Text(
                          L10n.t('确定', 'OK'),
                          style: TextStyle(color: brand),
                        ),
                      ),
                    ],
                  ),
                );
                if (v != null && v.trim().isNotEmpty) {
                  final parsed = double.tryParse(v.trim());
                  if (parsed != null && parsed > 0) {
                    await widget.store.setBalanceThreshold(parsed);
                    if (mounted) {
                      showToast(
                        context,
                        L10n.t('阈值已设为 ¥', 'Threshold set to ¥') +
                            _fmtThreshold(parsed),
                      );
                    }
                  } else if (mounted) {
                    showToast(
                      context,
                      L10n.t('请输入大于 0 的金额', 'Enter an amount greater than 0'),
                    );
                  }
                }
              },
            ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (selected != null) {
      await widget.store.setBalanceThreshold(selected);
    }
  }

  bool get _deepSeekLow =>
      widget.store.balanceAlert &&
      ((_usage?.sourceOf('deepseek')?.amountNumber ?? double.infinity) <
          widget.store.balanceThreshold);

  String? get _usageErrorText => switch (_usageError) {
    'partial' => L10n.t('部分额度来源刷新失败', 'Some usage sources failed to refresh'),
    'outdated' => L10n.t('电脑端插件版本过旧', 'Desktop plugin is outdated'),
    'failed' => L10n.t('额度查询失败', 'Usage query failed'),
    _ => null,
  };

  /// 用量与额度摘要（build 时求值：语言切换后即时换语言）。
  String get _usageLabel {
    if (_usageBusy && _usage == null) return L10n.t('查询中…', 'Loading…');
    if (_usageErrorText != null) return _usageErrorText!;
    final sources = _usage?.sources;
    if (sources == null) return L10n.t('尚未查询', 'Not queried yet');
    final count = sources.where((source) => source.available).length;
    if (count == 0) return L10n.t('暂无可用额度来源', 'No usage sources');
    return L10n.t(
      '$count 个来源可用',
      '$count source${count == 1 ? '' : 's'} available',
    );
  }

  Future<void> _openUsage() async {
    await Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => UsageScreen(store: widget.store, initial: _usage),
      ),
    );
    if (mounted) unawaited(_refreshUsage());
  }

  Future<void> _loadDiag() async {
    try {
      final d = await api.diagnostics();
      if (!mounted) return;
      final now = DateTime.now();
      setState(() {
        _diag = d;
        _diagLoaded = true;
        _diagTime =
            '${now.hour.toString().padLeft(2, '0')}:${now.minute.toString().padLeft(2, '0')}:${now.second.toString().padLeft(2, '0')}';
      });
    } catch (e) {
      // 刷新失败：清空旧数据，明确显示「检测失败」而非静默展示过期结果
      if (!mounted) return;
      setState(() {
        _diag = null;
        _diagTime = '';
      });
      AppLog.instance.log('环境诊断失败: $e');
    }
  }

  String get _diagText => buildDiagnosticsText(_diag);

  /// 外观：主题皮肤（4 选 1）+ App 图标（8 选 1，仅 Android）。
  Widget _appearanceCard() {
    final en = L10n.lang == 'en';
    final ink3 = DshColors.ink3(context);
    return _card(L10n.t('外观', 'Appearance'), [
      Padding(
        padding: const EdgeInsets.only(top: 8, bottom: 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Text(
                  L10n.t('主题皮肤', 'Theme skin'),
                  style: const TextStyle(fontSize: 14),
                ),
                const Spacer(),
                Text(
                  widget.store.skin.labelFor(en),
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: DshColors.brand(context),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            Row(
              children: [
                for (var i = 0; i < DshSkin.values.length; i++) ...[
                  if (i > 0) const SizedBox(width: 8),
                  _skinTile(DshSkin.values[i]),
                ],
              ],
            ),
          ],
        ),
      ),
      const SizedBox(height: 10),
      Divider(height: 1, color: DshColors.line(context)),
      Padding(
        padding: const EdgeInsets.only(top: 12, bottom: 6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Text(
                  L10n.t('App 图标', 'App icon'),
                  style: const TextStyle(fontSize: 14),
                ),
                const Spacer(),
                Text(
                  AppIconStyle.byId(widget.store.appIcon).labelFor(en),
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: DshColors.brand(context),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 3),
            Text(
              L10n.t(
                '默认是 DSH 原图标；切换后桌面可能需刷新一次',
                'DSH default is kept; the launcher may need a refresh after switching',
              ),
              style: TextStyle(fontSize: 11, color: ink3),
            ),
            const SizedBox(height: 10),
            if (!AppIconSwitcher.supported)
              Text(
                L10n.t('当前平台不支持切换桌面图标', 'Icon switching is Android-only'),
                style: TextStyle(fontSize: 11, color: ink3),
              )
            else
              GridView.count(
                crossAxisCount: 4,
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                mainAxisSpacing: 10,
                crossAxisSpacing: 8,
                childAspectRatio: 0.82,
                children: [
                  for (final icon in AppIconStyle.all) _iconTile(icon),
                ],
              ),
          ],
        ),
      ),
      const SizedBox(height: 10),
      Divider(height: 1, color: DshColors.line(context)),
      // v3.2.2 build 27：从「桌面宠物」卡挪来——它同时管桌宠、首页角色与首页背景，属于外观。
      Padding(
        padding: const EdgeInsets.only(top: 4),
        child: _row(
          leading: const Icon(Icons.motion_photos_off_outlined),
          title: L10n.t('减少动效', 'Reduce motion'),
          sub: L10n.t(
            '桌面宠物、首页角色与背景动画一起静止（系统「移除动画」始终优先）',
            'Freezes the desktop pet, home character and background (system setting wins)',
          ),
          trailing: DshSwitch(
            value: widget.store.petReducedMotion,
            onChanged: (v) => widget.store.setPetReducedMotion(v),
          ),
        ),
      ),
    ]);
  }

  Widget _skinTile(DshSkin s) {
    final en = L10n.lang == 'en';
    final selected = widget.store.skin == s;
    // 预览用「签名色」：深潜/星海展示暗色，汽水/默认展示亮色，避免四张卡都发白。
    final previewBrightness = s == DshSkin.abyss || s == DshSkin.whale
        ? Brightness.dark
        : Brightness.light;
    final p = DshPalette.of(s, previewBrightness);
    return Expanded(
      child: InkWell(
        onTap: () async {
          await widget.store.setSkin(s);
          if (!mounted) return;
          showToast(context, L10n.t('已切换皮肤：${s.label}', 'Skin: ${s.labelEn}'));
        },
        borderRadius: BorderRadius.circular(12),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 180),
          padding: const EdgeInsets.symmetric(vertical: 9, horizontal: 4),
          decoration: BoxDecoration(
            color: selected ? p.brandSoft : DshColors.surface(context),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected ? p.brand : DshColors.line(context),
              width: selected ? 1.5 : 1,
            ),
          ),
          child: Stack(
            clipBehavior: Clip.none,
            children: [
              Column(
                children: [
                  Container(
                    width: 46,
                    height: 30,
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(7),
                      gradient: LinearGradient(
                        begin: Alignment.topLeft,
                        end: Alignment.bottomRight,
                        colors: [p.gradientTop, p.gradientBottom],
                      ),
                      border: Border.all(color: p.line),
                    ),
                    child: Align(
                      alignment: const Alignment(0, 0.6),
                      child: Container(
                        width: 18,
                        height: 3,
                        decoration: BoxDecoration(
                          color: p.accent,
                          borderRadius: BorderRadius.circular(99),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    s.labelFor(en),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 9.5,
                      fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
                      color: selected ? p.brand : DshColors.ink2(context),
                    ),
                  ),
                ],
              ),
              if (selected)
                Positioned(
                  top: -5,
                  right: -2,
                  child: Container(
                    decoration: BoxDecoration(
                      color: DshColors.surface(context),
                      shape: BoxShape.circle,
                    ),
                    child: Icon(Icons.check_circle, size: 13, color: p.brand),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _iconTile(AppIconStyle icon) {
    final en = L10n.lang == 'en';
    final selected = widget.store.appIcon == icon.id;
    return InkWell(
      onTap: () => _pickAppIcon(icon),
      borderRadius: BorderRadius.circular(12),
      child: Column(
        children: [
          Container(
            width: 52,
            height: 52,
            padding: const EdgeInsets.all(2),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(14),
              border: Border.all(
                color: selected ? DshColors.brand(context) : Colors.transparent,
                width: 2,
              ),
            ),
            child: ClipRRect(
              borderRadius: BorderRadius.circular(11),
              child: Image.asset(icon.asset, fit: BoxFit.cover),
            ),
          ),
          const SizedBox(height: 4),
          Text(
            icon.labelFor(en),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 8.5,
              fontWeight: selected ? FontWeight.w700 : FontWeight.w400,
              color: selected
                  ? DshColors.brand(context)
                  : DshColors.ink2(context),
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _pickAppIcon(AppIconStyle icon) async {
    if (!AppIconSwitcher.supported) return;
    if (widget.store.appIcon == icon.id) return;
    final ok = await AppIconSwitcher.set(icon.id);
    if (!mounted) return;
    if (!ok) {
      showToast(
        context,
        L10n.t('图标切换失败，请稍后再试', 'Failed to switch the icon. Try again later.'),
      );
      return;
    }
    await widget.store.setAppIcon(icon.id);
    if (!mounted) return;
    showToast(
      context,
      L10n.t(
        '已切换桌面图标；若桌面没变，回桌面刷新一下',
        'Icon changed. Refresh your launcher if it still shows the old one.',
      ),
    );
  }

  Widget _card(String title, List<Widget> children) {
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        boxShadow: Theme.of(context).brightness == Brightness.dark
            ? DshTheme.shadowDark
            : DshTheme.shadow,
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 10, bottom: 2),
              child: Text(
                title.toUpperCase(),
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                  letterSpacing: 0.5,
                  color: DshColors.ink3(context),
                ),
              ),
            ),
            ...children,
          ],
        ),
      ),
    );
  }

  Widget _row({
    Key? key,
    required Widget leading,
    required String title,
    String? sub,
    Widget? trailing,
    VoidCallback? onTap,
  }) {
    final ink3 = DshColors.ink3(context);
    final line = DshColors.line(context);
    return InkWell(
      key: key,
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 12),
        decoration: BoxDecoration(
          border: Border(bottom: BorderSide(color: line, width: 1)),
        ),
        child: Row(
          children: [
            Icon(
              leading is Icon ? leading.icon : Icons.circle,
              size: 15,
              color: ink3,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title, style: const TextStyle(fontSize: 14)),
                  if (sub != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 1),
                      child: Text(
                        sub,
                        style: TextStyle(fontSize: 11, color: ink3),
                      ),
                    ),
                ],
              ),
            ),
            if (trailing != null) ...[trailing],
            if (onTap != null) Icon(Icons.chevron_right, size: 16, color: ink3),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final store = widget.store;
    final ink3 = DshColors.ink3(context);
    final brand = DshColors.brand(context);
    final danger = DshColors.danger(context);
    final ok = DshColors.ok(context);
    final warn = DshColors.warn(context);

    String permName(String? id) => permNameOf(id) ?? '…';
    String presetName(String? id) => switch (id) {
      'standard' => L10n.t('标准模式', 'Standard'),
      'code' => L10n.t('PTC 模式', 'PTC'),
      'minimal' => L10n.t('极简模式', 'Minimal'),
      'cordis' => L10n.t('创造模式', 'Creative'),
      _ => '…',
    };

    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        _card(L10n.t('连接', 'Connection'), [
          _row(
            leading: const Icon(Icons.computer_outlined),
            title: L10n.t('电脑地址', 'PC address'),
            sub: api.baseUrls.length > 1
                ? L10n.t(
                    '${api.baseUrl} · 共 ${api.baseUrls.length} 个地址自动切换 · 点按手动切换',
                    '${api.baseUrl} · ${api.baseUrls.length} addresses · tap to switch',
                  )
                : api.baseUrl,
            onTap: () => _pickAddress(),
            // 连接状态实时显示（修复：旧版写死「已连接」，断线也显示绿色已连接）
            trailing: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  width: 8,
                  height: 8,
                  decoration: BoxDecoration(
                    color: switch (store.connState) {
                      'connected' => ok,
                      'connecting' => warn,
                      _ => ink3,
                    },
                    shape: BoxShape.circle,
                  ),
                ),
                const SizedBox(width: 5),
                Text(
                  switch (store.connState) {
                    'connected' => L10n.t('已连接', 'Connected'),
                    'connecting' => L10n.t('连接中…', 'Connecting…'),
                    _ => L10n.t('离线 · 自动重连', 'Offline · reconnecting'),
                  },
                  style: TextStyle(
                    fontSize: 12,
                    color: switch (store.connState) {
                      'connected' => ok,
                      'connecting' => warn,
                      _ => ink3,
                    },
                  ),
                ),
              ],
            ),
          ),
          if (store.connections != null)
            _row(
              leading: const Icon(Icons.devices_outlined),
              title: L10n.t('我的电脑', 'My computers'),
              sub: store.connections?.active?.displayName ?? '',
              trailing: const Icon(Icons.chevron_right),
              onTap: () => showConnectionProfilesScreen(context, store),
            ),
          _row(
            leading: const Icon(Icons.settings_outlined),
            title: L10n.t('重新配置连接', 'Reconfigure connection'),
            sub: L10n.t('更换电脑地址或访问口令', 'Change PC address or token'),
            trailing: Text(
              L10n.t('配置 ▸', 'Configure ▸'),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: () => widget.onReconfigure(),
          ),
        ]),
        _card(L10n.t('语音识别方式', 'Voice input method'), [
          if (_voiceSettingsLoading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 12),
              child: Center(
                child: SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              ),
            )
          else if (_voiceFlow case final flow?)
            VoiceMethodSettingsSection(
              flow: flow,
              onRefresh: _refreshVoiceSettings,
              onSelect: _selectVoiceMethod,
              cloudConsentGiven: _voiceCloudConsentGiven,
            )
          else
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 10),
              child: Text(
                L10n.t(
                  '语音能力暂不可用；文字输入不受影响。',
                  'Voice capability is unavailable; typing still works.',
                ),
                style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
              ),
            ),
        ]),
        // v3.1.2：推送通道自检（配置在电脑端 cordis.patch.yml 的 pushUrls）
        _card(L10n.t('通知', 'Notifications'), [
          _row(
            leading: const Icon(Icons.notifications_active_outlined),
            title: L10n.t('发送测试通知', 'Send test notification'),
            sub: L10n.t(
              '验证推送通道（电脑端 cordis.patch.yml 配置）',
              'Verify push channels (configured on the PC)',
            ),
            trailing: Text(
              L10n.t('发送 ▸', 'Send ▸'),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: _sendTestPush,
          ),
          _row(
            leading: const Icon(Icons.ads_click_outlined),
            title: L10n.t('App 内提醒', 'In-app alerts'),
            sub: L10n.t(
              '默认跟随系统通知：系统通知能到就不再弹横幅，避免同一件事提醒两遍',
              'Follows system notifications: no duplicate banner when the system one arrives',
            ),
            trailing: Text(
              _inAppAlertsLabel(),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: _pickInAppAlerts,
          ),
        ]),
        _card(L10n.t('默认配置', 'Defaults'), [
          _row(
            leading: const Icon(Icons.security_outlined),
            title: L10n.t('默认权限预设', 'Default permission'),
            sub: L10n.t('作用于之后新建的会话', 'Applies to new sessions'),
            trailing: Text(
              permName(store.catalog?.defaults['permissionPreset'] as String?),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: () => _pickDefaultPerm(store),
          ),
          _row(
            leading: const Icon(Icons.bolt_outlined),
            title: L10n.t('默认 Agent 预设', 'Default agent preset'),
            sub: L10n.t('作用于之后新建的会话', 'Applies to new sessions'),
            trailing: Text(
              presetName(store.catalog?.defaults['agentPreset'] as String?),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: () => _pickDefaultPreset(store),
          ),
          _row(
            leading: const Icon(Icons.dns_outlined),
            title: L10n.t('模型提供商', 'Model providers'),
            sub: L10n.t(
              '与 PC 端「设置 → 模型」同一配置通道',
              'Same channel as PC Settings → Models',
            ),
            trailing: Text(
              L10n.t('管理', 'Manage'),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: () {
              // Phase 2：与模型弹层共用提供商页打开入口
              openProviders(context, store);
            },
          ),
        ]),
        _card(L10n.t('账户', 'Account'), [
          _row(
            leading: const Icon(Icons.account_balance_wallet_outlined),
            title: L10n.t('用量与额度', 'Usage & allowance'),
            sub: _usageLabel,
            trailing: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  _usage == null
                      ? '—'
                      : '${_usage!.sources.where((source) => source.available).length}',
                  style: TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w600,
                    color: _deepSeekLow ? danger : brand,
                  ),
                ),
                if (_usageBusy)
                  const Padding(
                    padding: EdgeInsets.only(left: 8),
                    child: SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  ),
              ],
            ),
            onTap: _openUsage,
          ),
          _row(
            leading: const Icon(Icons.add_card_outlined),
            title: L10n.t('充值', 'Top up'),
            sub: L10n.t('跳转 DeepSeek 开放平台', 'Go to DeepSeek Open Platform'),
            trailing: Text(
              L10n.t('去充值 ▸', 'Top up ▸'),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: () => launchUrl(
              // 以电脑端插件配置为准（catalog.rechargeUrl），缺省回退官方充值页
              Uri.parse(
                store.catalog?.rechargeUrl ??
                    'https://platform.deepseek.com/top_up',
              ),
              mode: LaunchMode.externalApplication,
            ),
          ),
          _row(
            leading: const Icon(Icons.notifications_active_outlined),
            title: L10n.t('余额预警', 'Low-balance alert'),
            // v2.7.1：副标题动态显示当前阈值
            sub:
                L10n.t('余额低于 ¥', 'Remind to top up when balance is below ¥') +
                _fmtThreshold(store.balanceThreshold) +
                L10n.t(' 时提醒充值（点此修改）', ' — tap to change'),
            onTap: _pickThreshold,
            trailing: DshSwitch(
              value: store.balanceAlert,
              onChanged: (v) => store.setBalanceAlert(v),
            ),
          ),
        ]),
        _appearanceCard(),
        // 电脑端设置（只读）：固定白名单 + 全链脱敏；本页不修改任何配置。
        // 旧宿主无该端点时仍显示入口，点进去整页降级说明（不隐藏入口）。
        _card(L10n.t('电脑端设置', 'Computer settings'), [
          _row(
            key: const Key('settings-host-settings'),
            leading: const Icon(Icons.dns_outlined),
            title: L10n.t('电脑端设置（只读）', 'Computer settings (read-only)'),
            // 副行保持单行：设置页是单列长列表，副行换行会把下方分组推离视口。
            sub: L10n.t(
              '只读查看当前电脑的 DSH 设置',
              'View this computer\'s DSH settings (read-only)',
            ),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => Navigator.of(context).push(
              MaterialPageRoute(
                builder: (_) => HostSettingsScreen(store: widget.store),
              ),
            ),
          ),
        ]),
        _card(L10n.t('显示', 'Display'), [
          _row(
            leading: const Icon(Icons.tab_outlined),
            title: L10n.t('Git 标签页', 'Git tabs'),
            sub: _gitTabsSummary,
            onTap: _pickGitTabs,
          ),
          _row(
            key: const Key('settings-git-graph-limit'),
            leading: const Icon(Icons.account_tree_outlined),
            title: L10n.t('Git 分支图上限', 'Git branch graph limit'),
            sub: _gitGraphLimitSub,
            trailing: Text(
              _gitGraphLimitSummary,
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: brand,
              ),
            ),
            onTap: _pickGitGraphLimit,
          ),
          if (_showInlineGitLimit) _inlineGitLimitOptions(),
          // issue #52（ADR 0027 §2）：轮次过程折叠的工作步骤展示模式与收起时机。
          // 偏好只存手机本地；改动即时重算时间线（store.notifyListeners）。
          //
          // issue #53（§6.20）：这三个能力位是旧插件缺失的增量契约——旧插件下两卡与
          // 展示模式设置都不显示（不按宿主/App 版本推断，只看服务端显式声明）。
          if (api.turnTailCapabilities.available) ...[
            _row(
              leading: const Icon(Icons.tune_outlined),
              title: L10n.t('工作步骤展示模式', 'Work-step display mode'),
              sub: _stepDisplayModeSummary(store.stepDisplayMode),
              onTap: () => _pickStepDisplayMode(store),
            ),
            _row(
              leading: const Icon(Icons.unfold_less_outlined),
              title: L10n.t('过程收起时机', 'Process fold timing'),
              sub: store.turnFoldTiming == TurnFoldTiming.onNewMessage
                  ? L10n.t(
                      '下次有新消息时收起上一轮（含电脑端发来的）',
                      'Fold the previous turn when the next message arrives (including from desktop)',
                    )
                  : L10n.t(
                      '回答结束后立即收起已完成轮次的过程',
                      'Fold a completed turn as soon as its answer ends',
                    ),
              onTap: () => _pickTurnFoldTiming(store),
            ),
          ],
          _row(
            leading: const Icon(Icons.bug_report_outlined),
            title: L10n.t('对话调试模式', 'Conversation debug mode'),
            sub: L10n.t(
              '显示工具原始参数、结果、事件序号与未知可见事件（默认关闭）',
              'Show raw tool IO, event metadata and unknown visible events (off by default)',
            ),
            trailing: DshSwitch(
              value: store.timelineDebug,
              onChanged: (v) => store.setTimelineDebug(v),
            ),
          ),
          _row(
            leading: const Icon(Icons.dark_mode_outlined),
            title: L10n.t('深色模式', 'Dark mode'),
            sub: switch (store.darkMode) {
              'dark' => L10n.t('已选深色', 'Dark'),
              'light' => L10n.t('已选浅色', 'Light'),
              _ => L10n.t('跟随系统', 'System'),
            },
            trailing: GestureDetector(
              onTap: () {
                final next = switch (store.darkMode) {
                  'system' => 'dark',
                  'dark' => 'light',
                  _ => 'system',
                };
                store.setDarkMode(next);
              },
              child: Text(switch (store.darkMode) {
                'dark' => L10n.t('深色', 'Dark'),
                'light' => L10n.t('浅色', 'Light'),
                _ => L10n.t('跟随系统', 'System'),
              }, style: TextStyle(fontSize: 13, color: brand)),
            ),
          ),
          _row(
            leading: const Icon(Icons.language_outlined),
            title: L10n.t('语言', 'Language'),
            sub: L10n.t('界面显示语言（即时生效）', 'UI language (applies immediately)'),
            onTap: () => _pickLanguage(store),
            trailing: Text(
              store.language == 'en' ? 'English' : '中文',
              style: TextStyle(fontSize: 13, color: brand),
            ),
          ),
          _row(
            leading: const Icon(Icons.pets_outlined),
            title: L10n.t('桌面宠物（大肥鱼）', 'Desktop pet (BigFish)'),
            sub: L10n.t(
              '显示任务状态/通知/余额，点它互动，长按打开面板（默认关）',
              'Shows task status / notifications / balance; tap to interact, long-press for panel (off by default)',
            ),
            trailing: DshSwitch(value: _bubbleOn, onChanged: _toggleBubble),
          ),
          _row(
            leading: const Icon(Icons.notifications_paused_outlined),
            title: L10n.t(
              '后台提醒（常驻通知）',
              'Background alerts (persistent notice)',
            ),
            sub: NotifyDiag.summary(
              keepAliveEnabled: _keepAliveOn,
              keepAliveError: BackgroundKeepAlive.instance.lastError,
            ),
            trailing: DshSwitch(
              value: _keepAliveOn,
              onChanged: _toggleKeepAlive,
            ),
          ),
          if (_keepAliveOn && !NotifyDiag.notificationsEnabled)
            _row(
              leading: const Icon(Icons.notifications_off_outlined),
              title: L10n.t('通知权限未开启', 'Notification permission is off'),
              // 永久拒绝后 requestNotificationsPermission() 不再弹窗，只能去系统设置开。
              sub: L10n.t(
                '保活在跑，但提醒不会显示——点这里去开启',
                'The service runs, but alerts stay hidden — tap to enable',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () async {
                final ok = await BackgroundKeepAlive.instance
                    .openNotificationSettings();
                if (!mounted) return;
                if (!ok) {
                  showToast(
                    this.context,
                    L10n.t(
                      '打不开系统设置，请手动进入「应用 → 通知」',
                      'Cannot open settings; go to App → Notifications',
                    ),
                  );
                }
              },
            ),
          if (_keepAliveOn)
            _row(
              leading: const Icon(Icons.battery_saver_outlined),
              title: L10n.t('系统省电设置', 'Battery settings'),
              // 真机结论：开了前台服务仍会被 ROM 冻结（后台 90 秒零日志），
              // 必须把应用设为「不受限制/允许后台运行」才能真正常驻。
              sub: L10n.t(
                '国产 ROM 默认会冻结后台应用，请把本应用设为「不受限制」',
                'Some ROMs freeze background apps; set this app to "Unrestricted"',
              ),
              trailing: const Icon(Icons.chevron_right),
              onTap: () async {
                final ok = await BackgroundKeepAlive.instance
                    .openBatterySettings();
                if (!mounted) return;
                if (!ok) {
                  showToast(
                    this.context,
                    L10n.t(
                      '打不开系统设置，请手动进入「电池 → 应用省电策略」',
                      'Cannot open settings; go to Battery → App battery usage',
                    ),
                  );
                }
              },
            ),
          _row(
            leading: const Icon(Icons.straighten_outlined),
            title: L10n.t('宠物大小', 'Pet size'),
            sub: L10n.t('迷你 / 标准 / 大', 'Mini / Standard / Large'),
            trailing: Text(
              _petSizeLabel(widget.store.petHeight),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: () => _pickPetSize(widget.store),
          ),
          _row(
            leading: const Icon(Icons.vertical_align_bottom_outlined),
            title: L10n.t('贴边自动躲藏', 'Auto-hide at edge'),
            sub: L10n.t(
              '5 秒无操作后缩到屏幕边缘并虚化',
              'Tuck into the edge and fade after 5s idle',
            ),
            trailing: DshSwitch(
              value: widget.store.petEdgeHide,
              onChanged: (v) => widget.store.setPetEdgeHide(v),
            ),
          ),
          _row(
            leading: const Icon(Icons.phone_iphone_outlined),
            title: L10n.t('App 在前台时收起', 'Hide while the app is open'),
            sub: L10n.t(
              '避免和首页角色同屏，也不再挡住按钮',
              'Avoids doubling with the home character and covering buttons',
            ),
            trailing: DshSwitch(
              value: widget.store.petHideInApp,
              onChanged: (v) => widget.store.setPetHideInApp(v),
            ),
          ),
          _row(
            leading: const Icon(Icons.help_outline),
            title: L10n.t('桌面宠物操作说明', 'Pet guide'),
            sub: L10n.t('状态含义与手势操作', 'Status meaning and gestures'),
            trailing: Text(
              L10n.t('查看 ▸', 'View ▸'),
              style: TextStyle(fontSize: 12, color: brand),
            ),
            onTap: _showBubbleGuide,
          ),
        ]),
        _card(L10n.t('文件浏览', 'File browsing'), [
          _row(
            leading: const Icon(Icons.visibility_outlined),
            title: L10n.t('显示隐藏文件', 'Show hidden files'),
            sub: L10n.t(
              '会话文件浏览中显示点开头的文件与目录（.git 始终隐藏；不影响目录选择器）',
              'Show dot-prefixed files and folders in session file browsing (.git stays hidden; directory picker unaffected)',
            ),
            trailing: DshSwitch(
              value: widget.store.showHiddenFiles,
              onChanged: (v) => widget.store.setShowHiddenFiles(v),
            ),
          ),
        ]),
        _card(L10n.t('关于', 'About'), [
          if (api.releaseUpdatesSupported)
            ListTile(
              leading: const Icon(Icons.system_update),
              title: const Text('检查更新'),
              subtitle: Text(
                api.pairedAppVersion == null
                    ? '插件与 App 配对更新'
                    : '配对 App ${api.pairedAppVersion}+${api.pairedAppBuild} 已就绪',
              ),
              onTap: () => Navigator.of(
                context,
              ).push(MaterialPageRoute(builder: (_) => const UpdateScreen())),
            ),

          _row(
            leading: const Icon(Icons.info_outline),
            title: L10n.t('版本', 'Version'),
            sub:
                'App v${_appVersion.isEmpty ? '…' : _appVersion}'
                ' · ${L10n.t('插件', 'plugin')} v${api.pluginVersion.isEmpty ? '…' : api.pluginVersion}',
          ),
          _row(
            leading: const Icon(Icons.auto_awesome_outlined),
            title: L10n.t('角色素材', 'Character assets'),
            sub: L10n.t(
              'PC2005-cloud/dsh-pet · MIT（经 dsh-dafeiyu 转码）',
              'PC2005-cloud/dsh-pet · MIT (encoded via dsh-dafeiyu)',
            ),
          ),
          _row(
            leading: const Icon(Icons.monitor_heart_outlined),
            title: L10n.t('环境诊断', 'Diagnostics'),
            sub: _diagLoaded
                ? '${L10n.t('检测完成 · ', 'Done · ')}$_diagTime'
                : L10n.t('检测当前环境各项能力', 'Check environment capabilities'),
            trailing: TextButton(
              onPressed: _openDiag,
              child: Text(
                L10n.t('查看 ▸', 'View ▸'),
                style: TextStyle(fontSize: 12, color: brand),
              ),
            ),
          ),
          _row(
            leading: const Icon(Icons.article_outlined),
            title: L10n.t('应用日志', 'App log'),
            sub: L10n.t(
              '启动/连接/加载事件（排障用）',
              'Startup/connection/load events (troubleshooting)',
            ),
            trailing: TextButton(
              onPressed: _openLog,
              child: Text(
                L10n.t('查看 ▸', 'View ▸'),
                style: TextStyle(fontSize: 12, color: brand),
              ),
            ),
          ),
        ]),
      ],
    );
  }

  /// 修改默认 Agent 预设（作用于之后新建的会话）
  void _pickDefaultPreset(AppStore store) {
    final cat = store.catalog;
    if (cat == null) return;
    final current = cat.defaults['agentPreset'] as String?;
    final msgr = ScaffoldMessenger.of(context);
    showChoiceSheet(
      context,
      title: L10n.t('默认 Agent 预设', 'Default agent preset'),
      items: [
        for (final p in cat.agentPresets)
          (id: p.id, name: p.name, sub: p.description),
      ],
      selectedId: current,
      footnote: L10n.t('作用于之后新建的会话', 'Applies to new sessions'),
      onPick: (id) async {
        try {
          await api.updateDefaults(agentPreset: id);
          await store.refreshAll();
          showToastAt(msgr, L10n.t('已设置默认预设', 'Default preset set'));
        } catch (e) {
          showToastAt(msgr, '${L10n.t('设置失败：', 'Failed: ')}$e');
        }
      },
    );
  }

  /// 修改默认权限预设（作用于之后新建的会话）
  /// v3.5（issue #96 第 1 条）：App 内横幅策略的当前值。
  String _inAppAlertsLabel() {
    switch (widget.store.inAppAlerts) {
      case InAppAlertsMode.auto:
        return L10n.t('跟随系统通知', 'Follow system');
      case InAppAlertsMode.on:
        return L10n.t('总是弹出', 'Always');
      case InAppAlertsMode.off:
        return L10n.t('从不', 'Never');
    }
  }

  void _pickInAppAlerts() {
    showChoiceSheet(
      context,
      title: L10n.t('App 内提醒', 'In-app alerts'),
      items: [
        (
          id: 'auto',
          name: L10n.t('跟随系统通知（默认）', 'Follow system notifications (default)'),
          sub: L10n.t(
            '系统通知可用时不弹横幅；不可用时用横幅兜底',
            'Banner only when system notifications are unavailable',
          ),
        ),
        (
          id: 'on',
          name: L10n.t('总是弹出', 'Always'),
          sub: L10n.t(
            '即使系统通知可用也弹横幅——会同时收到两种提醒',
            'Also show the banner when system notifications work',
          ),
        ),
        (
          id: 'off',
          name: L10n.t('从不', 'Never'),
          sub: L10n.t(
            '不弹横幅；系统通知不可用时也没有兜底',
            'No banner, even without system notifications',
          ),
        ),
      ],
      selectedId: widget.store.inAppAlerts.wire,
      onPick: (id) async {
        await widget.store.setInAppAlerts(InAppAlertsMode.fromWire(id));
      },
    );
  }

  void _pickDefaultPerm(AppStore store) {
    final cat = store.catalog;
    if (cat == null) return;
    final current = cat.defaults['permissionPreset'] as String?;
    final msgr = ScaffoldMessenger.of(context);
    showChoiceSheet(
      context,
      title: L10n.t('默认权限预设', 'Default permission preset'),
      items: [
        for (final p in cat.permissionPresets)
          (id: p.id, name: p.name, sub: p.description),
      ],
      selectedId: current,
      footnote: L10n.t('作用于之后新建的会话', 'Applies to new sessions'),
      onPick: (id) async {
        try {
          await api.updateDefaults(permissionPreset: id);
          await store.refreshAll();
          showToastAt(msgr, L10n.t('已设置默认权限', 'Default permission set'));
        } catch (e) {
          showToastAt(msgr, '${L10n.t('设置失败：', 'Failed: ')}$e');
        }
      },
    );
  }

  String _petSizeLabel(int height) {
    if (height <= 80) return L10n.t('迷你', 'Mini');
    if (height >= 106) return L10n.t('大', 'Large');
    return L10n.t('标准', 'Standard');
  }

  void _pickPetSize(AppStore store) {
    showChoiceSheet(
      context,
      title: L10n.t('宠物大小', 'Pet size'),
      items: [
        (id: '76', name: L10n.t('迷你', 'Mini'), sub: '76dp'),
        (id: '96', name: L10n.t('标准', 'Standard'), sub: '96dp'),
        (id: '116', name: L10n.t('大', 'Large'), sub: '116dp'),
      ],
      selectedId: '${store.petHeight}',
      onPick: (id) async {
        await store.setPetHeight(int.parse(id));
      },
    );
  }

  /// 桌面宠物操作说明弹窗（状态含义 + 手势操作）。
  void _showBubbleGuide() {
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(
          L10n.t('桌面宠物操作说明', 'Desktop pet guide'),
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
        ),
        content: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              _guideSection(L10n.t('状态', 'Status'), [
                (
                  L10n.t('动作跟随任务', 'Animation follows the task'),
                  L10n.t(
                    '空闲 / 思考 / 处理 / 待确认 / 完成 / 出错',
                    'Idle / thinking / working / waiting / done / error',
                  ),
                ),
                (
                  L10n.t('红色角标', 'Red badge'),
                  L10n.t('未读通知数（60 秒后自动消退）', 'Unread count (clears after 60s)'),
                ),
                (
                  L10n.t('状态气泡', 'Status bubble'),
                  L10n.t(
                    '显示当前任务与进度，点它打开面板',
                    'Shows the task and progress; tap for panel',
                  ),
                ),
              ]),
              const SizedBox(height: 10),
              _guideSection(L10n.t('手势', 'Gestures'), [
                (
                  L10n.t('点头部 / 身体 / 尾巴', 'Tap head / body / tail'),
                  L10n.t('摸头 / 戳一下 / 碰尾巴', 'Head pat / poke / tail'),
                ),
                (
                  L10n.t('双击', 'Double tap'),
                  L10n.t('摸头（专属台词）', 'Head pat (special line)'),
                ),
                (
                  L10n.t('拖动', 'Drag'),
                  L10n.t(
                    '悬空，松手落地并吸附到最近边缘',
                    'Lift, then land and snap to the nearest edge',
                  ),
                ),
                (
                  L10n.t('长按', 'Long press'),
                  L10n.t('打开 / 收起面板', 'Open / close panel'),
                ),
                (
                  L10n.t('贴边 5 秒', '5s at the edge'),
                  L10n.t(
                    '缩进边缘并虚化，点一下滑出',
                    'Tucks in and fades; tap to slide out',
                  ),
                ),
              ]),
              const SizedBox(height: 10),
              _guideSection(L10n.t('面板', 'Panel'), [
                (
                  L10n.t('内容', 'Content'),
                  L10n.t(
                    '运行中会话 / 最近通知 / 用量与额度 / 打开 App / 去充值',
                    'Active sessions / notifications / usage & allowance / open app / top up',
                  ),
                ),
                (
                  L10n.t('关闭', 'Close'),
                  L10n.t('点面板外任意位置', 'Tap anywhere outside'),
                ),
                (
                  L10n.t('关闭宠物', 'Turn off pet'),
                  L10n.t(
                    '面板底部的「关闭宠物」',
                    'Use "Turn off pet" at the bottom of the panel',
                  ),
                ),
              ]),
            ],
          ),
        ),
        actions: [
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text(L10n.t('知道了', 'Got it')),
          ),
        ],
      ),
    );
  }

  Widget _guideSection(String title, List<(String, String)> rows) {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          title,
          style: TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w700,
            color: DshColors.brand(context),
          ),
        ),
        const SizedBox(height: 4),
        for (final (k, v) in rows)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  '$k：',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: ink2,
                  ),
                ),
                Expanded(
                  child: Text(v, style: TextStyle(fontSize: 13, color: ink3)),
                ),
              ],
            ),
          ),
      ],
    );
  }

  /// 选择界面语言（中文 / English），即时生效 + 持久化。
  /// issue #52：工作步骤展示模式（四档）→ 一行中文摘要（按桌面策略表写实际行为）。
  String _stepDisplayModeSummary(WorkStepDisplayMode mode) {
    switch (mode) {
      case WorkStepDisplayMode.concise:
        return L10n.t(
          '简洁：已完成轮折叠成一行；运行中只显示过程段摘要（含状态/进度），活动条隐藏',
          'Concise: completed turns fold into one line; running turns show only the segment summary (status/progress), activity bar hidden',
        );
      case WorkStepDisplayMode.standard:
        return L10n.t(
          '标准：已完成轮折叠成一行；运行中过程组收起、只显示组抬头，详情收起（默认）',
          'Standard: completed turns fold into one line; running groups stay collapsed with headers only (default)',
        );
      case WorkStepDisplayMode.detailed:
        return L10n.t(
          '详细：已完成轮展开过程段、组抬头折叠；运行中组抬头展开、行摘要、详情收起',
          'Detailed: completed turns expand segments with collapsed group headers; running groups expand with row summaries',
        );
      case WorkStepDisplayMode.expanded:
        return L10n.t(
          '完全展开：运行中当前轮不分组、详情自动展开；已完成轮行摘要、详情收起',
          'Expanded: the running turn is flat with details expanded; completed turns show row summaries only',
        );
    }
  }

  Future<void> _pickStepDisplayMode(AppStore store) async {
    final brand = DshColors.brand(context);
    final choice = await showModalBottomSheet<WorkStepDisplayMode>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
              child: Text(
                L10n.t('工作步骤展示模式', 'Work-step display mode'),
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            for (final mode in WorkStepDisplayMode.values)
              ListTile(
                title: Text(
                  switch (mode) {
                    WorkStepDisplayMode.concise => L10n.t('简洁', 'Concise'),
                    WorkStepDisplayMode.standard => L10n.t('标准', 'Standard'),
                    WorkStepDisplayMode.detailed => L10n.t('详细', 'Detailed'),
                    WorkStepDisplayMode.expanded => L10n.t('完全展开', 'Expanded'),
                  },
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: store.stepDisplayMode == mode
                        ? FontWeight.w700
                        : FontWeight.w400,
                    color: store.stepDisplayMode == mode ? brand : null,
                  ),
                ),
                subtitle: Text(
                  _stepDisplayModeSummary(mode),
                  style: const TextStyle(fontSize: 11),
                ),
                trailing: store.stepDisplayMode == mode
                    ? Icon(Icons.check, size: 18, color: brand)
                    : null,
                onTap: () => Navigator.of(ctx).pop(mode),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (choice != null) await store.setStepDisplayMode(choice);
  }

  Future<void> _pickTurnFoldTiming(AppStore store) async {
    final brand = DshColors.brand(context);
    final choice = await showModalBottomSheet<TurnFoldTiming>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
              child: Text(
                L10n.t('过程收起时机', 'Process fold timing'),
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            for (final timing in TurnFoldTiming.values)
              ListTile(
                title: Text(
                  timing == TurnFoldTiming.onNewMessage
                      ? L10n.t('下次有新消息时', 'When the next message arrives')
                      : L10n.t('回答结束后', 'After the answer ends'),
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: store.turnFoldTiming == timing
                        ? FontWeight.w700
                        : FontWeight.w400,
                    color: store.turnFoldTiming == timing ? brand : null,
                  ),
                ),
                trailing: store.turnFoldTiming == timing
                    ? Icon(Icons.check, size: 18, color: brand)
                    : null,
                onTap: () => Navigator.of(ctx).pop(timing),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (choice != null) await store.setTurnFoldTiming(choice);
  }

  Future<void> _pickLanguage(AppStore store) async {
    final brand = DshColors.brand(context);
    final choice = await showModalBottomSheet<String>(
      context: context,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 6),
              child: Text(
                L10n.t('选择语言', 'Choose language'),
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
            for (final (id, name) in [('zh', '中文'), ('en', 'English')])
              ListTile(
                title: Text(
                  name,
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: store.language == id
                        ? FontWeight.w700
                        : FontWeight.w400,
                    color: store.language == id ? brand : null,
                  ),
                ),
                trailing: store.language == id
                    ? Icon(Icons.check, size: 18, color: brand)
                    : null,
                onTap: () => Navigator.of(ctx).pop(id),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (choice != null) await store.setLanguage(choice);
  }

  /// 应用日志：查看 / 复制 / 清空
  Future<void> _openLog() async {
    final text = await AppLog.instance.readAll();
    if (!mounted) return;
    final msgr = ScaffoldMessenger.of(context);
    showSheet(context, L10n.t('应用日志', 'App log'), [
      Text(
        '${L10n.t('最近 ', 'Last ')}${AppLog.instance.lines.length}${L10n.t(' 条 · 文件 dsh_mobile.log', ' entries · file dsh_mobile.log')}',
        textAlign: TextAlign.center,
        style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
      ),
      const SizedBox(height: 8),
      ConstrainedBox(
        constraints: const BoxConstraints(maxHeight: 320),
        child: SingleChildScrollView(
          // v3.0.0：日志倒序展示——最新日志在最上面，不用每次翻到底部
          child: SelectableText(
            text.isEmpty ? L10n.t('（暂无日志）', '(No logs)') : _reverseLog(text),
            style: TextStyle(
              fontSize: 11.5,
              height: 1.6,
              color: DshColors.ink(context),
              fontFamily: 'monospace',
            ),
          ),
        ),
      ),
      const SizedBox(height: 12),
      Row(
        children: [
          Expanded(
            child: OutlinedButton(
              onPressed: () async {
                await AppLog.instance.clear();
                showToastAt(msgr, L10n.t('日志已清空', 'Log cleared'));
              },
              child: Text(L10n.t('清空', 'Clear')),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: FilledButton(
              // 复制时也按倒序：否则用户"看到的是最新、粘出去的是最旧"（排查时反复踩到）。
              onPressed: () => _copy(text.isEmpty ? text : _reverseLog(text)),
              child: Text(L10n.t('复制（最新在上）', 'Copy (newest first)')),
            ),
          ),
        ],
      ),
    ]);
  }

  /// v3.0.0：日志倒序展示（最新在上，省去翻到底部）——逐行倒排，丢弃尾部空行。
  static String _reverseLog(String text) {
    final lines = text.split('\n');
    return lines.reversed.where((l) => l.isNotEmpty).join('\n');
  }

  Future<void> _openDiag() async {
    // 每次打开都实时拉取（修复：旧版只在首次加载，之后永远显示过期版本）
    await _loadDiag();
    if (!mounted) return;
    ScaffoldMessenger.of(context).clearSnackBars();
    showSheet(context, L10n.t('环境诊断', 'Diagnostics'), [
      ConstrainedBox(
        constraints: const BoxConstraints(maxHeight: 320),
        child: SingleChildScrollView(
          child: SelectableText(
            _diagText,
            style: TextStyle(
              fontSize: 13,
              height: 1.7,
              color: DshColors.ink(context),
            ),
          ),
        ),
      ),
      const SizedBox(height: 12),
      FilledButton(
        onPressed: () => _copy(_diagText),
        child: Text(L10n.t('复制', 'Copy')),
      ),
    ]);
  }

  Future<void> _copy(String text) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (mounted) {
      showToast(context, L10n.t('已复制', 'Copied'));
    }
  }
}
