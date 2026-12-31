// DSH Remote — 手机远程操作 DeepSeek Harness
// 原生 App：抽屉导航（首页/会话/设置）+ 通知 + 连接配置 + 扫码连接。
// 界面与功能对齐网页端 dsh-mobile-remote（DeepSeek 配色，Claude 式布局）。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'l10n.dart';
import 'toast.dart';
import 'api.dart';
import 'connection_manager.dart';
import 'app_icon_switcher.dart';
import 'store.dart';
import 'attention.dart';
import 'attention_write_queue.dart';
import 'attention_storage.dart';
import 'floating.dart';
import 'keep_alive.dart';
import 'local_notifications.dart';
import 'notify_diag.dart';
import 'theme.dart';
import 'logger.dart';
import 'profile_namespace.dart';
import 'scan_screen.dart';
import 'screens/chat_screen.dart';
import 'screens/connection_profiles_screen.dart';
import 'screens/home_screen.dart';
import 'screens/sessions_screen.dart';
import 'screens/settings_screen.dart';
import 'screens/notifications_screen.dart';
import 'screens/sheets.dart';
import 'screens/usage_screen.dart';
import 'screens/update_screen.dart';

final AppStore store = AppStore();
final AppStore _defaultStore = store;

/// 全局导航 key（悬浮球面板等跨页面入口用）。
final rootNavigatorKey = GlobalKey<NavigatorState>();

/// Phase 2(A8)：打开通知页（抽屉/悬浮球/banner 三入口共用，可选"打开会话后"回调）。
void openNotificationsScreen({VoidCallback? onOpenSession}) {
  final nav = rootNavigatorKey.currentState;
  if (nav == null) return;
  nav.push(
    MaterialPageRoute(
      builder: (_) => NotificationsScreen(
        store: store,
        onOpenSession: onOpenSession ?? () {},
      ),
    ),
  );
}

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await AppLog.instance.init();
  AppLog.instance.log(
    'main: 启动，baseUrl=${api.baseUrl.isNotEmpty ? "已配置" : "空"}',
  );
  // 全局错误边界：build/布局异常不再白屏或静默闪退，直接显示错误文本（调试用）
  ErrorWidget.builder = (details) {
    AppLog.instance.log('build 异常: ${details.exceptionAsString()}');
    return Material(
      color: const Color(0xFF0E1116),
      child: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: SelectableText(
            '${L10n.t('界面异常：', 'UI error:')}\n${details.exceptionAsString()}',
            style: const TextStyle(color: Color(0xFFE6E8EC), fontSize: 13),
          ),
        ),
      ),
    );
  };
  await api.load();
  await appConnections.load();
  store.attachConnections(appConnections);
  await store.loadPrefs();
  // 桌面图标：把上次选择同步给系统（原生侧已是目标 alias 时不会重复切换）
  unawaited(AppIconSwitcher.sync(store.appIcon));
  // v2.7.1：启动即把余额预警配置同步给宠物面板（可能已在后台运行，判定以 App 端设置为准）
  unawaited(
    Floating.setBalanceAlert(store.balanceAlert, store.balanceThreshold),
  );
  // 桌面宠物配置（大小/减少动效/贴边躲藏/前台收起）同步给原生服务
  unawaited(
    Floating.setPetConfig(
      height: store.petHeight,
      reducedMotion: store.petReducedMotion,
      edgeHide: store.petEdgeHide,
      hideInApp: store.petHideInApp,
    ),
  );
  // v2.7.2：上次开过宠物 → 自动恢复服务（清理后台/重启 App 后无需手动重开）
  // v3.3.3 修复：保活开着时不再恢复宠物（两者互斥，旧偏好可能残留 true）。
  final bootPrefs = await SharedPreferences.getInstance();
  final keepAlivePref = bootPrefs.getBool(BackgroundKeepAlive.prefKey) ?? false;
  if (!keepAlivePref) unawaited(store.restoreFloating());
  runApp(const DshApp());
}

class DshApp extends StatefulWidget {
  const DshApp({super.key});

  @override
  State<DshApp> createState() => _DshAppState();
}

class _DshAppState extends State<DshApp> with WidgetsBindingObserver {
  // v2.7.1：通知横幅全局状态（MaterialApp.builder 渲染在所有 route 之上；
  // 页面内 Stack 会被 push 的聊天页/通知页遮挡，OverlayEntry 又有 remove 残留 bug）
  int? _bannerCount;
  Timer? _bannerTimer;
  DateTime _lastBannerAt = DateTime.fromMillisecondsSinceEpoch(0);

  /// 后台心跳（仅诊断用）：Dart 每 30 秒 +1。
  /// 与原生服务心跳对照，可判断后台是"整个进程被冻结"还是"只有 Dart 停转"。
  Timer? _bgBeatTimer;

  /// S2：横幅对应的会话（按会话合并；点击直达该会话）。
  String? _bannerSessionId;
  String? _bannerSessionTitle;

  /// M1a：通知去重/撤销的唯一写者。
  final AttentionLedger _ledger = AttentionLedger();
  final AttentionStorage _attentionStorage = AttentionStorage();
  late final Future<void> _attentionReady;
  Future<void> _attentionQueue = Future<void>.value();
  final AttentionWriteQueue _attentionWrites = AttentionWriteQueue();

  Future<void> _initNotifications() async {
    await LocalNotifier.instance.init();
    if (LocalNotifier.instance.consumePendingUpdate()) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _openUpdates());
    }
    await _attentionStorage.restore(_ledger, scope: ProfileNamespace.scope);
    final saved = _ledger.toJson();
    final keys = saved.map((r) => r['key']).toSet();
    final active = await LocalNotifier.instance.activeLedgerRows();
    _ledger.restore([
      ...saved,
      ...active.where((r) => !keys.contains(r['key'])),
    ]);
  }

  Future<void> _reloadAttentionForProfile() async {
    _bannerTimer?.cancel();
    _bannerCount = null;
    _bannerSessionId = null;
    _bannerSessionTitle = null;
    if (mounted) setState(() {});
    final scope = ProfileNamespace.scope;
    await _queueAttention(() async {
      for (final id in _ledger.entries.map((e) => e.id).toList()) {
        await LocalNotifier.instance.cancel(id);
      }
      _ledger.clear();
      await _attentionStorage.restore(_ledger, scope: scope);
    }, reload: true);
  }

  Future<void> _queueAttention(Future<void> Function() action, {bool reload = false}) {
    final scope = ProfileNamespace.scope;
    final epoch = api.connectionEpoch;
    bool current() => mounted && scope == ProfileNamespace.scope && (reload || api.connectionEpoch == epoch);
    _attentionQueue = _attentionWrites.enqueue(
      scope: scope, currentScope: () => ProfileNamespace.scope,
      isCurrent: current,
      action: () async {
        await _attentionReady;
        if (current()) await action();
      },
      save: (saved) => _attentionStorage.save(_ledger, scope: saved),
    ).catchError((Object error) {
      AppLog.instance.log('通知处理未完成（${error.runtimeType}）');
    });
    return _attentionQueue;
  }

  /// 当前是否在前台（判据输入之一）。
  bool _resumed = true;

  @override
  void initState() {
    super.initState();
    store.addListener(_onStore);
    // 新增未读通知 → 全局顶部横幅
    store.onNewNotifications = _onNewNotifications;
    // issue #46：连接状态下的系统本地通知（pushUrls 仅作离线兜底）。
    // 只在 App 不在前台时真正弹出；点击通知走统一 openChat 入口。
    WidgetsBinding.instance.addObserver(this);
    _attentionReady = _initNotifications();
    // #152：切换宿主后通知账本按新 (profileId,hostId) 命名空间重载。
    store.onConnectionSwitched = _reloadAttentionForProfile;
    // M2：后台保活（默认关；开启后 onResume 会拉起前台服务）。
    unawaited(_initKeepAlive());
    LocalNotifier.instance.onOpenUpdates = _openUpdates;
    LocalNotifier.instance.onOpenSession = (id) =>
        _handleFloatingAction('session:$id');
    // 冷启动是被通知点开的：回调挂好后再补派发一次（init 早于这里完成）。
    final pendingOpen = LocalNotifier.instance.consumePendingOpenSession();
    if (pendingOpen != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        AppLog.instance.log('通知：冷启动补打开 session=$pendingOpen');
        _handleFloatingAction('session:$pendingOpen');
      });
    }
    // Single writer: restore -> event -> persist, including replay and resolution.
    store.onAttentionEvent = (event) {
      final scope = ProfileNamespace.scope;
      final epoch = api.connectionEpoch;
      _queueAttention(() => _handleAttention(event, scope, epoch));
    };
    store.onAttentionResolved = (identity) {
      final source = api.notificationScope;
      _queueAttention(() async {
        final id = _ledger.resolveByIdentity(identity, source: source);
        if (id != null) await LocalNotifier.instance.cancel(id);
      });
    };
    store.onAttentionSnapshot = (source, pendingKeys) {
      _queueAttention(() async {
        for (final id in _ledger.reconcile(source, pendingKeys)) {
          await LocalNotifier.instance.cancel(id);
        }
      });
    };
    // S1：进入会话 → 收掉横幅（未读标已读由 store 负责）。
    store.onChatOpened = (sessionId) {
      if (!mounted) return;
      _bannerTimer?.cancel();
      _bannerTimer = null;
      setState(() {
        _bannerCount = null;
        _bannerSessionId = null;
        _bannerSessionTitle = null;
      });
      AppLog.instance.log('通知：进入会话 $sessionId → 收起横幅');
      // v3.4：进入会话即收掉该会话的完成/失败通知——终态结果没有 resolved 帧，
      // 不由用户进会话触发就永远不会消失（issue #96 第 3 条）。
      _queueAttention(() async {
        for (final id in _ledger.resolveTerminalForSession(sessionId)) {
          await LocalNotifier.instance.cancel(id);
        }
      });
    };
    // 悬浮球迷你面板动作（原生 → Flutter）：打开会话 / 去充值
    const MethodChannel('dsh/floating').setMethodCallHandler((call) async {
      final nav = rootNavigatorKey.currentState;
      if (nav == null) return null;
      switch (call.method) {
        case 'openSessionRequested':
          final id = call.arguments as String?;
          if (id == null || id.isEmpty) break;
          await _handleFloatingAction('session:$id');
          break;
        case 'openChargeRequested':
          await _handleFloatingAction('charge');
          break;
        case 'openNotifsRequested':
          // 打开通知页（与抽屉入口同款：先切到首页再推通知页）
          await _handleFloatingAction('notifs');
          break;
        case 'openUsageRequested':
          // 悬浮球面板「用量与额度」区块 → App 用量页
          await _handleFloatingAction('usage');
          break;
      }
      return null;
    });
    // v2.7.2 review：冷启动面板动作兜底——Dart handler 注册晚于原生 deliver，
    // 首帧后主动拉取原生暂存的动作（可能已被 handler 消费，幂等）
    WidgetsBinding.instance.addPostFrameCallback(
      (_) => _consumePendingFloatingAction(),
    );
  }

  /// 统一处理悬浮球面板动作（热启动 handler 与冷启动 consume 共用）。
  Future<void> _handleFloatingAction(String action) async {
    final nav = rootNavigatorKey.currentState;
    if (nav == null) return;
    if (action.startsWith('session:')) {
      final id = action.substring(8);
      if (id.isEmpty) return;
      final prev = store.sessionId;
      // Phase 2(A4)：统一打开会话流程；返回后恢复原会话（悬浮球进入的会话页不改变主会话）
      await openChat(
        nav.context,
        store,
        id,
        onReturn: () async {
          if (prev != null && prev != id) await store.setSession(prev);
        },
      );
    } else if (action == 'charge') {
      await launchUrl(
        Uri.parse(
          store.catalog?.rechargeUrl ?? 'https://platform.deepseek.com/top_up',
        ),
        mode: LaunchMode.externalApplication,
      );
    } else if (action == 'notifs') {
      // 打开通知页（与抽屉入口同款：先切到首页再推通知页）
      await store.refreshNotifs();
      openNotificationsScreen();
    } else if (action == 'usage') {
      // 悬浮球面板区块 → 用量与额度详情页（每次进入都重新拉取）
      nav.push(MaterialPageRoute(builder: (_) => UsageScreen(store: store)));
    }
  }

  /// 冷启动兜底：拉取原生暂存的面板动作（configureFlutterEngine 投递时 Dart 侧可能未就绪）。
  Future<void> _consumePendingFloatingAction() async {
    final action = await Floating.consumeOpenPanel();
    if (action == null || action.isEmpty) return;
    AppLog.instance.log('Floating: 冷启动消费动作 $action');
    await _handleFloatingAction(action);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final resumed = state == AppLifecycleState.resumed;
    _resumed = resumed;
    LocalNotifier.instance.foreground = resumed;
    // v3.3.1（可观测性）：前台/后台切换是"通知该不该弹"的关键输入，记一行便于对时间线。
    AppLog.instance.log('通知：App 生命周期 → ${state.name}（foreground=$resumed）');
    // M1a（评审指出）：这里**不再** clearAll()。
    // 回前台全清会连带清掉**其它会话**未处理的审批提醒，甚至可能清掉保活常驻通知；
    // 撤销只交给 resolved 帧按 identity 精确 cancel(id)。
    if (resumed) {
      // 回前台：停掉后台心跳，并记一行"后台期间有多少次心跳"作为冻结证据。
      if (_bgBeatTimer != null) {
        _bgBeatTimer!.cancel();
        _bgBeatTimer = null;
        AppLog.instance.log(
          '通知：后台期间 Dart 心跳共 ${NotifyDiag.dartBeats} 次'
          '（原生服务 ${NotifyDiag.serviceBeats} 次）→ ${NotifyDiag.freezeVerdict()}',
        );
      }
      AppLog.instance.log(
        '通知：回前台，不清理未结算提醒（保留 ${_ledger.activeEntries.length} 条待处理）',
      );
      // M2：后台保活开启时，回到前台补一次启动（被杀过也能恢复）。
      unawaited(BackgroundKeepAlive.instance.ensureStarted());
      unawaited(BackgroundKeepAlive.instance.refreshStatus());
    } else if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden) {
      // 进后台：启动 Dart 心跳。若这里一次都不跳，说明 isolate 已被冻住。
      _bgBeatTimer ??= Timer.periodic(const Duration(seconds: 30), (_) {
        NotifyDiag.onDartBeat();
        AppLog.instance.log('通知：后台 Dart 心跳 #${NotifyDiag.dartBeats}');
      });
    }
  }

  @override
  void dispose() {
    _bannerTimer?.cancel();
    _bannerTimer = null;
    _bgBeatTimer?.cancel();
    _bgBeatTimer = null;
    WidgetsBinding.instance.removeObserver(this);
    store.onAttentionEvent = null;
    store.onAttentionResolved = null;
    store.onAttentionSnapshot = null;
    store.onChatOpened = null;
    store.removeListener(_onStore);
    LocalNotifier.instance.onOpenUpdates = null;
    super.dispose();
  }

  bool _checkingAppUpdate = false;

  void _openUpdates() {
    rootNavigatorKey.currentState?.push(
      MaterialPageRoute(builder: (_) => const UpdateScreen()),
    );
  }

  Future<void> _checkPairedAppUpdate() async {
    final build = api.pairedAppBuild;
    final version = api.pairedAppVersion;
    if (_checkingAppUpdate || build == null || version == null) return;
    _checkingAppUpdate = true;
    try {
      await _attentionReady;
      final installed = await PackageInfo.fromPlatform();
      if (build <= (int.tryParse(installed.buildNumber) ?? build)) return;
      final prefs = await SharedPreferences.getInstance();
      final identity = '${api.notificationScope}|$build';
      if (prefs.getString('dsh_update_notified') == identity) return;
      if (await LocalNotifier.instance.showAppUpdate(version, build)) {
        await prefs.setString('dsh_update_notified', identity);
      }
    } catch (_) {
      /* Update availability remains visible in Settings. */
    } finally {
      _checkingAppUpdate = false;
    }
  }

  void _onStore() {
    if (mounted) setState(() {});
    unawaited(_checkPairedAppUpdate());
  }

  /// M2：读取保活开关（默认关），开启中则补一次启动。
  Future<void> _initKeepAlive() async {
    final prefs = await SharedPreferences.getInstance();
    await BackgroundKeepAlive.instance.load(
      () => prefs.getBool(BackgroundKeepAlive.prefKey) ?? false,
      (v) => prefs.setBool(BackgroundKeepAlive.prefKey, v),
    );
    await BackgroundKeepAlive.instance.ensureStarted();
    NotifyDiag.keepAliveRunning = BackgroundKeepAlive.instance.running;
    NotifyDiag.logSummary(
      keepAliveEnabled: BackgroundKeepAlive.instance.enabled,
    );
    // 冷启动时 Activity 可能还没进入 resumed：下一帧再补一次（失败会记录原因，不静默）。
    if (BackgroundKeepAlive.instance.enabled &&
        !BackgroundKeepAlive.instance.running) {
      WidgetsBinding.instance.addPostFrameCallback((_) async {
        await Future<void>.delayed(const Duration(seconds: 2));
        await BackgroundKeepAlive.instance.ensureStarted();
        NotifyDiag.keepAliveRunning = BackgroundKeepAlive.instance.running;
        AppLog.instance.log(
          '保活：冷启动重试 → running=${BackgroundKeepAlive.instance.running} '
          'err=${BackgroundKeepAlive.instance.lastError ?? "无"}',
        );
      });
    }
  }

  /// M1a：一条审批/问询事件的完整处理链路（判据 → 去重 → 展示 → 回写 ledger）。
  Future<void> _handleAttention(AttentionEvent event, String scope, int epoch) async {
    if (ProfileNamespace.scope != scope || epoch != api.connectionEpoch) return;
    final available = await LocalNotifier.instance.availability();
    if (ProfileNamespace.scope != scope || epoch != api.connectionEpoch) return;
    final snapshot = AttentionSnapshot(
      phase: _resumed ? AppPhase.foreground : AppPhase.background,
      permissionGranted: available.permission,
      channelEnabled: available.channel,
      visibleSession: LocalNotifier.instance.visibleSession,
      inAppAlerts: store.inAppAlerts,
    );
    final entry = _ledger.byKey(event.key);
    if (entry?.status == AttentionStatus.resolved) return;
    final seen = entry != null && entry.status != AttentionStatus.blocked;
    final decision = decideAttention(event, snapshot, seenRecently: seen);
    final reserved = _ledger.reserve(event);
    NotifyDiag.onFrame(event.kind.wire, inForeground: _resumed);
    NotifyDiag.onDecision(
      '${_resumed ? "foreground" : "background"} system=${decision.system} '
      'banner=${decision.banner} ${decision.reason}',
    );
    AppLog.instance.log(
      '通知：判据 key=${event.key} reason=${decision.reason} '
      'system=${decision.system} banner=${decision.banner} reserve=$reserved',
    );
    if (decision.banner) {
      _showBanner(1, event.sessionId, null);
    }
    if (!decision.system) {
      if (!decision.any && !seen && decision.reason == 'no-permission') {
        _ledger.mark(event.key, AttentionStatus.blocked);
      }
      return;
    }
    if (!reserved && entry?.status != AttentionStatus.blocked) return;
    if (ProfileNamespace.scope != scope || epoch != api.connectionEpoch) return;
    String? title;
    for (final s in store.sessions) {
      if (s.id == event.sessionId) {
        title = s.title;
        break;
      }
    }
    final result = await LocalNotifier.instance.showAttentionEvent(
      id: event.notificationId,
      key: event.key,
      source: event.source,
      at: event.at,
      kind: event.kind.wire,
      sessionId: event.sessionId,
      toolName: event.toolName,
      reason: event.kind == AttentionKind.approval ? event.summary : null,
      // 问询与任务结果共用 summary 作为正文；审批用 reason。
      prompt: event.kind == AttentionKind.question || event.kind.isTerminal
          ? event.summary
          : null,
      sessionTitle: title,
    );
    if (ProfileNamespace.scope != scope || epoch != api.connectionEpoch) {
      await LocalNotifier.instance.cancel(event.notificationId);
      return;
    }
    final status = switch (result) {
      AttentionShowResult.shown => AttentionStatus.active,
      AttentionShowResult.blocked => AttentionStatus.blocked,
      AttentionShowResult.failed => AttentionStatus.blocked,
    };
    _ledger.mark(event.key, status);
    NotifyDiag.onShow(status.name);
    AppLog.instance.log('通知：展示结果 key=${event.key} → ${status.name}');
  }

  /// 新增未读通知横幅：顶部滑入，4 秒自动消失（可左右滑动手动关闭），点击直达会话；10 秒内不重复。
  /// force=true（悬浮球跳转/回前台）时绕过防抖——"错过的也提醒"。
  void _onNewNotifications(int count, {bool force = false}) {
    if (!_resumed) return;
    // v3.5（issue #96 第 1 条）：用户选「从不」时不再走这条兜底横幅；
    // 已知 kind 都已交给结构化判据（见下两行），这里只剩未知类型的旧路径。
    if (store.inAppAlerts == InAppAlertsMode.off) return;
    final latest = store.latestUnreadNotif;
    if (latest?.sessionId == LocalNotifier.instance.visibleSession) return;
    // Attention cards use the structured event path, which also checks channel state.
    if (latest?.kind == 'needs-answer') return;
    // v3.4：完成/失败也走结构化判据（_handleAttention），不从这里再弹一道横幅；
    // 没通知权限时判据自己会回退到横幅（issue #96 第 1 条的同类形态）。
    if (latest?.kind == 'completed' || latest?.kind == 'failed') return;
    final now = DateTime.now();
    if (!force && now.difference(_lastBannerAt).inSeconds < 10) {
      AppLog.instance.log(
        'Banner: 防抖拦截（距上次 ${now.difference(_lastBannerAt).inSeconds}s）',
      );
      return;
    }
    _lastBannerAt = now;
    _bannerTimer?.cancel();
    _bannerTimer = null;
    if (!mounted) return;
    _showBanner(count, latest?.sessionId, latest?.title);
  }

  void _showBanner(int count, String? sessionId, String? title) {
    if (!mounted || !_resumed) return;
    _bannerTimer?.cancel();
    _bannerSessionId = sessionId;
    _bannerSessionTitle = title;
    setState(() => _bannerCount = count);
    AppLog.instance.log(
      'Banner: 出现 count=$count session=${_bannerSessionId ?? "未知"}',
    );
    // S2：横幅缩短到 4 秒（可左右滑动关闭）；到期只更新未读基线，不代替"已读"。
    _bannerTimer = Timer(const Duration(milliseconds: 4000), () {
      _bannerTimer = null;
      AppLog.instance.log('Banner: 到期 timer 触发');
      if (!mounted) return;
      setState(() => _bannerCount = null);
      store.markNotifsSeen();
      AppLog.instance.log('Banner: 到期清理完成');
    });
  }

  @override
  Widget build(BuildContext context) {
    final mode = switch (store.darkMode) {
      'dark' => ThemeMode.dark,
      'light' => ThemeMode.light,
      _ => ThemeMode.system,
    };
    return MaterialApp(
      title: 'DSH Remote',
      debugShowCheckedModeBanner: false,
      navigatorKey: rootNavigatorKey,
      theme: DshTheme.forSkin(store.skin, Brightness.light),
      darkTheme: DshTheme.forSkin(store.skin, Brightness.dark),
      themeMode: mode,
      home: const RootScreen(),
      // 全局横幅：渲染在 Navigator（所有 route）之上
      builder: (context, child) {
        final bannerCount = _bannerCount;
        if (bannerCount != null) {
          AppLog.instance.log('Banner: builder 渲染中 count=$bannerCount');
        }
        if (bannerCount == null) return child!;
        return Stack(
          children: [
            child!,
            Positioned(
              top: 0,
              left: 0,
              right: 0,
              child: SafeArea(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
                  // v2.8.0：左右滑动关闭横幅（Dismissible，横向双向）；滑掉即消失+清未读基线
                  child: Dismissible(
                    key: const ValueKey('notif-banner'),
                    direction: DismissDirection.horizontal,
                    onDismissed: (_) {
                      AppLog.instance.log('Banner: 滑动关闭');
                      _bannerTimer?.cancel();
                      _bannerTimer = null;
                      if (!mounted) return;
                      setState(() {
                        _bannerCount = null;
                        _bannerSessionId = null;
                        _bannerSessionTitle = null;
                      });
                      store.markNotifsSeen();
                    },
                    child: Material(
                      color: Colors.transparent,
                      child: GestureDetector(
                        onTap: () {
                          AppLog.instance.log(
                            'Banner: 点击打开 session=${_bannerSessionId ?? "通知页"}',
                          );
                          _bannerTimer?.cancel();
                          _bannerTimer = null;
                          final sid = _bannerSessionId;
                          if (!mounted) return;
                          setState(() {
                            _bannerCount = null;
                            _bannerSessionId = null;
                            _bannerSessionTitle = null;
                          });
                          store.markNotifsSeen();
                          if (sid != null && sid.isNotEmpty) {
                            // S2：直接进该会话（以前只跳通知页，还要再点一次）
                            _handleFloatingAction('session:$sid');
                          } else {
                            openNotificationsScreen();
                          }
                        },
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 14,
                            vertical: 11,
                          ),
                          decoration: BoxDecoration(
                            // 跟随主题：浅色=白底深字，深色=深底浅字
                            color: DshColors.surface(context),
                            borderRadius: BorderRadius.circular(
                              DshTheme.radiusMd,
                            ),
                            boxShadow: const [
                              BoxShadow(
                                color: Color(0x33000000),
                                blurRadius: 12,
                                offset: Offset(0, 4),
                              ),
                            ],
                            border:
                                Theme.of(context).brightness == Brightness.dark
                                ? null
                                : Border.all(color: DshColors.line(context)),
                          ),
                          child: Row(
                            children: [
                              Icon(
                                Icons.notifications_active,
                                size: 17,
                                color: DshColors.brand(context),
                              ),
                              const SizedBox(width: 8),
                              Expanded(
                                child: Text(
                                  _bannerSessionTitle != null
                                      ? L10n.t(
                                          '「$_bannerSessionTitle」新增 $bannerCount 条提醒',
                                          '$bannerCount new in "$_bannerSessionTitle"',
                                        )
                                      : L10n.t(
                                          '有 $bannerCount 条新通知',
                                          '$bannerCount new notification${bannerCount > 1 ? 's' : ''}',
                                        ),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: FontWeight.w600,
                                    color: DshColors.ink(context),
                                  ),
                                ),
                              ),
                              Icon(
                                Icons.chevron_right,
                                size: 16,
                                color: DshColors.ink3(context),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}

class RootScreen extends StatefulWidget {
  const RootScreen({super.key, this.storeOverride, this.apiOverride});
  final AppStore? storeOverride;
  final Api? apiOverride;

  @override
  State<RootScreen> createState() => _RootScreenState();
}

class _RootScreenState extends State<RootScreen> with WidgetsBindingObserver {
  AppStore get store => widget.storeOverride ?? _defaultStore;
  Api get api => widget.apiOverride ?? store.api;
  bool _configured = false;
  int _index = 0;
  bool _reconfiguring = false; // 重新配置进行中：显示连接页但保留旧配置，取消可回退
  final _drawerKey = GlobalKey<ScaffoldState>();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // 全局状态变化（工作区切换、未读数、连接状态等）→ 重建自身（含抽屉），
    // 否则 const RootScreen 会被父级重建跳过，抽屉里的工作区选中态不会跟着变。
    store.addListener(_onStore);
    _configured = api.baseUrl.isNotEmpty && api.token.isNotEmpty;
    if (_configured) {
      _boot();
    }
    // v3.2.2 build 27：升级后一次性说明「图标入口已换成 alias」——
    // 老桌面快捷方式指向的是旧组件名，会点不开一次，提前说比让用户自己猜好。
    WidgetsBinding.instance.addPostFrameCallback(
      (_) => _maybeShowIconMigrationTip(),
    );
  }

  /// 首次启动弹一次图标入口迁移说明；已提示过则直接返回。
  Future<void> _maybeShowIconMigrationTip() async {
    if (store.iconMigrationTipShown) return;
    // 只在支持切换图标的平台提示（Android）；其它平台不涉及 alias 迁移
    if (!AppIconSwitcher.supported) {
      await store.markIconMigrationTipShown();
      return;
    }
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(L10n.t('桌面图标入口已更新', 'Launcher entry updated')),
        content: Text(
          L10n.t(
            '这一版把启动图标换成了可切换的入口。抽屉里的 App 图标正常；'
                '但如果桌面上的旧快捷方式点开提示「应用未安装」，'
                '把它删掉、从抽屉里重新拖一个出来即可，之后切换图标不会再出现。',
            'This build moved the launcher entry so icons can be switched. '
                'The app in your drawer still works; if an old home-screen shortcut '
                'says "App isn\'t installed", remove it and drag a fresh one from the '
                'drawer. It will not happen again after that.',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text(L10n.t('知道了', 'Got it')),
          ),
        ],
      ),
    );
    await store.markIconMigrationTipShown();
  }

  void _onStore() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    store.removeListener(_onStore);
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // App 回到前台：主动探测电脑端在线状态（PC 退出/恢复实时反映，无需清后台重进）
    if (state == AppLifecycleState.resumed && _configured) {
      store.resume().then((_) {
        // v2.7.1：错过的也提醒——悬浮球跳转/切回 App 时若有未读（后台期间错过的），
        // 强制弹横幅（绕过防抖；后台时横幅已触发过但用户没看到，基线已同步所以增量不触发）
        if (store.unread > 0) {
          store.onNewNotifications?.call(store.unread, force: true);
        }
      });
    }
  }

  void _boot() {
    store.connect();
    store.refreshAll();
    store.onSessionsChanged = () {
      if (mounted) setState(() {});
    };
  }

  void _recheck() {
    setState(() {
      _configured = api.baseUrl.isNotEmpty && api.token.isNotEmpty;
      _reconfiguring = false;
      // AppStore.connectManualProfile 已完成 dispose/清态/SSE 重连，不能再次 _boot。
    });
  }

  Future<void> _reconfigure() async {
    // 修复：旧版在此立即清空已保存的连接信息，若用户未完成新配置就退出，
    // App 变成空配置永远连不上。现改为：进入连接页时保留旧配置，
    // 只有新配置保存成功才覆盖（连接页提供「返回」放弃操作）。
    setState(() => _reconfiguring = true);
  }

  void _openNewSession() {
    showNewSessionSheet(context, store, (id) async {
      // Phase 2(A4)：openChat 内统一 setSession+refreshSessionConfig+push，这里只刷列表
      store.refreshSessions();
      if (!mounted) return;
      await openChat(context, store, id);
    });
  }

  @override
  Widget build(BuildContext context) {
    if (!_configured || _reconfiguring) {
      return Scaffold(
        key: const ValueKey('root-unconfigured'),
        body: ConnectionSheet(
          store: store,
          onConnected: _recheck,
          // 重新配置时允许放弃：保留旧配置返回主界面
          onCancel: _reconfiguring
              ? () => setState(() => _reconfiguring = false)
              : null,
        ),
      );
    }
    final titles = ['DSH', L10n.t('会话', 'Sessions'), L10n.t('设置', 'Settings')];
    // 返回键：非首页 tab 按返回 → 先回首页；首页再按返回 → 退出 App
    return PopScope(
      canPop: _index == 0,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && _index != 0) {
          setState(() => _index = 0);
        }
      },
      child: Scaffold(
        key: _drawerKey,
        appBar: AppBar(
          leading: IconButton(
            icon: const Icon(Icons.menu, size: 20),
            onPressed: () => _drawerKey.currentState?.openDrawer(),
          ),
          // 去掉默认 16px 标题间距：状态点紧贴抽屉菜单按钮右侧
          titleSpacing: 0,
          title: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              // 电脑在线状态点：贴靠抽屉图标；点按立即探测/重连，长按看状态文字
              Transform.translate(
                offset: const Offset(-6, 0), // 再向抽屉菜单靠近一点
                child: Tooltip(
                  message: switch (store.connState) {
                    'connected' => L10n.t('电脑在线', 'PC online'),
                    'connecting' => L10n.t('连接中…', 'Connecting…'),
                    _ => L10n.t('电脑离线 · 点按重连', 'PC offline · tap to reconnect'),
                  },
                  child: InkWell(
                    customBorder: const CircleBorder(),
                    onTap: () => store.resume(),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 4),
                      child: Container(
                        width: 10,
                        height: 10,
                        decoration: BoxDecoration(
                          color: switch (store.connState) {
                            'connected' => DshColors.ok(context),
                            'connecting' => DshColors.warn(context),
                            _ => DshColors.ink3(context),
                          },
                          shape: BoxShape.circle,
                          border: Border.all(
                            color: DshColors.line(context),
                            width: 1,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 5),
              Text(
                titles[_index],
                style: TextStyle(
                  fontSize: _index == 0 ? 20 : 17,
                  fontWeight: FontWeight.w700,
                  fontFamily: _index == 0 ? 'Georgia' : null,
                  color: _index == 0 && DshColors.skin(context).isBigFish
                      ? DshColors.accent(context)
                      : null,
                ),
              ),
            ],
          ),
          actions: [
            IconButton(
              icon: Badge(
                isLabelVisible: store.unread > 0,
                backgroundColor: DshColors.danger(context),
                label: Text(
                  '${store.unread}',
                  style: const TextStyle(
                    fontSize: 9,
                    fontWeight: FontWeight.w700,
                    color: Colors.white,
                  ),
                ),
                child: const Icon(Icons.notifications_none, size: 20),
              ),
              onPressed: () => openNotificationsScreen(
                onOpenSession: () {
                  // 通知页里打开会话后回到首页 tab（原抽屉入口行为）
                  if (mounted) setState(() => _index = 0);
                },
              ),
            ),
            const SizedBox(width: 8),
          ],
        ),
        drawer: Drawer(
          backgroundColor: Theme.of(context).scaffoldBackgroundColor,
          child: SafeArea(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 20, 20, 12),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Text(
                        'DSH',
                        style: TextStyle(
                          fontSize: 26,
                          fontWeight: FontWeight.w700,
                          fontFamily: 'Georgia',
                        ),
                      ),
                      const SizedBox(height: 12),
                      FilledButton(
                        style: FilledButton.styleFrom(
                          minimumSize: const Size.fromHeight(42),
                        ),
                        onPressed: () {
                          Navigator.of(context).pop();
                          _openNewSession();
                        },
                        child: Text(L10n.t('＋ 新建会话', '+ New Session')),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 4),
                // 工作区快速切换（对齐 PC 端 workspace 切换；≥2 个工作区时显示）
                // 封顶 35% 屏高 + 可滚动：工作区再多也不会把下方导航挤出屏幕
                if (store.workspaces.length >= 2) ...[
                  Padding(
                    padding: const EdgeInsets.fromLTRB(20, 8, 20, 4),
                    child: Text(
                      L10n.t('工作区', 'Workspaces'),
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        letterSpacing: 0.5,
                        color: DshColors.ink3(context),
                      ),
                    ),
                  ),
                  ConstrainedBox(
                    constraints: BoxConstraints(
                      maxHeight: MediaQuery.of(context).size.height * 0.35,
                    ),
                    child: ListView(
                      shrinkWrap: true,
                      children: [
                        _workspaceItem(null),
                        for (final w in store.workspaces) _workspaceItem(w),
                      ],
                    ),
                  ),
                  const SizedBox(height: 8),
                ],
                if (store.connections != null)
                  ListTile(
                    key: const Key('drawer-computers'),
                    dense: true,
                    leading: const Icon(Icons.devices_outlined),
                    title: Text(L10n.t('我的电脑', 'My computers')),
                    trailing: const Icon(Icons.chevron_right),
                    onTap: () async {
                      _drawerKey.currentState?.closeDrawer();
                      final changed = await showConnectionProfilesScreen(context, store);
                      if (changed && mounted) setState(() => _index = 0);
                    },
                  ),
                _drawerItem(Icons.home_outlined, L10n.t('首页', 'Home'), 0),
                _drawerItem(Icons.history, L10n.t('会话', 'Sessions'), 1),
                _drawerItem(
                  Icons.settings_outlined,
                  L10n.t('设置', 'Settings'),
                  2,
                ),
                const Spacer(),
                Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(
                    L10n.t(
                      '本机直连 · DeepSeek Harness',
                      'Direct connection · DeepSeek Harness',
                    ),
                    style: TextStyle(
                      fontSize: 12,
                      color: DshColors.ink3(context),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
        body: IndexedStack(
          key: ValueKey(ProfileNamespace.scope),
          index: _index,
          children: [
            // v3.1.6（issue #14）：IndexedStack 让三个页面同时活着，所以"本页是否可见"
            // 必须显式告知——列表页据此暂停状态标识的旋转动效（页面不可见不耗电）。
            HomeScreen(
              store: store,
              visible: _index == 0,
              onOpenSession: () {
                if (mounted) setState(() {});
              },
            ),
            SessionsScreen(
              store: store,
              visible: _index == 1,
              onOpenSession: () {
                if (mounted) setState(() {});
              },
            ),
            SettingsScreen(store: store, onReconfigure: _reconfigure),
          ],
        ),
      ),
    );
  }

  Widget _drawerItem(IconData icon, String label, int index) {
    final brand = DshColors.brand(context);
    final brandSoft = DshColors.brandSoft(context);
    final ink2 = DshColors.ink2(context);
    final selected = _index == index;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 1),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: () {
          setState(() => _index = index);
          Navigator.of(context).pop();
        },
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
          decoration: BoxDecoration(
            color: selected ? brandSoft : null,
            borderRadius: BorderRadius.circular(10),
          ),
          child: Row(
            children: [
              Icon(icon, size: 20, color: selected ? brand : ink2),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 14.5,
                    color: selected ? brand : ink2,
                    fontWeight: selected
                        ? FontWeight.w600
                        : FontWeight.w400,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 工作区切换项（null = 全部工作区）。
  Widget _workspaceItem(Map<String, dynamic>? w) {
    final brand = DshColors.brand(context);
    final brandSoft = DshColors.brandSoft(context);
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final isAll = w == null;
    final rawPath = w?['path'];
    final path = rawPath is String ? rawPath : '';
    final hasPath = path.isNotEmpty;
    final rawTitle = w?['title'];
    final title = isAll
        ? L10n.t('全部工作区', 'All Workspaces')
        : (rawTitle is String && rawTitle.isNotEmpty
              ? rawTitle
              : (hasPath ? path : L10n.t('工作区', 'Workspace')));
    // v3.1.1(issue #5)：原始路径做展示，规范化后与 workspacePath（归一存储）匹配
    // 缺/空 path 的条目仍显示标题，但不可选中、不显示对勾。
    final selected = isAll
        ? !store.hasWorkspaceSelection
        : (hasPath &&
              store.hasWorkspaceSelection &&
              store.workspacePath == AppStore.normPath(path));
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 1),
      child: InkWell(
        borderRadius: BorderRadius.circular(10),
        onTap: (!isAll && !hasPath)
            ? null
            : () {
                store.setWorkspace(isAll ? null : path);
                Navigator.of(context).pop();
              },
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          decoration: BoxDecoration(
            color: selected ? brandSoft : null,
            borderRadius: BorderRadius.circular(10),
          ),
          child: Row(
            children: [
              Icon(
                isAll ? Icons.folder_open_outlined : Icons.folder_outlined,
                size: 18,
                color: selected ? brand : ink2,
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13.5,
                        color: selected ? brand : ink2,
                        fontWeight: selected
                            ? FontWeight.w600
                            : FontWeight.w400,
                      ),
                    ),
                    if (!isAll && hasPath)
                      Text(
                        path,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 10.5, color: ink3),
                      ),
                  ],
                ),
              ),
              if (selected) Icon(Icons.check, size: 15, color: brand),
            ],
          ),
        ),
      ),
    );
  }
}

/// 连接设置（首次进入/重新配置时显示）
class ConnectionSheet extends StatefulWidget {
  final AppStore store;
  final VoidCallback onConnected;

  /// 非空时显示「返回」按钮：放弃重新配置、保留旧配置返回主界面。
  final VoidCallback? onCancel;
  const ConnectionSheet({
    super.key,
    required this.store,
    required this.onConnected,
    this.onCancel,
  });

  @override
  State<ConnectionSheet> createState() => _ConnectionSheetState();
}

class _ConnectionSheetState extends State<ConnectionSheet> {
  Api get api => widget.store.api;
  final _baseCtrl = TextEditingController();
  final _tokenCtrl = TextEditingController();
  String _status = '';
  bool _busy = false;
  bool _allowInsecure = false;

  @override
  void initState() {
    super.initState();
    if (api.baseUrl.isNotEmpty) {
      _baseCtrl.text = api.path == '/m' ? api.baseUrl : api.baseUrl + api.path;
    }
    _baseCtrl.addListener(_onEndpointChanged);
    final securityError = widget.store.connections?.connectionStateError ?? '';
    if (securityError.isNotEmpty) {
      _status = L10n.t('安全凭据不可用：$securityError', 'Secure credential unavailable: $securityError');
    }
  }

  void _onEndpointChanged() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _baseCtrl.removeListener(_onEndpointChanged);
    _baseCtrl.dispose();
    _tokenCtrl.dispose();
    super.dispose();
  }

  Future<void> _retrySecurity() async {
    setState(() {
      _busy = true;
      _status = L10n.t('正在重试安全凭据…', 'Retrying secure credential…');
    });
    final error = await widget.store.retryConnectionLoad();
    if (!mounted) return;
    setState(() {
      _busy = false;
      _status = error == null
          ? L10n.t('✅ 已恢复', '✅ Recovered')
          : '${L10n.t('恢复失败：', 'Recovery failed:')}$error';
    });
    if (error == null) widget.onConnected();
  }

  Future<void> _connect() async {
    var base = _baseCtrl.text.trim();
    if (!base.startsWith('http')) base = 'http://$base';
    base = base.replaceAll(RegExp(r'/+$'), '');
    if (base.endsWith('/m')) base = base.substring(0, base.length - 2);
    setState(() {
      _busy = true;
      _status = L10n.t('连接中…', 'Connecting…');
    });
    if (base.startsWith('http://') && !_allowInsecure) {
      setState(() {
        _busy = false;
        _status = L10n.t(
          'HTTP 地址需要勾选“允许未加密连接”',
          'HTTP requires allowing an unencrypted connection',
        );
      });
      return;
    }
    try {
      // #152：先做**不带 token、不发请求**的 URL/传输策略校验；真正的 token probe
      // 统一在 ConnectionManager.stageSwitch 的 _checkTransport 之后。
      ConnectionManager.validateEndpoint(
        base,
        insecureConfirmed: _allowInsecure,
        allowInsecure: _allowInsecure,
      );
      // #152：所有激活动作统一经 AppStore 的 staged commit + 清态/ledger/重连；
      // manager 只做底层事务，UI 不直接改 Api/Keystore 后返回。
      final error = await widget.store.connectManualProfile(
        baseUrl: base,
        token: _tokenCtrl.text.trim(),
        allowInsecure: _allowInsecure,
      );
      if (!mounted) return;
      if (error != null) {
        setState(() => _status = '${L10n.t('连接失败：', 'Connection failed:')}$error');
        return;
      }
      setState(() => _status = L10n.t('✅ 已连接', '✅ Connected'));
      widget.onConnected();
    } catch (e) {
      if (!mounted) return;
      // v3.0.0：网络原因引导（MiUI 智能网络/蜂窝把局域网流量分流时会表现为超时或 404）
      final hint = L10n.t(
        '；请确认手机与电脑在同一 Wi-Fi，并关闭手机流量/智能网络后重试',
        '; make sure the phone is on the same Wi-Fi as the PC, and turn off mobile data / smart network switch',
      );
      setState(
        () => _status = '${L10n.t('连接失败：', 'Connection failed:')}$e$hint',
      );
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _onScanned(String base, String token) async {
    _baseCtrl.text = base;
    _tokenCtrl.text = token;
    if (mounted) Navigator.of(context).pop();
    await _connect();
  }

  Future<void> _scan() async {
    await Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => ScanScreen(onScanned: _onScanned)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return PopScope(
      canPop: !_busy,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && _busy && mounted) {
          showToast(context, L10n.t('正在连接，请等待完成', 'Connecting; please wait'));
        }
      },
      child: SafeArea(
      child: Column(
        children: [
          // 返回按钮固定在左上角（重新配置时可见，放弃保留原配置）
          if (widget.onCancel != null)
            Align(
              alignment: Alignment.centerLeft,
              child: Padding(
                padding: const EdgeInsets.only(left: 4, top: 4),
                child: IconButton(
                  onPressed: widget.onCancel,
                  icon: const Icon(Icons.arrow_back, size: 22),
                  tooltip: L10n.t('返回（保留原配置）', 'Back (keep current settings)'),
                ),
              ),
            ),
          Expanded(
            child: Center(
              child: SingleChildScrollView(
                // 键盘弹出/小屏时表单可滚动，避免连接页溢出
                padding: const EdgeInsets.all(20),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      'DSH Remote',
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 30,
                        fontWeight: FontWeight.w800,
                        color: scheme.primary,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      L10n.t(
                        '手机远程操作 DeepSeek Harness',
                        'Control DeepSeek Harness from your phone',
                      ),
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 13,
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 28),
                    FilledButton.icon(
                      onPressed: _busy ? null : _scan,
                      icon: const Icon(Icons.qr_code_scanner),
                      label: Text(L10n.t('扫码连接', 'Scan to Connect')),
                      style: FilledButton.styleFrom(
                        minimumSize: const Size.fromHeight(46),
                      ),
                    ),
                    const SizedBox(height: 16),
                    Row(
                      children: [
                        Expanded(child: Divider(color: scheme.outlineVariant)),
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 10),
                          child: Text(
                            L10n.t('或手动输入', 'Or enter manually'),
                            style: TextStyle(
                              fontSize: 12,
                              color: scheme.onSurfaceVariant,
                            ),
                          ),
                        ),
                        Expanded(child: Divider(color: scheme.outlineVariant)),
                      ],
                    ),
                    const SizedBox(height: 16),
                    TextField(
                      controller: _baseCtrl,
                      keyboardType: TextInputType.url,
                      decoration: InputDecoration(
                        labelText: L10n.t('电脑地址', 'Computer Address'),
                        hintText: 'http://192.168.x.x:3080',
                        border: const OutlineInputBorder(),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _tokenCtrl,
                      obscureText: true,
                      decoration: InputDecoration(
                        labelText: L10n.t('访问口令', 'Token'),
                        border: const OutlineInputBorder(),
                      ),
                    ),
                    if (_baseCtrl.text.trim().isNotEmpty && !_baseCtrl.text.trim().startsWith('https://'))
                      CheckboxListTile(
                        key: const ValueKey('connection-sheet-allow-insecure'),
                        value: _allowInsecure,
                        onChanged: _busy ? null : (value) => setState(() => _allowInsecure = value == true),
                        title: Text(L10n.t('允许在受信网络使用 HTTP', 'Allow HTTP on a trusted network')),
                      ),
                    if ((widget.store.connections?.connectionStateError ?? '').isNotEmpty)
                      TextButton(key: const ValueKey('root-retry-credentials'),
                        onPressed: _busy ? null : _retrySecurity,
                        child: Text(L10n.t('重试恢复安全凭据', 'Retry credential recovery'))),
                    const SizedBox(height: 20),
                    FilledButton(
                      onPressed: _busy ? null : _connect,
                      child: Text(
                        _busy
                            ? L10n.t('连接中…', 'Connecting…')
                            : L10n.t('连接', 'Connect'),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Text(
                      _status,
                      key: _status.startsWith(L10n.t('恢复失败', 'Recovery failed'))
                        ? const ValueKey('root-credential-retry-error')
                        : const ValueKey('root-credential-error'),
                      textAlign: TextAlign.center,
                      style: const TextStyle(fontSize: 12),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
      ),
    );
  }
}
