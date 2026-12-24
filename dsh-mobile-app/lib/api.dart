// DSH Mobile App — API 客户端（对接 dsh-mobile-remote 插件的 /m 接口）
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:crypto/crypto.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'download.dart';
import 'logger.dart';
import 'models.dart';
import 'turn_tail.dart';
import 'git_models.dart';
import 'turn_outline.dart';
import 'context_stats.dart';
import 'host_settings.dart';
import 'voice_input.dart';

/// issue #94：/workspace-image 返回的图片字节。
class WorkspaceImageData {
  final Uint8List bytes;
  final String? contentType;
  const WorkspaceImageData({required this.bytes, this.contentType});
}

class ApiException implements Exception {
  final String message;

  /// v3.0.0：内核错误码（如 queue-item-not-found / steer-unavailable），供 UI 区分语义
  final String? code;

  /// issue #25：HTTP 状态码（仅"服务端确实应答过"的路径有值）。
  /// 命令通路要靠它区分 `commands-execute-failed` 的两种含义：504 = 服务端 AbortSignal 中止
  /// （结果未知，不能断言失败）vs 400 = 命令自己抛错（确定失败）。
  final int? status;
  final Map<String, dynamic>? body;
  ApiException(this.message, {this.code, this.status, this.body});
  @override
  String toString() => message;
}

/// v3.0.0(热修 05)：客户端 requestId（UUID v4，Random.secure，不引第三方依赖）。
/// 与服务端回执一起构成幂等发送：同一 requestId 重复投递最多执行一次。
String genRequestId() {
  final r = Random.secure();
  final b = List<int>.generate(16, (_) => r.nextInt(256));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  String h(int i) => b[i].toRadixString(16).padLeft(2, '0');
  return '${h(0)}${h(1)}${h(2)}${h(3)}-${h(4)}${h(5)}-${h(6)}${h(7)}-${h(8)}${h(9)}-${h(10)}${h(11)}${h(12)}${h(13)}${h(14)}${h(15)}';
}

/// 全局 API 单例
final Api api = Api();

/// 目录浏览结果：[dirs] 子目录名列表；[sep] 服务端路径分隔符
/// （null = 旧版插件未返回，由调用方按根视图推断，见 sheets.dart dirSepOf）。
typedef DirListing = ({List<String> dirs, List<String> files, String? sep});

abstract interface class GitReadApi {
  Future<GitReadCapabilities> capabilities(String sessionId);
  Future<GitRepository> repository(String sessionId);
  Future<List<GitBranch>> branches(String sessionId, String repositoryId);
  Future<GitGraphPage> graph(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit,
    Duration timeout,
  });
  Future<GitCommitDetails> commitDetails(
    String sessionId,
    String repositoryId,
    String oid, {
    String? filesCursor,
    int filesLimit,
  });
  Future<GitWorktreeSnapshot> worktree(String sessionId, String repositoryId);
  Future<GitFilePreview> preview(
    String sessionId,
    String repositoryId, {
    required String kind,
    required String path,
    String? snapshotId,
    String? oid,
  });

  /// HEAD 已跟踪文件列表（issue #42）。
  ///
  /// [q] 为大小写不敏感的路径子串；空 q 返回宿主排序后的前 [limit] 条。
  Future<GitFileList> files(
    String sessionId,
    String repositoryId, {
    String? q,
    int limit,
  });

  /// 单个文件的提交历史（分页；[cursor] 由宿主签名，客户端不解释）。
  Future<GitFileHistoryPage> fileHistory(
    String sessionId,
    String repositoryId, {
    required String path,
    String? cursor,
    int limit,
  });
}

/// task-28（#86 方案 B）：支持 POST graph（1–128 tips）的宿主能力（可选接口）。
///
/// 旧宿主/测试 fake 不实现本接口 → controller 自动回退 GET；不给 `GitReadApi.graph`
/// 加参数，避免破坏既有 fake 与 GET 兼容路径。
abstract interface class GitGraphPostApi {
  Future<GitGraphPage> graphPost(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit,
    Duration timeout,
  });
}

/// issue #93（全部分支模式）：all=true 的图请求只走 POST，固定页大小由宿主声明。
/// 旧宿主/测试 fake 不实现本接口 → controller 回退现有 5/10/不限选择档。
abstract interface class GitGraphAllApi {
  Future<GitGraphPage> graphAll(
    String sessionId,
    String repositoryId, {
    required bool all,
    String? focus,
    String? snapshotId,
    String? cursor,
    int limit = 16,
    Duration timeout = const Duration(seconds: 35),
  });
}

/// #152：token-bearing 请求禁止跨 origin 3xx（http.Client 默认会跟随并可能转发授权头）。
class _NoRedirectClient extends http.BaseClient {
  _NoRedirectClient(this._inner);
  final http.Client _inner;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    request.followRedirects = false;
    return _inner.send(request);
  }

  @override
  void close() => _inner.close();
}

/// #152：候选轮换结果必须携带**提交后**的 epoch/identity，调用方不能拿旧值比较。
class BaseRotationResult {
  const BaseRotationResult({
    required this.rotated,
    required this.stale,
    required this.epoch,
    required this.identity,
  });
  final bool rotated;

  /// await 期间连接代/profile 已变化：调用方绝不能调度/取消当前连接。
  final bool stale;
  final int epoch;
  final String identity;
}

class Api implements GitReadApi, GitGraphPostApi, GitGraphAllApi {
  bool releaseUpdatesSupported = false;
  int? pairedAppBuild;
  String? pairedAppVersion;

  Stream<List<int>> openPairedAppDownload() async* {
    final client = http.Client();
    try {
      final request = http.Request('GET', _uri('/api/release-update/app'));
      request.headers.addAll(_headers);
      final response = await client
          .send(request)
          .timeout(const Duration(seconds: 20));
      if (response.statusCode != 200) {
        throw ApiException('配对 App 尚未就绪', code: 'paired-app-not-ready');
      }
      yield* response.stream;
    } finally {
      client.close();
    }
  }

  String profileId = '';
  String hostIdentity = '';
  int connectionGeneration = 0;
  int _connectionEpoch = 0;
  int get connectionEpoch => _connectionEpoch;
  void invalidateConnection() {
    _connectionEpoch++;
    // 语音能力位属于当前连接：连接失效/关闭 bridge 时先清空，等待新连接 hello/bootstrap
    // 重新声明；旧宿主/缺失字段不能再沿用上一连接的 true（fail-closed）。
    resetVoiceCapabilities();
  }
  String get connectionIdentity => sha256.convert(utf8.encode(
    '$profileId\u0000$hostIdentity\u0000$baseUrl\u0000$path\u0000$token',
  )).toString();
  String get notificationScope => sha256.convert(utf8.encode(
    profileId.isEmpty ? '${token.isEmpty ? baseUrl : token}\u0000$path'
        : 'profile:$profileId\u0000$hostIdentity',
  )).toString();
  final http.Client _client;

  Api({http.Client? client})
    : _client = _NoRedirectClient(client ?? http.Client());

  String baseUrl = '';
  String token = '';

  /// v3.0.0 review：插件挂载路径（默认 /m；由扫描地址/二维码解析，bootstrap 权威校正）。
  String path = '/m';

  /// 电脑端插件版本（bootstrap 返回，设置页「版本」展示用）。
  String pluginVersion = '';
  /// App 版本透传（旧基线无 update 模块时保持空）。
  String appVersion = '';

  /// 对话时间线能力由服务端显式声明，不能只按 package version 猜测。
  TimelineCapabilities timelineCapabilities = const TimelineCapabilities();

  /// issue #25 二期：轮次大纲能力（宿主未挂该投影时 supported=false，退回一期行为）。
  TurnOutlineCapabilities turnOutlineCapabilities =
      const TurnOutlineCapabilities();

  /// v3.2.3：普通文件下载是否支持 Range/HEAD/ETag。
  ///
  /// 旧插件不声明该能力位时为 false，下载回退整文件 GET（原有行为），
  /// 预览也不发 Range（由调用方判断）。
  bool fileRangeSupported = false;

  /// issue #53（§6.20）：轮末产出物能力位。旧插件不下发 → 三项皆假，App 隐藏两卡
  /// 与展示模式设置；`changed/changesDiff` 由电脑端按 `workspaceChanges` 服务真实存在判定。
  TurnTailCapabilities turnTailCapabilities = const TurnTailCapabilities();

  /// issue #54（M3）：工具卡结构化投影能力位。旧插件不下发 → 全部回退通用卡；
  /// `tools` 是电脑端实际投影的工具名集合，App 逐工具判定是否启用专用卡。
  ToolCardsCapabilities toolCardsCapabilities = const ToolCardsCapabilities();


  /// 宿主待办等待上限能力位（`capabilities.hold`）。
  ///
  /// 旧宿主不下发 / 形状不符 → null，访问器同样返回 null，行为等价旧版
  /// （三态语义：null = 宿主没声明，false = 宿主明确声明否）。
  HoldCapabilities? holdCapabilities;

  /// 在线 fail-close 等待上限（毫秒）；旧宿主未声明 → null。
  int? get holdOnlineMs => holdCapabilities?.onlineMs;

  /// 宿主是否显式声明「离线不按时间取消」；旧宿主未声明 → null（保持旧行为）。
  bool? get holdOfflineNoTimeout => holdCapabilities?.offlineNoTimeout;

  /// 宿主是否在手机离线时仍创建（接管）待办条目；旧宿主未声明 → null。
  bool? get holdOfflineTakeover => holdCapabilities?.offlineTakeover;

  /// 宿主语音能力只读投影（fail-closed）。
  /// 旧插件不下发/字段缺失 → supported=false，系统方式由手机侧独立判定。
  VoiceCapabilities voiceCapabilities = const VoiceCapabilities();

  /// 宿主是否接受只读的语音失败诊断上报（`POST /voice/diagnostics`）。
  /// 旧插件不下发 → false，App 只保留本地诊断卡与复制，不上报、不重试。
  bool voiceDiagnosticsSupported = false;

  /// `/voice/catalog` 最近一次失败码（成功/首次为空）。
  /// 同一失败只在状态变化时记一条 WARN；重复失败降为 debug，避免日志刷屏。
  String _voiceCatalogFailure = '';

  /// 测试断言用：catalog 失败 WARN 的累计条数（状态未变化不加）。
  int voiceCatalogWarnCount = 0;

  /// 测试断言用：catalog 重复失败的 debug 条数（状态未变化时 +1）。
  int voiceCatalogRepeatDebugCount = 0;

  /// 当前 catalog 失败码（空 = 上次请求成功或尚未请求）；供测试/诊断使用。
  String get voiceCatalogFailure => _voiceCatalogFailure;

  /// 统一解析 `capabilities.hold`（bootstrap 与 SSE hello 同判据、同形状）。
  ///
  /// 整项缺失 / 形状不符 → 清成 null（不能保留上一个宿主的旧值）；
  /// `offlineMs: 0` 必须保留为 0（= 无时间上限），绝不可解释成立即取消。
  void applyHoldCapabilities(Object? capabilities) {
    holdCapabilities = HoldCapabilities.tryParse(
      capabilities is Map ? capabilities['hold'] : null,
    );
  }

  /// 解析宿主语音能力位（bootstrap 与 SSE hello 同判据）；旧宿主缺失/异常 fail-closed。
  void applyCapabilities(Object? capabilities) {
    voiceCapabilities = VoiceCapabilities.fromJson(
      capabilities is Map && capabilities['speech'] is Map
          ? Map<String, dynamic>.from(capabilities['speech'] as Map)
          : null,
    );
    voiceDiagnosticsSupported =
        capabilities is Map &&
        capabilities['voiceDiagnostics'] is Map &&
        (capabilities['voiceDiagnostics'] as Map)['supported'] == true;
  }

  /// 清空语音能力位（连接失效/关闭 bridge/切换宿主时），不触碰其它既有能力位。
  void resetVoiceCapabilities() {
    voiceCapabilities = const VoiceCapabilities();
    voiceDiagnosticsSupported = false;
    _voiceCatalogFailure = '';
  }
  /// 电脑的全部候选地址（局域网 IP / Tailscale IP / 127.0.0.1）。
  /// 连接失败时按顺序轮换（外出自动切 Tailscale，回家自动切回局域网）。
  List<String> baseUrls = [];

  /// #152：自动轮换/地址广告的端点信任钩子（ConnectionManager 安装）。
  /// 返回 false 的候选不得进入 baseUrls 或承载 token。
  bool Function(String candidate)? candidateAdmission;
  Future<bool> Function(String candidate)? candidateVerifier;

  /// #152 P2：已验证候选的档案/descriptor 原子提交；false 表示不采用。
  Future<bool> Function(
    String candidate,
    String expectedProfileId,
    String expectedHostId,
    int expectedGeneration,
  )? candidateCommitter;
  static const _kBase = 'dsh_mr_base';
  static const _kPath = 'dsh_mr_path';
  static const _kToken = 'dsh_mr_token';
  static const _kUrls = 'dsh_mr_urls';
  static const _kPluginVer = 'dsh_mr_plugin_ver';
  static const _maxUrls = 8;

  /// 共享 HTTP 客户端：SSE 重连复用同一连接池，避免每次 new Client 泄漏
  /// socket/定时器导致内存耗尽闪退。构造注入仅用于契约测试。

  /// 地址归一：只保留 scheme://host[:port]（路径剥掉）——挂载路径由 [_pathOf] 单独解析。
  static String _normBase(String s) {
    var t = s.trim();
    if (t.isEmpty) return '';
    final u = Uri.tryParse(t);
    if (u != null && u.host.isNotEmpty) {
      return '${u.scheme}://${u.host}${u.hasPort ? ':${u.port}' : ''}';
    }
    // 兜底：非 URL 形态（无 scheme 等），退化为去尾斜杠 + 旧 /m 后缀
    while (t.endsWith('/')) {
      t = t.substring(0, t.length - 1);
    }
    if (t.endsWith('/m')) t = t.substring(0, t.length - 2);
    return t;
  }

  /// 从地址解析挂载路径（默认 /m；根路径 '/' 归一为默认）。
  static String _pathOf(String s) {
    final u = Uri.tryParse(s.trim());
    var p = (u != null ? u.path : '').trim();
    if (p.isEmpty || p == '/') return '/m';
    while (p.length > 1 && p.endsWith('/')) {
      p = p.substring(0, p.length - 1);
    }
    return p;
  }

  Future<void> load() async {
    final prefs = await SharedPreferences.getInstance();
    baseUrl = _normBase(prefs.getString(_kBase) ?? '');
    path = prefs.getString(_kPath) ?? '/m';
    // #152：token 只从 Android Keystore 经 ConnectionManager 注入，启动加载绝不读明文 prefs。
    token = '';
    pluginVersion = prefs.getString(_kPluginVer) ?? ''; // 上次连接时记录，断线也可见
    final urls = prefs.getStringList(_kUrls) ?? [];
    if (urls.isNotEmpty) {
      baseUrls = urls.map(_normBase).where((u) => u.isNotEmpty).toList();
      if (!baseUrls.contains(baseUrl)) baseUrls.insert(0, baseUrl);
    } else if (baseUrl.isNotEmpty) {
      baseUrls = [baseUrl];
    }
  }

  Future<void> save({required String base, required String token}) async {
    final prefs = await SharedPreferences.getInstance();
    baseUrl = _normBase(base);
    path = _pathOf(base);
    await prefs.setString(_kBase, baseUrl);
    await prefs.setString(_kPath, path);
    // #152：明文 token 不再落 prefs；由 ConnectionManager 写 Keystore。
    await prefs.remove(_kToken);
    // 修复：旧版把候选地址表重置为单条。若新地址恰好不可达（如扫到蒲公英 IP
    // 而手机组网没开），连回退的机会都没有。现改为：新地址置首，保留旧候选作兜底。
    final merged = <String>[_normBase(base)];
    for (final u in baseUrls) {
      final n = _normBase(u);
      if (n.isNotEmpty && n != merged.first && merged.length < _maxUrls) {
        merged.add(n);
      }
    }
    baseUrls = merged;
    await prefs.setStringList(_kUrls, baseUrls);
    this.token = token;
  }

  /// #152 staged switch 的原子内存提交：base/path/token/hostId/profileId 一次替换。
  /// 调用方已完成探测/凭据激活；失败不得调用。
  void applyConnection({
    required String base,
    required String connectionPath,
    required String connectionToken,
    required String profile,
    required String hostIdentity,
    List<String>? urls,
    int? generation,
  }) {
    invalidateConnection();
    baseUrl = _normBase(base);
    path = connectionPath.isEmpty ? '/m' : connectionPath;
    token = connectionToken;
    profileId = profile;
    this.hostIdentity = hostIdentity;
    if (generation != null) connectionGeneration = generation;
    final merged = <String>[_normBase(base)];
    for (final value in urls ?? const <String>[]) {
      final normalized = _normBase(value);
      if (normalized.isNotEmpty &&
          normalized != merged.first &&
          !merged.contains(normalized) &&
          merged.length < _maxUrls) {
        merged.add(normalized);
      }
    }
    baseUrls = merged;
  }

  /// #152：带 staged hostId 校验的候选轮换；未确认/身份不符的候选直接跳过。
  Future<BaseRotationResult> rotateBaseUrlVerified() async {
    final startEpoch = connectionEpoch;
    final startIdentity = connectionIdentity;
    BaseRotationResult noRotation({bool stale = false}) => BaseRotationResult(
      rotated: false,
      stale: stale,
      epoch: startEpoch,
      identity: startIdentity,
    );
    bool sameStart() =>
        startEpoch == connectionEpoch && startIdentity == connectionIdentity;
    if (baseUrls.length < 2) return noRotation();
    final cur = _normBase(baseUrl);
    final idx = baseUrls.indexOf(cur);
    if (idx < 0) return noRotation();
    for (var step = 1; step < baseUrls.length; step++) {
      final next = baseUrls[(idx + step) % baseUrls.length];
      if (next == cur) continue;
      if (candidateAdmission?.call(next) == false) continue;
      final verify = candidateVerifier;
      if (verify != null) {
        final epoch = connectionEpoch;
        final identity = connectionIdentity;
        final profile = profileId;
        final host = hostIdentity;
        final expectedGeneration = connectionGeneration;
        bool same() =>
            epoch == connectionEpoch &&
            identity == connectionIdentity &&
            profile == profileId &&
            host == hostIdentity;
        final verified = await verify(next);
        // await 期间连接可能已切 B：旧 A 候选无论结果如何都不得改当前连接。
        if (!same()) return noRotation(stale: true);
        if (!verified) continue;
        if (!same()) return noRotation(stale: true);
        final commit = candidateCommitter;
        if (commit != null) {
          final committed = await commit(
            next,
            profile,
            host,
            expectedGeneration,
          );
          if (!same()) return noRotation(stale: true);
          if (!committed) continue;
        }
      }
      invalidateConnection();
      baseUrl = next;
      unawaited(() async {
        try {
          final prefs = await SharedPreferences.getInstance();
          await prefs.setString(_kBase, baseUrl);
        } catch (_) {}
      }());
      return BaseRotationResult(
        rotated: true,
        stale: false,
        epoch: connectionEpoch,
        identity: connectionIdentity,
      );
    }
    if (!sameStart()) return noRotation(stale: true);
    return noRotation();
  }

  /// #152：切换宿主时清空宿主投影（目录/更新/发布/身份），由 ConnectionManager/Store 调用。
  void resetHostProjection() {
    pluginVersion = '';
    timelineCapabilities = const TimelineCapabilities();
    turnOutlineCapabilities = const TurnOutlineCapabilities();
    toolCardsCapabilities = const ToolCardsCapabilities();
    turnTailCapabilities = const TurnTailCapabilities();
    holdCapabilities = null;
    resetVoiceCapabilities();
    fileRangeSupported = false;
    releaseUpdatesSupported = false;
    pairedAppBuild = null;
    pairedAppVersion = null;
  }

  /// 合并新收集到的地址（去重、去回环置后、上限裁剪），当前可用地址保持第一位。
  void mergeUrls(List<String> urls) {
    final seen = <String>{};
    final merged = <String>[_normBase(baseUrl)];
    seen.add(merged.first);
    for (final u in urls) {
      final n = _normBase(u);
      if (n.isEmpty) continue;
      // 排除回环与链路本地地址（含带端口形式）：手机均不可达
      final host = Uri.tryParse(n)?.host ?? '';
      if (host == '127.0.0.1' || host == 'localhost' || host == '::1') continue;
      if (host.startsWith('169.254.')) continue;
      // #152：bootstrap 广告不等于信任；未通过档案端点策略不得并入候选。
      if (candidateAdmission?.call(n) == false) continue;
      if (seen.add(n)) merged.add(n);
    }
    if (merged.length > _maxUrls) merged.removeRange(_maxUrls, merged.length);
    baseUrls = merged;
    unawaited(() async {
      try {
        final prefs = await SharedPreferences.getInstance();
        await prefs.setStringList(_kUrls, baseUrls);
      } catch (_) {}
    }());
  }

  /// 探测某地址是否可达（独立临时客户端，不动全局 baseUrl）。
  /// 返回 null 表示可达；否则返回错误描述。
  Future<String?> probeBase(String base) async {
    try {
      await (Api.forProbe(base, token)).getJson('/api/bootstrap');
      return null;
    } catch (e) {
      return e.toString();
    }
  }

  /// v3.0.0：构造只读探测客户端——地址/路径规范化和 save() 同源逻辑，
  /// 避免"地址含 /m、路径默认 /m"拼接成 `/m/m/...` 而 404。
  static Api forProbe(String base, String token, {http.Client? client}) => Api(
    client: client,
  )
    ..baseUrl = _normBase(base)
    ..path = _pathOf(base)
    ..token = token;

  /// 吸收 bootstrap 响应：合并服务器全部地址 + 记录插件版本（持久化，断线也可见）
  /// + 校正挂载路径（v3.0.0 review：服务端为权威来源）。
  void absorbBootstrap(Map<String, dynamic> d) {
    final updates = d['capabilities']?['releaseUpdates'];
    releaseUpdatesSupported = updates is Map && updates['supported'] == true;
    pairedAppBuild = updates is Map && updates['app'] is Map
        ? updates['app']['versionCode'] as int?
        : null;
    pairedAppVersion = updates is Map && updates['app'] is Map
        ? updates['app']['versionName'] as String?
        : null;
    final urls =
        (d['server']?['urls'] as List?)?.map((u) => u.toString()).toList() ??
        const <String>[];
    mergeUrls(urls);
    final sp = d['server'];
    if (sp is Map &&
        sp['path'] is String &&
        (sp['path'] as String).isNotEmpty) {
      final p = (sp['path'] as String).trim();
      path = p == '/' ? '/m' : p;
      unawaited(() async {
        try {
          final prefs = await SharedPreferences.getInstance();
          await prefs.setString(_kPath, path);
        } catch (_) {}
      }());
    }
    final p = d['plugin'];
    if (p is Map && p['version'] is String) {
      pluginVersion = p['version'] as String;
      unawaited(() async {
        try {
          final prefs = await SharedPreferences.getInstance();
          await prefs.setString(_kPluginVer, pluginVersion);
        } catch (_) {}
      }());
    }
    final capabilities = d['capabilities'];
    timelineCapabilities = capabilities is Map
        ? TimelineCapabilities.fromJson(
            capabilities['eventTimeline'] is Map
                ? Map<String, dynamic>.from(
                    capabilities['eventTimeline'] as Map,
                  )
                : null,
          )
        : const TimelineCapabilities();
    turnOutlineCapabilities = capabilities is Map
        ? TurnOutlineCapabilities.fromJson(
            capabilities['turnOutline'] is Map
                ? Map<String, dynamic>.from(capabilities['turnOutline'] as Map)
                : null,
          )
        : const TurnOutlineCapabilities();
    // v3.2.3：普通文件下载是否支持 Range/HEAD/ETag（旧插件不声明 → App 回退整文件）。
    fileRangeSupported =
        capabilities is Map &&
        capabilities['fileRange'] is Map &&
        (capabilities['fileRange'] as Map)['supported'] == true;
    // issue #53：轮末产出物能力位（旧插件缺失 → two cards/setting hidden）。
    turnTailCapabilities = TurnTailCapabilities.fromJson(
      capabilities is Map && capabilities['turnTail'] is Map
          ? Map<String, dynamic>.from(capabilities['turnTail'] as Map)
          : null,
    );
    // issue #54：工具卡能力位（旧插件缺失 → 全部通用卡）。
    toolCardsCapabilities = ToolCardsCapabilities.fromJson(
      capabilities is Map && capabilities['toolCards'] is Map
          ? Map<String, dynamic>.from(capabilities['toolCards'] as Map)
          : null,
    );
    // 待办等待上限能力位；旧宿主缺失/形状不符 → null（等价旧行为）。
    applyHoldCapabilities(capabilities);
    // 语音能力（fail-closed）；旧插件缺失 / 字段异常 → supported=false。
    applyCapabilities(capabilities);
  }

  /// 连接成功后收集电脑全部地址（/api/bootstrap 的 server.urls 含 Tailscale/ZeroTier 等虚拟网段 IP）。
  Future<void> collectUrls() async {
    try {
      final d = await getJson('/api/bootstrap');
      absorbBootstrap(d);
      AppLog.instance.log(
        '地址收集完成：共 ${baseUrls.length} 个 → ${baseUrls.join(' , ')}',
      );
    } catch (_) {
      // 收集失败不影响当前连接
    }
  }

  /// 连接失败时轮换到下一个候选地址；返回是否发生了切换。
  bool rotateBaseUrl() {
    if (baseUrls.length < 2) return false;
    final cur = _normBase(baseUrl);
    final idx = baseUrls.indexOf(cur);
    if (idx < 0) return false;
    final next = baseUrls[(idx + 1) % baseUrls.length];
    if (next == cur) return false;
    baseUrl = next;
    // 持久化新活动地址（失败不影响内存态切换）
    unawaited(() async {
      try {
        final prefs = await SharedPreferences.getInstance();
        await prefs.setString(_kBase, baseUrl);
      } catch (_) {}
    }());
    return true;
  }

  /// 插件路由挂在 [path]（默认 /m）下，所有 API 需带该前缀。
  /// 地址与路径分离存储（v3.0.0 review）：路径来自二维码/手动填写解析 + bootstrap 权威校正。
  Uri _uri(String path) {
    var base = baseUrl.trim();
    while (base.endsWith('/')) {
      base = base.substring(0, base.length - 1);
    }
    var mount = this.path.trim();
    if (mount.isEmpty) mount = '/m';
    if (mount.endsWith('/')) mount = mount.substring(0, mount.length - 1);
    return Uri.parse('$base$mount$path');
  }

  Map<String, String> get _headers => {
    'content-type': 'application/json',
    if (token.isNotEmpty) 'x-mobile-token': token,
  };

  Future<Map<String, dynamic>> getJson(
    String path, {
    Duration timeout = const Duration(seconds: 15),
    bool logFailure = true,
  }) async {
    final epoch = connectionEpoch;
    try {
      final res = await _client
          .get(_uri(path), headers: _headers)
          .timeout(timeout);
      if (epoch != connectionEpoch) throw ApiException('连接已切换', code: 'connection-changed');
      return _decode(res);
    } catch (e) {
      if (logFailure) AppLog.instance.log('GET $path 失败: $e');
      rethrow;
    }
  }

  Future<Map<String, dynamic>> postJson(
    String path,
    Map<String, dynamic> body, {
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final epoch = connectionEpoch;
    try {
      final res = await _client
          .post(_uri(path), headers: _headers, body: jsonEncode(body))
          .timeout(timeout);
      if (epoch != connectionEpoch) throw ApiException('连接已切换', code: 'connection-changed');
      return _decode(res);
    } catch (e) {
      AppLog.instance.log('POST $path 失败: $e');
      rethrow;
    }
  }

  // ── v3.1.2（csborbbnc 反馈）：文件传输 ──
  /// 下载电脑文件（返回原始字节；失败抛 ApiException）。
  Future<Uint8List> downloadFile(
    String path, {
    Duration timeout = const Duration(seconds: 120),
  }) async {
    try {
      final res = await _client
          .get(
            _uri('/api/files?path=${Uri.encodeQueryComponent(path)}'),
            headers: _headers,
          )
          .timeout(timeout);
      if (res.statusCode != 200) {
        Map<String, dynamic>? body;
        try {
          body = jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
        } catch (_) {
          body = null;
        }
        throw ApiException(
          (body?['detail'] as String?) ?? 'HTTP ${res.statusCode}',
          code: body?['error'] is String ? (body?['error'] as String) : null,
          status: res.statusCode,
        );
      }
      return res.bodyBytes;
    } catch (e) {
      AppLog.instance.log('GET /api/files 失败: $e');
      rethrow;
    }
  }

  /// v3.2.3：流式下载到临时文件（大文件不整块进内存）。
  ///
  /// - [startOffset] > 0 时发 `Range: bytes=N-`，服务端回 206 则追加；
  ///   旧插件回 200 则从头写（自动降级）；
  /// - [onProgress] 每个 chunk 回调一次；[cancel] 取消后删除半成品并抛
  ///   [DownloadCancelled]。
  ///
  /// 注意：这里刻意**不用** `resp.stream.timeout(...)` —— 它内部的定时器不在
  /// 调用方 zone，widget 测试推进假时钟时事件永远不派发（表现为界面一直转圈）。
  /// 需要空闲超时请用 [downloadFilePrefix] 里那套手动 Timer。
  Future<DownloadResult> _downloadToFileUri(
    Uri uri,
    File target, {
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
    Future<void> Function(DownloadMetadata)? onMetadata,
    int startOffset = 0,
    String? expectedEtag,
    bool keepPartialOnCancel = false,
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) async {
    if (startOffset < 0 ||
        (startOffset > 0 &&
            (!await target.exists() || await target.length() != startOffset))) {
      throw ArgumentError.value(
        startOffset,
        'startOffset',
        'local file mismatch',
      );
    }
    final client = downloadClient ?? http.Client();
    final ownsClient = downloadClient == null;
    RandomAccessFile? output;
    StreamIterator<List<int>>? input;
    var cancelled = false;
    Future<T> interruptible<T>(Future<T> operation, Duration timeout) {
      final completion = Completer<T>();
      final stopListening = cancel?.listen(() {
        if (!completion.isCompleted) {
          completion.completeError(const DownloadCancelled());
        }
      });
      final timer = Timer(timeout, () {
        if (!completion.isCompleted) {
          completion.completeError(
            TimeoutException('download idle timeout', timeout),
          );
        }
      });
      operation.then(
        (value) {
          if (!completion.isCompleted) completion.complete(value);
        },
        onError: (Object error, StackTrace stack) {
          if (!completion.isCompleted) completion.completeError(error, stack);
        },
      );
      return completion.future.whenComplete(() {
        timer.cancel();
        stopListening?.call();
      });
    }

    try {
      if (cancel?.cancelled ?? false) throw const DownloadCancelled();
      final req = http.Request('GET', uri)..followRedirects = false;
      req.headers.addAll(_headers);
      req.headers.remove('content-type');
      req.headers['accept-encoding'] = 'identity';
      if (startOffset > 0) {
        req.headers['range'] = 'bytes=$startOffset-';
        if (expectedEtag != null) req.headers['if-range'] = expectedEtag;
      }
      final resp = await interruptible(client.send(req), connectTimeout);
      if (resp.statusCode == 416 && startOffset > 0) {
        throw const DownloadChanged();
      }
      if (resp.statusCode != 200 && resp.statusCode != 206) {
        var detail = 'HTTP ${resp.statusCode}';
        try {
          final text = await interruptible(
            resp.stream.bytesToString(),
            idleTimeout,
          );
          final body = jsonDecode(text);
          if (body is Map && body['detail'] is String) detail = body['detail'];
        } on DownloadCancelled {
          rethrow;
        } catch (_) {}
        throw ApiException(detail, status: resp.statusCode);
      }
      final resumed = startOffset > 0 && resp.statusCode == 206;
      int? total = resp.contentLength;
      if (resp.statusCode == 206) {
        final range = RegExp(r'^bytes (\d+)-(\d+)/(\d+)$')
            .firstMatch(resp.headers['content-range'] ?? '');
        final begin = int.tryParse(range?.group(1) ?? '');
        final end = int.tryParse(range?.group(2) ?? '');
        total = int.tryParse(range?.group(3) ?? '');
        if (begin != startOffset ||
            end == null ||
            total == null ||
            end < begin! ||
            end != total - 1 ||
            (resp.contentLength != null &&
                resp.contentLength != end - begin + 1)) {
          throw ApiException('服务端 Range 响应不连续或不完整');
        }
        if (resumed &&
            expectedEtag != null &&
            resp.headers['etag'] != expectedEtag) {
          throw const DownloadChanged();
        }
      }
      // 先打开/截断，再更新元数据，避免进程在两步之间退出后把旧字节标成新文件。
      output = await target.open(
        mode: resumed ? FileMode.append : FileMode.write,
      );
      await onMetadata?.call(
        DownloadMetadata(
          etag: resp.headers['etag'],
          total: total,
          contentType: resp.headers['content-type'],
        ),
      );
      var received = resumed ? startOffset : 0;
      onProgress?.call(DownloadProgress(received: received, total: total));
      input = StreamIterator(resp.stream);
      while (await interruptible(input.moveNext(), idleTimeout)) {
        if (cancel?.cancelled ?? false) throw const DownloadCancelled();
        final chunk = input.current;
        if (total != null && received + chunk.length > total) {
          throw ApiException('下载数据超出声明长度');
        }
        await output.writeFrom(chunk);
        received += chunk.length;
        onProgress?.call(DownloadProgress(received: received, total: total));
      }
      if (cancel?.cancelled ?? false) throw const DownloadCancelled();
      await output.flush();
      if (total != null && received != total) {
        throw ApiException('下载不完整：$received/$total');
      }
      return DownloadResult(
        file: target,
        bytes: received,
        contentType: resp.headers['content-type'],
      );
    } on DownloadCancelled {
      cancelled = true;
      rethrow;
    } catch (e) {
      AppLog.instance.log('GET /api/files（流式）失败: $e');
      rethrow;
    } finally {
      if (ownsClient) client.close();
      await input?.cancel();
      await output?.close();
      if (cancelled && !keepPartialOnCancel && await target.exists()) {
        await target.delete();
      }
    }
  }

  /// v3.2.3：只取文件前 [maxBytes] 字节（预览用）。
  ///
  /// - `fileRangeSupported` 为 true 时发 Range，服务端回 206；
  /// - 旧插件回 200 时最多读 [maxBytes] 后主动断开，避免整文件进内存；
  /// - [DownloadPrefix.total] 来自 `Content-Range`（206）或 `Content-Length`（200）。
  Future<DownloadPrefix> _downloadPrefixFrom(
    Uri uri,
    int maxBytes, {
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) async {
    if (maxBytes <= 0) throw ArgumentError.value(maxBytes, 'maxBytes');
    final client = downloadClient ?? _client;
    try {
      final req = http.Request('GET', uri)..followRedirects = false;
      req.headers.addAll(_headers);
      req.headers.remove('content-type');
      if (fileRangeSupported) {
        req.headers['range'] = 'bytes=0-${maxBytes - 1}';
      }
      final resp = await client.send(req).timeout(connectTimeout);
      if (resp.statusCode != 200 && resp.statusCode != 206) {
        String detail = 'HTTP ${resp.statusCode}';
        try {
          final text = await resp.stream.bytesToString();
          final body = jsonDecode(text);
          if (body is Map && body['detail'] is String) {
            detail = body['detail'] as String;
          }
        } catch (_) {}
        throw ApiException(detail, status: resp.statusCode);
      }
      int? total;
      if (resp.statusCode == 206) {
        final match = RegExp(r'bytes \d+-\d+/(\d+)')
            .firstMatch(resp.headers['content-range'] ?? '');
        if (match != null) total = int.tryParse(match.group(1)!);
      } else {
        total = resp.contentLength;
      }
      final bytes = await _readPrefixBytes(resp.stream, maxBytes, idleTimeout);
      // issue #97：文件信息页要展示「类型 / 修改时间」；这两个头 `/files` 与
      // `/turn-file` 的 serveFileBytes 都会返回，旧插件缺失时降级为 null。
      final contentType = resp.headers['content-type']?.split(';').first.trim();
      final lastModified = resp.headers['last-modified'];
      int? lastModifiedMs;
      if (lastModified != null && lastModified.isNotEmpty) {
        try {
          lastModifiedMs = HttpDate.parse(lastModified).millisecondsSinceEpoch;
        } on FormatException {
          lastModifiedMs = null;
        }
      }
      return DownloadPrefix(
        bytes: bytes,
        total: total,
        contentType: (contentType == null || contentType.isEmpty)
            ? null
            : contentType,
        lastModifiedMs: lastModifiedMs,
      );
    } on TimeoutException {
      throw ApiException('预览超时（长时间无数据）');
    } catch (e) {
      AppLog.instance.log('GET /api/files（前缀）失败: $e');
      rethrow;
    }
  }

  /// `/api/files?path=` 的流式下载入口（保留既有签名/语义）。
  Future<DownloadResult> downloadFileToFile(
    String remotePath,
    File target, {
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
    Future<void> Function(DownloadMetadata)? onMetadata,
    int startOffset = 0,
    String? expectedEtag,
    bool keepPartialOnCancel = false,
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) => _downloadToFileUri(
    _uri('/api/files?path=${Uri.encodeQueryComponent(remotePath)}'),
    target,
    cancel: cancel,
    onProgress: onProgress,
    onMetadata: onMetadata,
    startOffset: startOffset,
    expectedEtag: expectedEtag,
    keepPartialOnCancel: keepPartialOnCancel,
    connectTimeout: connectTimeout,
    idleTimeout: idleTimeout,
    downloadClient: downloadClient,
  );

  /// `/api/files?path=` 的前缀读取入口（保留既有签名/语义）。
  Future<DownloadPrefix> downloadFilePrefix(
    String remotePath,
    int maxBytes, {
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) => _downloadPrefixFrom(
    _uri('/api/files?path=${Uri.encodeQueryComponent(remotePath)}'),
    maxBytes,
    connectTimeout: connectTimeout,
    idleTimeout: idleTimeout,
    downloadClient: downloadClient,
  );

  /// `/turn-file` 坐标 URI：客户端只给记录坐标，不给路径（§6.23）。
  Uri _turnFileUri(TurnFileCoordinate coordinate) => _uri(
    '/api/turn-file?sessionId=${Uri.encodeQueryComponent(coordinate.sessionId)}'
    '&kind=${coordinate.kindParam}&seq=${coordinate.seq}&index=${coordinate.index}',
  );

  /// 本轮改动文件摘要（§6.21）。三态是**正常响应**，不抛异常；只有网络/协议错误才抛。
  Future<ChangesSummary> changesSummary(
    String sessionId,
    int turn, {
    Duration timeout = const Duration(seconds: 15),
  }) async {
    final data = await getJson(
      '/api/changes/summary?sessionId=${Uri.encodeQueryComponent(sessionId)}&turn=$turn',
      timeout: timeout,
    );
    return ChangesSummary.fromJson(data);
  }

  /// 本轮单文件对比（§6.22）。404 → `ApiException(code: diff-not-found)`，由调用方提示。
  Future<ChangesDiff> changesDiff(
    String sessionId,
    int turn,
    int index, {
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final data = await getJson(
      '/api/changes/diff?sessionId=${Uri.encodeQueryComponent(sessionId)}&turn=$turn&index=$index',
      timeout: timeout,
    );
    final diff = data['diff'];
    if (diff is! Map) {
      throw ApiException('change diff unavailable', code: 'diff-not-found');
    }
    return ChangesDiff.fromJson(Map<String, dynamic>.from(diff));
  }

  /// 按轮末记录坐标读取文件前缀（文本/图片预览底座，§6.23）。
  Future<DownloadPrefix> turnFilePrefix(
    TurnFileCoordinate coordinate,
    int maxBytes, {
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) => _downloadPrefixFrom(
    _turnFileUri(coordinate),
    maxBytes,
    connectTimeout: connectTimeout,
    idleTimeout: idleTimeout,
    downloadClient: downloadClient,
  );

  /// 按轮末记录坐标流式下载到临时文件（⋮ 打开/分享/保存到手机）。
  Future<DownloadResult> turnFileToFile(
    TurnFileCoordinate coordinate,
    File target, {
    DownloadCancelToken? cancel,
    void Function(DownloadProgress)? onProgress,
    Future<void> Function(DownloadMetadata)? onMetadata,
    int startOffset = 0,
    Duration connectTimeout = const Duration(seconds: 15),
    Duration idleTimeout = const Duration(seconds: 30),
    http.Client? downloadClient,
  }) => _downloadToFileUri(
    _turnFileUri(coordinate),
    target,
    cancel: cancel,
    onProgress: onProgress,
    onMetadata: onMetadata,
    startOffset: startOffset,
    connectTimeout: connectTimeout,
    idleTimeout: idleTimeout,
    downloadClient: downloadClient,
  );

  /// 读取 [stream] 的前 [maxBytes] 字节；空闲超过 [idleTimeout] 抛 [TimeoutException]。
  ///
  /// 刻意不用 `Stream.timeout`：它内部的定时器不在调用方 zone 里，widget 测试
  /// 用 `pumpAndSettle` 推进假时钟时事件永远不派发（测试会一直转圈直到超时），
  /// 而真机上又看不出来。这里用调用方 zone 的 [Timer]，语义相同且可被假时钟驱动。
  static Future<Uint8List> _readPrefixBytes(
    Stream<List<int>> stream,
    int maxBytes,
    Duration idleTimeout,
  ) {
    final completer = Completer<Uint8List>();
    final builder = BytesBuilder(copy: false);
    var received = 0;
    Timer? idle;
    late StreamSubscription<List<int>> sub;

    void stopIdle() {
      idle?.cancel();
      idle = null;
    }

    void succeed() {
      if (completer.isCompleted) return;
      stopIdle();
      unawaited(sub.cancel());
      completer.complete(builder.takeBytes());
    }

    void fail(Object e) {
      if (completer.isCompleted) return;
      stopIdle();
      unawaited(sub.cancel());
      completer.completeError(e);
    }

    void armIdle() {
      stopIdle();
      idle = Timer(idleTimeout, () {
        if (completer.isCompleted) return;
        unawaited(sub.cancel());
        completer.completeError(TimeoutException('idle timeout', idleTimeout));
      });
    }

    sub = stream.listen(
      (chunk) {
        if (chunk.isEmpty) return;
        final take = min(chunk.length, maxBytes - received);
        builder.add(take == chunk.length ? chunk : chunk.sublist(0, take));
        received += take;
        if (received >= maxBytes) {
          succeed();
          return;
        }
        armIdle();
      },
      onDone: succeed,
      onError: fail,
      cancelOnError: true,
    );
    armIdle();
    return completer.future;
  }

  /// 上传文件到会话工作目录（base64，服务端写盘；返回 {path, bytes}）。
  Future<Map<String, dynamic>> uploadFile(
    String sessionId,
    String name,
    Uint8List bytes, {
    Duration timeout = const Duration(minutes: 3),
  }) async {
    return await postJson('/api/files/upload', {
      'sessionId': sessionId,
      'name': name,
      'data': base64Encode(bytes),
    }, timeout: timeout);
  }

  /// v3.1.2：发送测试通知（逐个通道验证，绕过节流；返回 {channels, results[]}）。
  Future<Map<String, dynamic>> pushTest() async =>
      await postJson('/api/push-test', {});

  Map<String, dynamic> _decode(http.Response res) {
    // v2.9.0 review(LOW#7)：非 JSON 错误体（反代 HTML 页等）不再抛 FormatException，回退 HTTP <status>
    Map<String, dynamic>? body;
    try {
      body = jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
    } catch (_) {
      body = null;
    }
    if (res.statusCode != 200) {
      throw ApiException(
        (body?['detail'] as String?) ??
            (body?['error'] as String?) ??
            'HTTP ${res.statusCode}',
        code: body?['error'] is String ? (body?['error'] as String) : null,
        status: res.statusCode,
      );
    }
    if (body == null) {
      throw ApiException('HTTP ${res.statusCode}', status: res.statusCode);
    }
    return body;
  }

  // ── 业务接口 ──
  Future<Catalog> catalog({bool refresh = false}) async => Catalog.fromJson(
    await getJson(refresh ? '/api/catalog?refresh=1' : '/api/catalog'),
  );
  Future<SessionConfig> sessionConfig(
    String sessionId,
  ) async => SessionConfig.fromJson(
    (await getJson(
              '/api/session-config?sessionId=${Uri.encodeQueryComponent(sessionId)}',
            ))['config']
            as Map<String, dynamic>? ??
        {},
  );
  Future<void> updateSessionConfig(
    String sessionId,
    Map<String, dynamic> patch,
  ) async {
    await postJson('/api/session-config', {'sessionId': sessionId, ...patch});
  }

  // ── v2.6：模型提供商（与 PC 端 设置→模型 同一配置通道） ──
  /// 提供商列表（含 dormant 未激活项、baseURL、密钥状态）。
  Future<List<Map<String, dynamic>>> llmProviders() async {
    final data = await getJson('/api/llm-providers');
    return (data['providers'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// 探测端点模型列表（凭据一次性使用，不存储）。
  Future<List<Map<String, dynamic>>> probeLlmProvider({
    required String settingsNs,
    required String baseURL,
    String? apiKey,
    String? protocol,
  }) async {
    final data = await postJson('/api/llm-providers/probe', {
      'settingsNs': settingsNs,
      'baseURL': baseURL,
      if (apiKey != null && apiKey.isNotEmpty) 'apiKey': apiKey,
      if (protocol != null && protocol.isNotEmpty) 'protocol': protocol,
    });
    return (data['models'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// 保存提供商配置（baseURL / API Key / 模型目录）。
  /// [removeKey] 为 true 时清除已存密钥；[models] 为模型列表（[{id, name?}] 或字符串）。
  Future<void> saveLlmProvider({
    required String provider,
    required String settingsNs,
    String? baseURL,
    String? apiKey,
    List<Map<String, dynamic>>? models,
    String? api,
    String? displayName,
    bool removeKey = false,
  }) async {
    await postJson('/api/llm-providers', {
      'provider': provider,
      'settingsNs': settingsNs,
      if (baseURL != null && baseURL.isNotEmpty) 'baseURL': baseURL,
      if (apiKey != null && apiKey.isNotEmpty) 'apiKey': apiKey,
      if (models != null && models.isNotEmpty) 'models': models,
      if (api != null && api.isNotEmpty) 'api': api,
      if (displayName != null && displayName.isNotEmpty)
        'displayName': displayName,
      if (removeKey) 'removeKey': true,
    });
  }

  Future<List<Session>> sessions() async {
    final data = await getJson('/api/sessions');
    return (data['sessions'] as List? ?? [])
        .map((e) => Session.fromJson(e as Map<String, dynamic>))
        .toList();
  }

  /// 标记会话被打开（服务端记录活跃时间，用于"最近会话"排序）。失败静默。
  Future<void> touchSession(String sessionId) async {
    try {
      await postJson('/api/sessions/touch', {'sessionId': sessionId});
    } catch (_) {
      // 旧版插件无此端点：不影响打开会话
    }
  }

  // ── v2.7：任务（jobs）/ 子代理 / 目标 ──
  /// 会话任务列表（SSE session/jobs 帧已实时推送，此端点用于下拉刷新兜底）。
  Future<List<Map<String, dynamic>>> jobs(String sessionId) async {
    final data = await getJson(
      '/api/jobs?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return (data['jobs'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// 会话任务清单（v3.1.4，issue #12 姊妹需求）：读内核 todo 投影（与 PC 端「任务」面板同源）。
  /// 返回 null = 该会话未激活/旧内核无该工具 —— 调用方退回历史事件折叠，不视为错误。
  Future<List<Map<String, dynamic>>?> todos(String sessionId) async {
    final data = await getJson(
      '/api/todos?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    final list = data['todos'];
    if (list is! List) return null;
    return list.cast<Map<String, dynamic>>();
  }

  /// 取消任务。
  Future<void> jobKill(String sessionId, String jobId) async {
    await postJson('/api/jobs/kill', {'sessionId': sessionId, 'jobId': jobId});
  }

  /// 子代理列表（按父会话查询，与内核 subagent.list 契约一致）。
  Future<List<Map<String, dynamic>>> subagents(String parentSessionId) async {
    final data = await getJson(
      '/api/subagents?parentSessionId=${Uri.encodeQueryComponent(parentSessionId)}',
    );
    return (data['subagents'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// 中断子代理（内核契约：parentSessionId + childSessionId + mode=continuable）。
  Future<void> subagentInterrupt(
    String parentSessionId,
    String childSessionId,
  ) async {
    await postJson('/api/subagents/interrupt', {
      'parentSessionId': parentSessionId,
      'childSessionId': childSessionId,
    });
  }

  /// 当前目标。
  Future<Map<String, dynamic>?> goal(String sessionId) async {
    final data = await getJson(
      '/api/goal?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return data['goal'] as Map<String, dynamic>?;
  }

  /// 目标操作：create / pause / resume / complete（sessionId 必填，与内核 goal RPC 契约一致）。
  Future<void> goalAction(
    String action, {
    required String sessionId,
    String? objective,
    int? maxGoalRounds,
  }) async {
    await postJson('/api/goal', {
      'action': action,
      'sessionId': sessionId,
      'objective': ?objective,
      'maxGoalRounds': ?maxGoalRounds,
    });
  }

  /// 归档 / 恢复会话（服务端持久化）。
  Future<void> archiveSession(String sessionId, {required bool archive}) async {
    await postJson(
      archive ? '/api/sessions/archive' : '/api/sessions/unarchive',
      {'sessionId': sessionId},
    );
  }

  /// 停止（取消）会话当前运行：对齐 PC 端"停止"按钮（映射 session.cancel）。
  Future<void> stopSession(String sessionId) async {
    await postJson('/api/sessions/stop', {'sessionId': sessionId});
  }

  /// 在新对话中分支（映射内核 session.fork，atSeq 锚定切点），返回子会话 id。
  Future<String> forkSession(String sessionId, {int? atSeq}) async {
    final r = await postJson('/api/sessions/fork', {
      'sessionId': sessionId,
      'atSeq': ?atSeq,
    });
    return r['sessionId'] as String? ?? '';
  }

  /// 消息反馈（👍/👎）：直接写内核 messageFeedback 服务（与 PC 端同一份数据）。
  Future<void> putFeedback(
    String sessionId,
    String messageId,
    String rating,
  ) async {
    await postJson('/api/feedback', {
      'sessionId': sessionId,
      'messageId': messageId,
      'rating': rating,
    });
  }

  /// issue #98：为工作区外图片申请会话授权（once / session-directory）。
  ///
  /// 仅由用户显式操作调用；模型/Markdown 不自动申请。返回 `consentId/scope/expiresAt`。
  Future<Map<String, dynamic>> createWorkspaceImageConsent({
    required String sessionId,
    required String path,
    required String scope,
    Duration timeout = const Duration(seconds: 15),
  }) => postJson('/api/workspace-image/consent', {
    'sessionId': sessionId,
    'path': path,
    'scope': scope,
  }, timeout: timeout);

  /// issue #94：只读工作区图片字节（本地 Markdown `![alt](path)`）。
  ///
  /// 只由服务端 `/workspace-image` 端点读取会话 cwd 内图片；客户端不直接读文件系统。
  /// 失败抛 [ApiException]（UI 显示 alt + 可读原因）。
  Future<WorkspaceImageData> workspaceImage(
    String sessionId,
    String path, {
    String? consentId,
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final uri = _uri(
      '/api/workspace-image?sessionId=${Uri.encodeQueryComponent(sessionId)}'
      '&path=${Uri.encodeQueryComponent(path)}'
      '${consentId == null || consentId.isEmpty ? '' : '&consentId=${Uri.encodeQueryComponent(consentId)}'}',
    );
    final res = await _client
        .get(
          uri,
          headers: {
            if (token.isNotEmpty) 'x-mobile-token': token,
            if (appVersion.isNotEmpty) 'x-mobile-app-version': appVersion,
            'accept': 'image/*',
          },
        )
        .timeout(timeout);
    if (res.statusCode == 200) {
      return WorkspaceImageData(
        bytes: res.bodyBytes,
        contentType: res.headers['content-type'],
      );
    }
    Map<String, dynamic>? body;
    try {
      body = jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic>;
    } catch (_) {}
    throw ApiException(
      (body?['detail'] as String?) ??
          (body?['error'] as String?) ??
          'HTTP ${res.statusCode}',
      code: body?['error'] is String ? body!['error'] as String : null,
      status: res.statusCode,
      body: body,
    );
  }

  /// v2.8.0：斜杠命令目录（对齐 PC 端 ctx.commands）。
  /// v2.9.0 review(LOW#13)：返回 (命令列表, unavailable)——服务端 commands 服务缺失时
  /// unavailable=true，UI 应提示"命令服务不可用"而非"无可用命令"。
  Future<(List<Map<String, dynamic>>, bool)> commands(String sessionId) async {
    final data = await getJson(
      '/api/commands?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return (
      (data['commands'] as List? ?? []).cast<Map<String, dynamic>>(),
      data['unavailable'] == true,
    );
  }

  /// v2.8.0：执行斜杠命令（line 形如 "/plan 目标"）。
  /// issue #25：提交时（`_send` 判定为命令行且名字在命令目录里）与 ⊕ 菜单里的裸命令都走这里。
  /// 服务端把整条命令的上限放宽到 180s（`/compact` 要等内核跑完一次完整 LLM 摘要），客户端
  /// 必须比它更晚放弃（200s）——否则会在服务端收敛前先本地超时，把"已提交、结果未知"误报成失败。
  /// issue #90：技能目录（GET /api/skills）。
  Future<(List<Map<String, dynamic>>, bool)> skills(String sessionId) async {
    final data = await getJson(
      '/api/skills?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return (
      (data['skills'] as List? ?? []).cast<Map<String, dynamic>>(),
      data['unavailable'] == true,
    );
  }

  Future<Map<String, dynamic>?> runCommand(
    String sessionId,
    String line, {
    Duration timeout = const Duration(seconds: 200),
  }) async {
    return await postJson('/api/commands', {
      'sessionId': sessionId,
      'line': line,
    }, timeout: timeout);
  }

  Future<Map<String, dynamic>> createSession(Map<String, dynamic> body) async =>
      await postJson('/api/sessions', body);

  /// v2.7.2：排队中消息列表（对齐 PC 端 Queue Dock）。
  Future<List<Map<String, dynamic>>> queue(
    String sessionId, {
    Duration timeout = const Duration(seconds: 15),
  }) async {
    final data = await getJson(
      '/api/queue?sessionId=${Uri.encodeQueryComponent(sessionId)}',
      timeout: timeout,
    );
    return (data['queue'] as List? ?? []).cast<Map<String, dynamic>>();
  }

  /// v2.7.2：对排队中消息操作（edit / remove / steer，对齐 PC 端 session.updateQueue）。
  Future<void> updateQueueMessage(
    String sessionId,
    String itemId,
    Map<String, dynamic> action,
  ) async {
    await postJson('/api/messages', {
      'sessionId': sessionId,
      'itemId': itemId,
      'action': action,
    });
  }

  /// v3.0.0：返回 (messageId, note, configDegraded)。note=held-until-idle 表示消息被插件持存
  /// （运行中排队，任务结束才释放）——排队消息不进对话窗口，只进 dock（与 PC 端一致）。
  /// v3.1.5：configDegraded=true 表示休眠会话（seeded 降级）的模型/权限/预设折叠失败、
  /// 服务端已回退默认配置——调用方必须提示用户，否则配置被静默改写。
  Future<(String, String?, bool)> send(
    String sessionId,
    String text, {
    String mode = 'followup',
    String? requestId,
  }) async {
    // v2.7.2：mode=steer 插队发送（插到 agent 下一步执行）；默认 followup 排队
    final r = await postJson('/api/send', {
      'sessionId': sessionId,
      'text': text,
      if (mode == 'steer') 'mode': 'steer',
      'requestId': ?requestId,
    });
    return (
      r['messageId'] as String? ?? '',
      r['note'] as String?,
      r['configDegraded'] == true,
    );
  }

  /// v3.0.0 图像链路：发送文本+图片（原始文件字节 base64，与 PC 端 wire 同形；不压缩）。
  /// 返回 (accepted, note, configDegraded)；configDegraded 语义同 [send]。
  Future<(bool, String?, bool)> sendImages(
    String sessionId,
    String text,
    List<Map<String, dynamic>> images, {
    String mode = 'followup',
    String? requestId,
  }) async {
    final r = await postJson('/api/send', {
      'sessionId': sessionId,
      'text': text,
      'images': images,
      if (mode == 'steer') 'mode': 'steer',
      'requestId': ?requestId,
    }, timeout: const Duration(seconds: 90));
    return (
      r['accepted'] == true,
      r['note'] as String?,
      r['configDegraded'] == true,
    );
  }

  /// v3.0.0(热修 05)：发送回执查询——网络层错误（reset/超时）后据此判断是否已送达。
  /// 未命中返回 404 receipt-not-found（ApiException.code 同值）；命中返回 { status, result }。
  Future<Map<String, dynamic>> sendReceipt(
    String sessionId,
    String requestId, {
    Duration timeout = const Duration(seconds: 8),
  }) async {
    final data = await getJson(
      '/api/send-receipt?sessionId=${Uri.encodeQueryComponent(sessionId)}&requestId=${Uri.encodeQueryComponent(requestId)}',
      timeout: timeout,
    );
    return (data['receipt'] as Map<String, dynamic>?) ?? const {};
  }

  /// v3.0.0 图像链路：拉取图片字节（渲染用），带 LRU 缓存（64 张）。
  final Map<String, Uint8List> _imgCache = {};
  final List<String> _imgOrder = [];
  static const _imgCacheMax = 64;
  Future<Uint8List> attachmentBytes(
    String sessionId,
    String attachmentId,
  ) async {
    final key = '$sessionId/$attachmentId';
    final hit = _imgCache[key];
    if (hit != null) return hit;
    final res = await _client
        .get(
          _uri(
            '/api/attachment?sessionId=${Uri.encodeQueryComponent(sessionId)}'
            '&attachmentId=${Uri.encodeQueryComponent(attachmentId)}',
          ),
          headers: _headers,
        )
        .timeout(const Duration(seconds: 60));
    if (res.statusCode != 200) {
      throw ApiException(
        'HTTP ${res.statusCode}',
        code: 'attachment-fetch-failed',
      );
    }
    final bytes = res.bodyBytes;
    if (bytes.isEmpty) throw ApiException('empty attachment');
    _imgCache[key] = bytes;
    _imgOrder.remove(key);
    _imgOrder.add(key);
    if (_imgOrder.length > _imgCacheMax) {
      final evict = _imgOrder.removeAt(0);
      _imgCache.remove(evict);
    }
    return bytes;
  }

  /// 拉历史页。移动端默认取最近 100 条（服务端 limit 截断取尾部=最近的），
  /// 避免一次解析/渲染数百条事件导致手机卡死。
  /// 服务端返回 `hasMore`（durable cursor 分页）与 `degraded`/`historyMode`
  /// （v3.1.5 休眠会话 current-surface 降级标记：历史可能不完整）。
  Future<HistoryPage> historyPage(
    String sessionId, {
    int? after,
    int? before,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async {
    final params =
        'sessionId=${Uri.encodeQueryComponent(sessionId)}'
        '${after != null ? '&after=$after' : ''}${before != null ? '&before=$before' : ''}&limit=$limit';
    final data = await getJson('/api/history?$params', timeout: timeout);
    return HistoryPage(
      events: (data['events'] as List? ?? [])
          .whereType<Map>()
          .map((e) => ChatEvent.fromJson(Map<String, dynamic>.from(e)))
          .toList(),
      turnTails: turnTailsFromJson(data['turnTails']),
      hasMore: data['hasMore'] == true,
      // v3.1.5：休眠会话降级读取标记（current surface）——历史可能不完整
      degraded: data['degraded'] == true,
      historyMode: data['historyMode'] as String?,
    );
  }

  /// 兼容旧调用方的历史列表接口。
  Future<List<ChatEvent>> history(
    String sessionId, {
    int? after,
    int? before,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async {
    return (await historyPage(
      sessionId,
      after: after,
      before: before,
      limit: limit,
      timeout: timeout,
    )).events;
  }

  /// 拉取宿主的轮次大纲（issue #25 二期）。
  ///
  /// 三态（可用 / 该会话无大纲 / 能力缺失）与读取失败态都映射为模型返回，
  /// **不抛异常**：调用方据此退回一期"只用已加载轮次"并给出明确说明。
  /// 只有请求本身失败（网络、404、500）才在这里降级为 `readFailed`。
  Future<TurnOutline> turnOutline(
    String sessionId, {
    Duration timeout = const Duration(seconds: 20),
  }) async {
    try {
      final data = await getJson(
        '/api/turn-outline?sessionId=${Uri.encodeQueryComponent(sessionId)}',
        timeout: timeout,
      );
      return TurnOutline.fromJson(data);
    } on ApiException catch (e) {
      if (e.status == 404 || e.code == 'session-not-found') {
        return const TurnOutline.readFailed('session-not-found');
      }
      return TurnOutline.readFailed(e.code ?? 'turn-outline-read-failed');
    } on TimeoutException {
      // 客户端等待超时：必须退回一期并说明，不能让异常逃出后台 Future
      // （`_refreshTurnOutline` 用 unawaited 调用，逃出去就是未处理异步错误）。
      return const TurnOutline.readFailed('turn-outline-client-timeout');
    } on http.ClientException {
      // 断网 / 连接被重置（http 包对这类失败的统一包装）。
      return const TurnOutline.readFailed('turn-outline-offline');
    } on SocketException {
      // 少数路径直接抛 SocketException（未经过 http 包包装）。
      return const TurnOutline.readFailed('turn-outline-offline');
    }
  }

  /// 按 seq 读取一条无损事件详情。详情不可用时由调用方显示明确降级状态。
  Future<EventDetail> eventDetail(
    String sessionId,
    int seq, {
    Duration timeout = const Duration(seconds: 20),
  }) async {
    final data = await getJson(
      '/api/event-detail?sessionId=${Uri.encodeQueryComponent(sessionId)}&seq=$seq',
      timeout: timeout,
    );
    final event = data['event'];
    if (event is! Map || event['type'] is! String) {
      throw ApiException(
        'event detail unavailable',
        code: 'event-detail-unavailable',
      );
    }
    return EventDetail(
      event: Map<String, dynamic>.from(event),
      degraded: data['degraded'] == true,
      detailMode: data['detailMode'] as String?,
    );
  }

  Future<List<AppNotification>> notifications() async {
    final data = await getJson('/api/notifications');
    return (data['items'] as List? ?? [])
        .map((e) => AppNotification.fromJson(e as Map<String, dynamic>))
        .toList();
  }

  Future<void> markNotifsRead({List<String>? ids, bool all = false}) async {
    await postJson(
      '/api/notifications/read',
      all ? {'all': true} : {'ids': ids ?? []},
    );
  }

  /// 删除通知记录：指定 id 列表或全部（插件端 /notifications/delete，桌面端重启后生效）。
  Future<void> deleteNotifs({List<String>? ids, bool all = false}) async {
    await postJson(
      '/api/notifications/delete',
      all ? {'all': true} : {'ids': ids ?? []},
    );
  }

  /// 回答内核问询/审批（kind: question | approval | cancel），走与 PC 端 GUI 相同的 respond 通道。
  Future<Map<String, dynamic>> respond({
    required String kind,
    required String rpcId,
    required String sessionId,
    List<Map<String, dynamic>>? answers,
    String? approvalId,
    String? outcome,
  }) async {
    final body = <String, dynamic>{
      'kind': kind,
      'rpcId': rpcId,
      'sessionId': sessionId,
    };
    if (answers != null) body['answers'] = answers;
    if (approvalId != null) body['approvalId'] = approvalId;
    if (outcome != null) body['outcome'] = outcome;
    return await postJson('/api/respond', body);
  }

  Future<double?> balance() async {
    try {
      final data = await getJson('/api/balance');
      final infos = data['balance']?['balance_infos'] as List? ?? [];
      if (infos.isEmpty) return null;
      final total = (infos.first as Map<String, dynamic>)['total_balance'];
      return total is num
          ? total.toDouble()
          : double.tryParse(total.toString());
    } on ApiException {
      rethrow;
    }
  }

  /// 余额详情（含币种/可用标记），查询失败返回 null。
  Future<Map<String, dynamic>?> balanceInfo() async {
    try {
      // 余额是电脑端代查官方 API，链路可能慢（官方接口抖动 + 组网隧道延迟），放宽到 25 秒
      final data = await getJson(
        '/api/balance',
        timeout: const Duration(seconds: 25),
      );
      final infos = data['balance']?['balance_infos'] as List? ?? [];
      if (infos.isEmpty) return null;
      final first = infos.first as Map<String, dynamic>;
      final total = first['total_balance'];
      return {
        'total': total is num
            ? total.toDouble()
            : double.tryParse(total.toString()) ?? 0,
        'currency': first['currency'] ?? 'CNY',
        'available': first['is_available'] ?? true,
      };
    } on ApiException {
      rethrow;
    }
  }

  /// 设置页用量与额度：服务端只返回最新查询成功的来源，不返回任何凭据。
  /// [refresh] 为 true 时绕过电脑端 60 秒运行期缓存，用于详情页手动刷新。
  Future<UsageSnapshot> accountUsage({
    bool refresh = false,
    // GitHub #113：服务端 OpenCode Go 多账号整体预算 60s；客户端 90s 避免先于服务端超时。
    Duration timeout = const Duration(seconds: 90),
  }) async {
    final path = refresh
        ? '/api/account-usage?refresh=1'
        : '/api/account-usage';
    return UsageSnapshot.fromJson(await getJson(path, timeout: timeout));
  }

  /// 修改默认配置（Agent 预设 / 权限预设，作用于之后新建的会话）。
  Future<void> updateDefaults({
    String? agentPreset,
    String? permissionPreset,
  }) async {
    await postJson('/api/defaults', {
      'agentPreset': ?agentPreset,
      'permissionPreset': ?permissionPreset,
    });
  }

  /// 会话 token 用量统计（服务端聚合）+ 上下文窗口（request/context 事件，PC 圆环同源）。
  Future<Map<String, dynamic>> usage(String sessionId) async {
    final data = await getJson(
      '/api/usage?sessionId=${Uri.encodeQueryComponent(sessionId)}',
    );
    return {
      ...(data['usage'] as Map<String, dynamic>? ?? {}),
      if (data['contextWindow'] != null) 'contextWindow': data['contextWindow'],
    };
  }

  /// 当前会话上下文四量统计（只读投影；issue #158）。
  ///
  /// 四块（pressure / breakdown / tokenUsage / timing）各自独立降级：
  /// 宿主缺该块就省略字段，不返回 0 冒充。旧宿主无该端点 → 404，
  /// 由调用方按"不支持"处理（回退 /usage 的 pressureTokens）。
  Future<ContextStatsSnapshot> contextStats(String sessionId) async {
    final data = await getJson(
      '/api/context-stats?sessionId=${Uri.encodeQueryComponent(sessionId)}',
      timeout: const Duration(seconds: 10),
    );
    return ContextStatsSnapshot.fromJson(data);
  }

  /// 电脑端 DSH 设置（只读；固定白名单在宿主侧冻结）。
  ///
  /// 本方法不做任何字段筛选、不猜 schema、不补默认值；响应里没有的项就是不可见。
  /// 旧宿主没有该端点（404/405）→ `unsupported` 整页降级，不当网络失败。
  Future<HostSettingsView> hostSettings() async {
    try {
      final data = await getJson(
        '/api/host-settings',
        timeout: const Duration(seconds: 12),
      );
      return HostSettingsView.fromJson(data);
    } on ApiException catch (e) {
      if (e.status == 404 || e.status == 405) {
        return HostSettingsView.unsupported('endpoint-missing');
      }
      rethrow;
    }
  }

  /// 移动端动作注册表（插件提供）。
  Future<List<Map<String, dynamic>>> actions() async {
    final data = await getJson('/api/actions');
    return (data['actions'] as List? ?? [])
        .map((e) => e as Map<String, dynamic>)
        .toList();
  }

  /// 执行一个动作。
  Future<void> invokeAction(String id, Map<String, dynamic> args) async {
    await postJson('/api/actions/${Uri.encodeQueryComponent(id)}/invoke', {
      'args': args,
    });
  }

  /// 已注册工作区列表：[{path, title?}]。
  Future<List<Map<String, dynamic>>> workspaces() async {
    final data = await getJson('/api/workspaces');
    return (data['workspaces'] as List? ?? [])
        .map((e) => e as Map<String, dynamic>)
        .toList();
  }

  /// 目录浏览：path 为空返回盘符/根；否则返回子目录名列表（附服务端分隔符，v3.1.1；
  /// v3.1.2 增返回 files 文件列表，供文件选择器使用）。
  ///
  /// [includeHidden] 仅会话文件浏览按设置传入（`includeHidden=1`）；目录选择器
  /// 保持默认 false。旧宿主忽略该参数时不返回隐藏条目，静默降级、不报错。
  Future<DirListing> directories(
    String path, {
    bool includeHidden = false,
  }) async {
    final query = Uri(
      queryParameters: {'path': path, if (includeHidden) 'includeHidden': '1'},
    ).query;
    final data = await getJson('/api/directories?$query');
    return (
      dirs: (data['dirs'] as List? ?? []).map((e) => e.toString()).toList(),
      files: (data['files'] as List? ?? []).map((e) => e.toString()).toList(),
      sep: data['sep'] is String ? data['sep'] as String : null,
    );
  }

  /// 新建文件夹。
  Future<void> createDirectory({String? path, required String name}) async {
    await postJson('/api/directories', {'path': path, 'name': name});
  }

  String _gitQuery(String route, Map<String, String> parameters) =>
      '$route?${Uri(queryParameters: parameters).query}';

  @override
  Future<GitReadCapabilities> capabilities(String sessionId) async {
    final data = await getJson(
      _gitQuery('/api/git/capabilities', {'sessionId': sessionId}),
    );
    final value = data['git'];
    return GitReadCapabilities.fromJson(
      value is Map ? Map<String, dynamic>.from(value) : data,
    );
  }

  @override
  Future<GitRepository> repository(String sessionId) async {
    final data = await getJson(
      _gitQuery('/api/git/repository', {'sessionId': sessionId}),
    );
    final value = data['repository'];
    return GitRepository.fromJson(
      value is Map ? Map<String, dynamic>.from(value) : data,
    );
  }

  @override
  Future<List<GitBranch>> branches(
    String sessionId,
    String repositoryId,
  ) async {
    final data = await getJson(
      _gitQuery('/api/git/branches', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
      }),
    );
    return List.unmodifiable(
      (data['branches'] as List? ?? const []).whereType<Map>().map(
        (item) => GitBranch.fromJson(Map<String, dynamic>.from(item)),
      ),
    );
  }

  @override
  Future<GitGraphPage> graph(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async => GitGraphPage.fromJson(
    await getJson(
      _gitQuery('/api/git/graph', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'tips': jsonEncode(tips.map((tip) => tip.toJson()).toList()),
        'snapshotId': ?snapshotId,
        'cursor': ?cursor,
        'limit': '$limit',
      }),
      timeout: timeout,
    ),
  );

  /// task-28：POST graph（1–128 tips）。与 GET 共用 snapshotId/cursor 快照。
  @override
  Future<GitGraphPage> graphPost(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async => GitGraphPage.fromJson(
    await postJson('/api/git/graph', {
      'sessionId': sessionId,
      'repositoryId': repositoryId,
      'tips': [for (final tip in tips) tip.toJson()],
      'limit': limit,
      'snapshotId': ?snapshotId,
      'cursor': ?cursor,
    }, timeout: timeout),
  );

  /// issue #93：全部分支图（all=true，仅 POST；忽略 tips 选择集）。
  @override
  Future<GitGraphPage> graphAll(
    String sessionId,
    String repositoryId, {
    required bool all,
    String? focus,
    String? snapshotId,
    String? cursor,
    int limit = 16,
    Duration timeout = const Duration(seconds: 35),
  }) async => GitGraphPage.fromJson(
    await postJson('/api/git/graph', {
      'sessionId': sessionId,
      'repositoryId': repositoryId,
      'all': all,
      'focus': ?focus,
      'limit': limit,
      'snapshotId': ?snapshotId,
      'cursor': ?cursor,
    }, timeout: timeout),
  );

  @override
  Future<GitCommitDetails> commitDetails(
    String sessionId,
    String repositoryId,
    String oid, {
    String? filesCursor,
    int filesLimit = 100,
  }) async => GitCommitDetails.fromJson(
    await getJson(
      _gitQuery('/api/git/commit', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'oid': oid,
        'filesCursor': ?filesCursor,
        'filesLimit': '$filesLimit',
      }),
    ),
  );

  @override
  Future<GitWorktreeSnapshot> worktree(
    String sessionId,
    String repositoryId,
  ) async => GitWorktreeSnapshot.fromJson(
    await getJson(
      _gitQuery('/api/git/worktree', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
      }),
    ),
  );

  @override
  Future<GitFilePreview> preview(
    String sessionId,
    String repositoryId, {
    required String kind,
    required String path,
    String? snapshotId,
    String? oid,
  }) async => GitFilePreview.fromJson(
    await getJson(
      _gitQuery('/api/git/preview', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'kind': kind,
        'path': path,
        'snapshotId': ?snapshotId,
        'oid': ?oid,
      }),
    ),
  );

  @override
  Future<GitFileList> files(
    String sessionId,
    String repositoryId, {
    String? q,
    int limit = 200,
  }) async => GitFileList.fromJson(
    await getJson(
      _gitQuery('/api/git/files', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'q': ?(q != null && q.isNotEmpty ? q : null),
        'limit': '$limit',
      }),
    ),
  );

  @override
  Future<GitFileHistoryPage> fileHistory(
    String sessionId,
    String repositoryId, {
    required String path,
    String? cursor,
    int limit = 20,
  }) async => GitFileHistoryPage.fromJson(
    await getJson(
      _gitQuery('/api/git/file-history', {
        'sessionId': sessionId,
        'repositoryId': repositoryId,
        'path': path,
        'cursor': ?cursor,
        'limit': '$limit',
      }),
      timeout: const Duration(seconds: 40),
    ),
  );

  Future<Map<String, dynamic>?> diagnostics() async {
    try {
      return await getJson('/api/diagnostics');
    } catch (_) {
      return null;
    }
  }

  // ── 语音输入（云端/本地识别共用宿主 API；手机永不持有 Key） ──
  /// `GET /api/voice/catalog`：权威能力/上限/准备状态（每次现取，不缓存）。
  ///
  /// 失败（旧宿主没有端点 / 无 speech 服务）时返回 fail-closed 的
  /// [VoiceCapabilities]（`supported:false`），调用方据此诚实降级，不静默换方式。
  Future<VoiceCapabilities> voiceCatalog() async {
    try {
      // 失败日志由 _noteVoiceCatalogFailure 按状态变化去重，不再每次请求都记录。
      final d = await getJson('/api/voice/catalog', logFailure: false);
      final caps = VoiceCapabilities.fromJson(d);
      if (caps.supported) {
        _clearVoiceCatalogFailure();
      } else {
        _noteVoiceCatalogFailure(caps.reason);
      }
      return caps;
    } on ApiException catch (e) {
      // 鉴权失败必须冒泡（否则会被误当成"宿主没语音服务"）；其余按 fail-closed 处理。
      if (e.status == 401) rethrow;
      final code = e.code ?? 'voice-unavailable';
      _noteVoiceCatalogFailure(code);
      return VoiceCapabilities(reason: code);
    } catch (_) {
      _noteVoiceCatalogFailure('voice-unavailable');
      return const VoiceCapabilities(reason: 'voice-unavailable');
    }
  }

  /// 同一 catalog 失败只在状态变化时记一条日志；重复失败只计数（避免刷屏）。
  void _noteVoiceCatalogFailure(String code) {
    if (_voiceCatalogFailure == code) {
      voiceCatalogRepeatDebugCount += 1;
      AppLog.instance.log('GET /api/voice/catalog 仍不可用: $code');
      return;
    }
    _voiceCatalogFailure = code;
    voiceCatalogWarnCount += 1;
    AppLog.instance.log('GET /api/voice/catalog 失败: $code');
  }

  /// 恢复可用：只在确实从失败态切换时记一条日志。
  void _clearVoiceCatalogFailure() {
    if (_voiceCatalogFailure.isEmpty) return;
    final previous = _voiceCatalogFailure;
    _voiceCatalogFailure = '';
    AppLog.instance.log('GET /api/voice/catalog 已恢复（之前: $previous）');
  }

  /// `POST /api/voice/prepare`：**用户确认后**才调用（join-or-start，宿主拥有准备）。
  Future<Map<String, dynamic>> voicePrepare(String providerId) =>
      postJson('/api/voice/prepare', {'providerId': providerId});

  /// `POST /api/voice/prepare/cancel`：显式取消准备（轮询停止 ≠ 取消）。
  Future<Map<String, dynamic>> voicePrepareCancel(String providerId) =>
      postJson('/api/voice/prepare/cancel', {'providerId': providerId});

  /// `POST /api/voice/diagnostics`：把一条**已白名单化**的失败摘要交给宿主日志。
  /// 只读、best-effort：调用方只在能力位为真时调用，并吞掉所有异常。
  Future<void> voiceDiagnosticReport(Map<String, dynamic> body) async {
    await postJson(
      '/api/voice/diagnostics',
      body,
      timeout: const Duration(seconds: 8),
    );
  }

  /// `POST /api/voice/transcribe`：一次请求 = 一次调用（云端按秒计费，重试再次计费）。
  ///
  /// 只传 `providerId` + 规范 WAV base64；语言由宿主默认 `auto` 决定。
  /// 失败抛 [ApiException]（`code` 是宿主稳定码，不含音频/Key/上游原文）。
  Future<VoiceTranscript> voiceTranscribe({
    required String providerId,
    required String audioBase64,
    Duration timeout = const Duration(seconds: 180),
  }) async {
    final d = await postJson('/api/voice/transcribe', {
      'providerId': providerId,
      'audioBase64': audioBase64,
    }, timeout: timeout);
    return VoiceTranscript(
      text: d['text']?.toString() ?? '',
      audioSeconds: (d['audioSeconds'] is num)
          ? (d['audioSeconds'] as num).toDouble()
          : 0,
      inferenceSeconds: (d['inferenceSeconds'] is num)
          ? (d['inferenceSeconds'] as num).toDouble()
          : 0,
    );
  }

  /// SSE 全量帧流（session/event + agent/status + hello），不做会话过滤。
  /// 帧格式与网页端一致：{type: "hello"|"session/event"|"agent/status", ...}。
  /// 解析：StringBuffer 累积，每 chunk 处理全部完整帧，剩余部分保留。
  /// （旧实现 while 循环内不更新缓冲区，收到 ≥2 帧后同一帧无限处理 → 死循环）
  /// SSE 保活回调：收到服务器心跳（`: ping` 注释行）或任何数据帧时触发。
  /// 用于连接存活性看门狗（网络静默丢包时 TCP 不会立刻报错，靠心跳超时强制重连）。
  void Function()? onSseKeepalive;

  Stream<Map<String, dynamic>> eventsRaw() {
    // v3.3.4（issue #126 真机）：SSE 必须用**独立 http.Client**，并在取消/错误/完成时
    // 关闭它。共享 `_client` 的 keep-alive 连接在 `bodySub.cancel()` 后仍可能留在
    // 连接池里，服务端看到的 TCP 不关闭；多次重连后 `mobileOnline` 涨到 maxConnections，
    // 之后所有新连接 503 `too-many-connections`（实测 16/16）。
    final client = http.Client();
    var clientClosed = false;
    void closeClient() {
      if (clientClosed) return;
      clientClosed = true;
      try {
        client.close();
      } catch (_) {
        // 已经关闭
      }
    }

    // v2.7.2 review(FS3)：onCancel 必须取消底层响应流订阅，否则订阅取消后
    // await-for 消费循环仍读 socket → 每条 SSE 长连接在 App 存活期间永不释放
    StreamSubscription<dynamic>? bodySub;
    // v2.9.0 review(M6)：连接窗口期（超时看门狗已触发/订阅已取消）内晚到的响应
    // 也必须立即取消——旧实现 .then 挂在 timeout 包装链上，超时后 response 无人消费，
    // 跨重连会累积半开 socket
    var timedOut = false;
    // v3.1.5 修复：`controller.isClosed` **判不出"订阅已取消"** —— Dart SDK 里流控制器
    // 的 `_STATE_CANCELED(2)` 与 `_STATE_CLOSED(4)` 是两回事，`isClosed` 只查 closed 位，
    // 取消后仍为 false，且取消后的 `add()` 不抛错（帧被静默丢弃）。窗口期内 `onCancel`
    // 跑得比这行早，`bodySub` 还是 null 什么都不做，于是晚到的响应会挂上一条**没人再取消**
    // 的响应流 → 每条泄漏连接的 TCP 都是活的（服务端靠 res.on("close") 清理，永不触发），
    // 累积到服务端 maxConnections 后手机直接 503 连不上（症状：必须把 App 划掉重开）。
    // 显式标志位补上这一位。
    var cancelled = false;
    final controller = StreamController<Map<String, dynamic>>(
      onCancel: () {
        cancelled = true;
        bodySub?.cancel();
        closeClient();
      },
    );
    final req = http.Request('GET', _uri('/api/events'))
      ..followRedirects = false;
    req.headers.addAll(_headers);
    // 连接超时：地址不可达但"黑洞"（不拒绝也不响应，如组网 IP 在手机端隧道关闭时）会让
    // send() 永久挂起，旧版因此卡死在 connecting 状态、看门狗与地址轮换全部失效。
    // 8 秒足够（正常服务器毫秒级回响应），失败越快轮换越快。
    final timeoutWatchdog = Timer(const Duration(seconds: 8), () {
      timedOut = true;
      closeClient();
      if (!controller.isClosed) {
        controller.addError(ApiException('SSE 连接超时'));
        controller.close();
      }
    });
    client
        .send(req)
        .then((res) {
          if (timedOut || cancelled || controller.isClosed) {
            // 晚到的响应/已取消：立即消费并释放，不留半开 socket
            res.stream.listen((_) {}).cancel();
            closeClient();
            return;
          }
          if (res.statusCode != 200) {
            // 503/401 等：必须把 body 读完并关闭独立 client，否则服务端连接的 close
            // 事件可能迟迟不触发；这是 16 条连接泄漏的另一条路径。
            res.stream.listen((_) {}).cancel();
            closeClient();
            if (!controller.isClosed) {
              controller.addError(ApiException('SSE HTTP ${res.statusCode}'));
              controller.close();
            }
            return;
          }
          final stream = res.stream.transform(utf8.decoder);
          final buf = StringBuffer();
          bodySub = stream.listen(
            (chunk) {
              buf.write(chunk);
              var s = buf.toString();
              var idx = s.indexOf('\n\n');
              while (idx >= 0) {
                final frame = s.substring(0, idx);
                s = s.substring(idx + 2);
                idx = s.indexOf('\n\n');
                if (frame.startsWith('data: ')) {
                  onSseKeepalive?.call();
                  try {
                    controller.add(
                      jsonDecode(frame.substring(6)) as Map<String, dynamic>,
                    );
                  } catch (_) {
                    /* 忽略坏帧 */
                  }
                } else if (frame.trim() == ': ping') {
                  onSseKeepalive?.call();
                }
              }
              buf
                ..clear()
                ..write(s);
            },
            onDone: () {
              closeClient();
              if (!controller.isClosed) controller.close();
            },
            onError: (e) {
              closeClient();
              if (!controller.isClosed) controller.addError(e);
            },
            cancelOnError: true,
          );
        })
        .catchError((e) {
          closeClient();
          if (!controller.isClosed) {
            controller.addError(e);
            controller.close();
          }
        })
        .whenComplete(() {
          timeoutWatchdog.cancel();
        });
    return controller.stream;
  }
}
