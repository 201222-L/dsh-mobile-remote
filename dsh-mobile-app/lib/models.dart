// DSH Mobile App — 手机远程操作 DeepSeek Harness
// 数据模型
import 'tool_cards.dart';
import 'turn_tail.dart';

class Session {
  final String id;
  final String? title;
  final String? cwd;
  final int createdAt;
  final bool archived;
  final int? lastActivity;

  /// 最新消息时间（ADR 0013）：会话内最近一条用户/助手可见对话消息的时间。
  /// 是会话列表的排序依据；打开会话、查看历史或工具活动都不会改变它。
  /// 旧插件不返回该字段时为 null，排序回退 [lastActivity]。
  final int? lastMessageAt;

  /// 内核会话来源标记，子代理会话为 `subagent`；其余会话不返回。
  /// 判定子代理会话只认该字段——[parentSession] 不得用于此判定。
  final String? origin;

  /// 派生来源会话 id。用户主动 fork 的会话只有它而没有 [origin]，
  /// 因此按它过滤会误伤用户的 fork。当前仅为将来"折叠到父会话"预留。
  final String? parentSession;

  /// issue #124/#133：该会话下**递归**运行中的子代理数（服务端聚合提示，0 也下发）。
  /// 旧宿主/旧插件不返回该字段时为 null；客户端优先 SSE 帧，再它，最后本地树兜底。
  final int? subagentsRunning;

  Session({
    required this.id,
    this.title,
    this.cwd,
    required this.createdAt,
    this.archived = false,
    this.lastActivity,
    this.lastMessageAt,
    this.origin,
    this.parentSession,
    this.subagentsRunning,
  });
  factory Session.fromJson(Map<String, dynamic> j) => Session(
    id: j['id'] as String,
    title: j['title'] as String?,
    cwd: j['cwd'] as String?,
    createdAt: (j['createdAt'] as num?)?.toInt() ?? 0,
    archived: j['archived'] as bool? ?? false,
    lastActivity: (j['lastActivity'] as num?)?.toInt(),
    lastMessageAt: (j['lastMessageAt'] as num?)?.toInt(),
    origin: j['origin'] as String?,
    parentSession: j['parentSession'] as String?,
    subagentsRunning: (j['subagentsRunning'] as num?)?.toInt(),
  );
  Map<String, dynamic> toJson() => {
    'id': id,
    'title': title,
    'cwd': cwd,
    'createdAt': createdAt,
    'archived': archived,
    'lastActivity': lastActivity,
    'lastMessageAt': lastMessageAt,
    'origin': origin,
    'parentSession': parentSession,
    'subagentsRunning': subagentsRunning,
  };
  String get label =>
      (title != null && title!.trim().isNotEmpty) ? title! : '新会话';

  /// 复制并覆盖部分字段。
  ///
  /// v3.1.6（issue #14）：乐观更新（归档/恢复）此前手工重建 Session、只复制旧字段，
  /// 会把新增的 [lastMessageAt] / [origin] / [parentSession] 丢掉——排序键瞬间回退、
  /// 显示时间与位置矛盾。改用本方法后，新增字段不会再被漏掉。
  Session copyWith({
    String? title,
    String? cwd,
    int? createdAt,
    bool? archived,
    int? lastActivity,
    int? lastMessageAt,
    String? origin,
    String? parentSession,
    int? subagentsRunning,
    /// issue #133：显式清空瞬态子代理计数（copyWith(null) 无法清掉可空字段）。
    bool clearSubagentsRunning = false,
  }) => Session(
    id: id,
    title: title ?? this.title,
    cwd: cwd ?? this.cwd,
    createdAt: createdAt ?? this.createdAt,
    archived: archived ?? this.archived,
    lastActivity: lastActivity ?? this.lastActivity,
    lastMessageAt: lastMessageAt ?? this.lastMessageAt,
    origin: origin ?? this.origin,
    parentSession: parentSession ?? this.parentSession,
    subagentsRunning: clearSubagentsRunning
        ? null
        : (subagentsRunning ?? this.subagentsRunning),
  );

  /// 排序键（ADR 0013）：最新消息时间 → 最近活跃时间 → 创建时间。
  /// 后两级只为旧插件降级保留。
  int get sortKey => lastMessageAt ?? lastActivity ?? createdAt;

  /// 是否子代理会话：只认内核 `origin === 'subagent'`（ADR 0013）。
  /// fork 出的会话带 parentSession 但没有 origin，必须正常显示。
  bool get isSubagent => origin == 'subagent';
}

class ReasoningEffort {
  final String id;
  final String name;
  final String? description;

  const ReasoningEffort({
    required this.id,
    required this.name,
    this.description,
  });

  factory ReasoningEffort.fromJson(Map<String, dynamic> j) => ReasoningEffort(
    id: j['id'] as String,
    name: j['name'] as String? ?? j['id'] as String,
    description: j['description'] as String?,
  );
}

class ModelReasoning {
  final List<ReasoningEffort> efforts;
  final String? defaultEffort;

  const ModelReasoning({required this.efforts, this.defaultEffort});

  factory ModelReasoning.fromJson(Map<String, dynamic> j) => ModelReasoning(
    efforts: (j['efforts'] as List? ?? [])
        .map((e) => ReasoningEffort.fromJson(e as Map<String, dynamic>))
        .toList(),
    defaultEffort: j['defaultEffort'] as String?,
  );
}

class CatalogModel {
  final String provider;
  final String id;
  final String name;
  final String? description;
  final int? contextWindow;
  // v3.0.0 图像链路：模型是否支持图片输入（inputModalities 标注）
  final bool imageSupported;
  final ModelReasoning? reasoning;
  CatalogModel({
    required this.provider,
    required this.id,
    required this.name,
    this.description,
    this.contextWindow,
    this.imageSupported = false,
    this.reasoning,
  });
  factory CatalogModel.fromJson(Map<String, dynamic> j) => CatalogModel(
    provider: j['provider'] as String,
    id: j['id'] as String,
    name: j['name'] as String? ?? j['id'] as String,
    description: j['description'] as String?,
    contextWindow: (j['contextWindow'] as num?)?.toInt(),
    imageSupported: j['imageSupported'] == true,
    reasoning: j['reasoning'] is Map<String, dynamic>
        ? ModelReasoning.fromJson(j['reasoning'] as Map<String, dynamic>)
        : null,
  );
}

class AgentPreset {
  final String id;
  final String name;
  final String description;
  AgentPreset({
    required this.id,
    required this.name,
    required this.description,
  });
  factory AgentPreset.fromJson(Map<String, dynamic> j) => AgentPreset(
    id: j['id'] as String,
    name: j['name'] as String? ?? j['id'] as String,
    description: j['description'] as String? ?? '',
  );
}

class PermissionPreset {
  final String id;
  final String name;
  final String description;
  PermissionPreset({
    required this.id,
    required this.name,
    required this.description,
  });
  factory PermissionPreset.fromJson(Map<String, dynamic> j) => PermissionPreset(
    id: j['id'] as String,
    name: j['name'] as String? ?? j['id'] as String,
    description: j['description'] as String? ?? '',
  );
}

class Catalog {
  final List<CatalogModel> models;
  final List<PermissionPreset> permissionPresets;
  final List<AgentPreset> agentPresets;
  final Map<String, dynamic> defaults;
  final String rechargeUrl;
  final List<ProviderInfo> providers; // v2.6：提供商元信息（分组显示名 / dormant 状态）
  // v3.0.0 图像链路：图片限额（内核 imageLimits 同源数字，PC 端上限提示同款）
  final Map<String, dynamic> imageLimits;
  Catalog({
    required this.models,
    required this.permissionPresets,
    required this.agentPresets,
    required this.defaults,
    required this.rechargeUrl,
    required this.providers,
    this.imageLimits = const {},
  });
  factory Catalog.fromJson(Map<String, dynamic> j) => Catalog(
    models: (j['models'] as List? ?? [])
        .map((e) => CatalogModel.fromJson(e as Map<String, dynamic>))
        .toList(),
    permissionPresets: (j['permissionPresets'] as List? ?? [])
        .map((e) => PermissionPreset.fromJson(e as Map<String, dynamic>))
        .toList(),
    agentPresets: (j['agentPresets'] as List? ?? [])
        .map((e) => AgentPreset.fromJson(e as Map<String, dynamic>))
        .toList(),
    defaults: (j['defaults'] as Map<String, dynamic>?) ?? {},
    rechargeUrl:
        j['rechargeUrl'] as String? ?? 'https://platform.deepseek.com/top_up',
    providers: (j['providers'] as List? ?? [])
        .map((e) => ProviderInfo.fromJson(e as Map<String, dynamic>))
        .toList(),
    imageLimits: (j['imageLimits'] as Map<String, dynamic>?) ?? const {},
  );
}

/// v2.6：提供商元信息（与 PC 端模型目录同源）。
class ProviderInfo {
  final String id;
  final String name;
  final bool dormant; // true = 可配置但未激活（未配置端点/密钥）
  const ProviderInfo({
    required this.id,
    required this.name,
    required this.dormant,
  });
  factory ProviderInfo.fromJson(Map<String, dynamic> j) => ProviderInfo(
    id: j['id'] as String? ?? 'deepseek-official',
    name: j['name'] as String? ?? (j['id'] as String? ?? 'deepseek-official'),
    dormant: j['dormant'] == true,
  );
}

String? _text(dynamic value) {
  if (value is String) return value;
  if (value is num || value is bool) return value.toString();
  return null;
}

/// 设置页“用量与额度”快照。余额与配额来源彼此独立，不做跨来源求和。
class UsageSnapshot {
  final DateTime? fetchedAt;
  final List<UsageSource> sources;
  final int failedCount;

  const UsageSnapshot({
    this.fetchedAt,
    this.sources = const [],
    this.failedCount = 0,
  });

  factory UsageSnapshot.fromJson(Map<String, dynamic> j) {
    final rawSources = j['sources'];
    final rawFailed = j['failedCount'];
    return UsageSnapshot(
      fetchedAt: _dateOf(j['fetchedAt']),
      sources: rawSources is List
          ? rawSources
                .whereType<Map>()
                .map((e) => UsageSource.fromJson(Map<String, dynamic>.from(e)))
                .toList()
          : const [],
      failedCount: rawFailed is num
          ? rawFailed.toInt()
          : int.tryParse('$rawFailed') ?? 0,
    );
  }

  UsageSource? sourceOf(String id) {
    for (final source in sources) {
      if (source.id == id) return source;
    }
    return null;
  }

  static DateTime? _dateOf(dynamic value) =>
      value is String ? DateTime.tryParse(value) : null;
}

class UsageSource {
  final String id;
  final String title;
  final String kind; // balance | quota
  final String? amount;
  final String? currency;
  final bool available;
  final List<UsageWindow> windows;
  final UsageAccount? account;
  final UsageCredits? credits;
  final UsageIndividualLimit? individualLimit;
  final List<UsageSourceAccount> accounts;

  const UsageSource({
    required this.id,
    required this.title,
    required this.kind,
    this.amount,
    this.currency,
    this.available = true,
    this.windows = const [],
    this.account,
    this.credits,
    this.individualLimit,
    this.accounts = const [],
  });

  factory UsageSource.fromJson(Map<String, dynamic> j) {
    final rawWindows = j['windows'];
    final rawAccount = j['account'];
    final rawCredits = j['credits'];
    final rawLimit = j['individualLimit'];
    final rawAccounts = j['accounts'];
    final id = _text(j['id']) ?? '';
    return UsageSource(
      id: id,
      title: _text(j['title']) ?? id,
      kind: _text(j['kind']) ?? 'quota',
      amount: _text(j['amount']),
      currency: _text(j['currency']),
      available: j['available'] is bool ? j['available'] as bool : true,
      windows: rawWindows is List
          ? rawWindows
                .whereType<Map>()
                .map((e) => UsageWindow.fromJson(Map<String, dynamic>.from(e)))
                .toList()
          : const [],
      account: rawAccount is Map
          ? UsageAccount.fromJson(Map<String, dynamic>.from(rawAccount))
          : null,
      credits: rawCredits is Map
          ? UsageCredits.fromJson(Map<String, dynamic>.from(rawCredits))
          : null,
      individualLimit: rawLimit is Map
          ? UsageIndividualLimit.fromJson(Map<String, dynamic>.from(rawLimit))
          : null,
      accounts: rawAccounts is List
          ? rawAccounts
                .whereType<Map>()
                .map(
                  (e) => UsageSourceAccount.fromJson(
                    Map<String, dynamic>.from(e),
                  ),
                )
                .toList()
          : const [],
    );
  }

  double? get amountNumber => amount == null ? null : double.tryParse(amount!);
}

class UsageWindow {
  final String window;
  final double remainingPercent;
  final DateTime? resetAt;
  final bool limited;

  const UsageWindow({
    required this.window,
    required this.remainingPercent,
    this.resetAt,
    this.limited = false,
  });

  factory UsageWindow.fromJson(Map<String, dynamic> j) => UsageWindow(
    window: _text(j['window']) ?? '',
    remainingPercent: j['remainingPercent'] is num
        ? (j['remainingPercent'] as num).toDouble()
        : 0,
    resetAt: j['resetAt'] is String
        ? DateTime.tryParse(j['resetAt'] as String)
        : null,
    limited: j['limited'] is bool ? j['limited'] as bool : false,
  );
}

class UsageAccount {
  final String? displayName;
  final String? maskedEmail;
  const UsageAccount({this.displayName, this.maskedEmail});

  factory UsageAccount.fromJson(Map<String, dynamic> j) => UsageAccount(
    displayName: _text(j['displayName']),
    maskedEmail: _text(j['maskedEmail']),
  );
}

/// GitHub #113：多账号来源的账号投影（只读；凭据/ref/token 永不下发）。
///
/// 成功账号带与顶层同构的配额字段；失败/占位账号带稳定 `failure` 码且不带配额字段。
class UsageSourceAccount {
  final String id;
  final String label;
  final String? maskedEmail;
  final bool active;
  final bool available;
  /// GitHub #113：电脑端停用的账号（dsh-opencode-go 0.7.3 `enabled:false` 投影）；仅 JSON true 生效。
  final bool disabled;
  final String? failure;
  final List<UsageWindow> windows;
  final UsageCredits? credits;
  final UsageIndividualLimit? individualLimit;

  const UsageSourceAccount({
    required this.id,
    required this.label,
    this.maskedEmail,
    this.active = false,
    this.available = true,
    this.disabled = false,
    this.failure,
    this.windows = const [],
    this.credits,
    this.individualLimit,
  });

  factory UsageSourceAccount.fromJson(Map<String, dynamic> j) {
    final rawFailure = _text(j['failure']);
    final failure = rawFailure == null || rawFailure.trim().isEmpty
        ? null
        : rawFailure.trim();
    final rawEmail = _text(j['maskedEmail']);
    final rawWindows = j['windows'];
    final rawCredits = j['credits'];
    final rawLimit = j['individualLimit'];
    return UsageSourceAccount(
      id: _text(j['id']) ?? '',
      label: _text(j['label']) ?? '',
      maskedEmail: rawEmail == null || rawEmail.trim().isEmpty
          ? null
          : rawEmail.trim(),
      active: j['active'] == true,
      available: j['available'] is bool
          ? j['available'] as bool
          : failure == null,
      disabled: j['disabled'] == true,
      failure: failure,
      windows: rawWindows is List
          ? rawWindows
                .whereType<Map>()
                .map((e) => UsageWindow.fromJson(Map<String, dynamic>.from(e)))
                .toList()
          : const [],
      credits: rawCredits is Map
          ? UsageCredits.fromJson(Map<String, dynamic>.from(rawCredits))
          : null,
      individualLimit: rawLimit is Map
          ? UsageIndividualLimit.fromJson(Map<String, dynamic>.from(rawLimit))
          : null,
    );
  }
}

class UsageCredits {
  final bool unlimited;
  final String? balance;
  const UsageCredits({required this.unlimited, this.balance});

  factory UsageCredits.fromJson(Map<String, dynamic> j) => UsageCredits(
    unlimited: j['unlimited'] == true,
    balance: _text(j['balance']),
  );
}

class UsageIndividualLimit {
  final String limit;
  final String used;
  final String remaining;
  final double remainingPercent;
  const UsageIndividualLimit({
    required this.limit,
    required this.used,
    required this.remaining,
    required this.remainingPercent,
  });

  factory UsageIndividualLimit.fromJson(Map<String, dynamic> j) =>
      UsageIndividualLimit(
        limit: _text(j['limit']) ?? '',
        used: _text(j['used']) ?? '',
        remaining: _text(j['remaining']) ?? '',
        remainingPercent: j['remainingPercent'] is num
            ? (j['remainingPercent'] as num).toDouble()
            : 0,
      );
}

/// 新建会话专用模型草稿；不读取或修改当前聊天会话的配置。
class NewSessionModelDraft {
  CatalogModel? model;
  String? reasoningEffort;
  bool needsModelReselection = false;
  bool needsEffortReselection = false;

  void selectModel(CatalogModel? next) {
    if (!needsModelReselection && !needsEffortReselection && model?.provider == next?.provider && model?.id == next?.id) return;
    model = next;
    reasoningEffort = null;
    needsModelReselection = false;
    needsEffortReselection = false;
  }

  void selectEffort(String? effort) {
    if (model == null) throw StateError('请先选择模型');
    if (effort != null &&
        !(model!.reasoning?.efforts.any((e) => e.id == effort) ?? false)) {
      throw ArgumentError.value(
        effort,
        'effort',
        '当前模型不支持该推理强度',
      );
    }
    reasoningEffort = effort;
    needsEffortReselection = false;
  }

  /// 强制刷新目录后换用最新模型能力，不保留已失效的推理强度。
  void reconcile(Catalog catalog) {
    final previous = model;
    if (previous == null) return;
    model = catalog.models.where((candidate) => candidate.provider == previous.provider && candidate.id == previous.id).firstOrNull;
    needsModelReselection = model == null;
    if (model == null) {
      reasoningEffort = null;
      needsEffortReselection = false;
    } else if (reasoningEffort != null && !(model!.reasoning?.efforts.any((e) => e.id == reasoningEffort) ?? false)) {
      reasoningEffort = null;
      needsEffortReselection = true;
    }
  }

  Map<String, dynamic> get createFields {
    if (needsModelReselection) throw StateError('原选模型已不可用，请重新选择模型');
    if (needsEffortReselection) throw StateError('原选强度已不可用，请重新选择或明确使用模型默认');
    return model == null
        ? <String, dynamic>{}
        : <String, dynamic>{
            'provider': model!.provider,
            'model': model!.id,
            if (reasoningEffort != null) 'reasoningEffort': reasoningEffort,
          };
  }
}

class SessionConfig {
  final String? model;
  final String? provider; // v2.6：当前模型所属提供商
  final String? reasoningEffort;
  final String? permissionPreset;
  final String? agentPreset;

  /// v3.4：智能体团队（Team）模式；宿主不支持时为 null（隐藏开关，不渲染假开关）。
  final SessionTeamMode? teamMode;
  SessionConfig({
    this.model,
    this.provider,
    this.reasoningEffort,
    this.permissionPreset,
    this.agentPreset,
    this.teamMode,
  });
  factory SessionConfig.fromJson(Map<String, dynamic> j) => SessionConfig(
    model: j['model'] as String?,
    provider: j['provider'] as String?,
    reasoningEffort: j['reasoningEffort'] as String?,
    permissionPreset: j['permissionPreset'] as String?,
    agentPreset: j['agentPreset'] as String?,
    teamMode: j['teamMode'] is Map
        ? SessionTeamMode.fromJson(
            (j['teamMode'] as Map).cast<String, dynamic>(),
          )
        : null,
  );
}

/// v3.4（对齐 PC 端模型菜单）：根会话的「智能体团队」选择与共享任务板规模。
///
/// 来源是插件 `/m/api/session-config` 的 `config.teamMode`：活会话读内核
/// `agentTeam` 投影，休眠会话由插件折叠 `team/mode` 事件得出。
class SessionTeamMode {
  /// 根会话当前是否启用 Team。
  final bool enabled;

  /// 任务板上未删除的任务数（只用于副标题，不参与判据）。
  final int tasks;

  /// 投影报告的持久化失败原因（有值时任务板可能停在最后一个有效状态）。
  final String? failure;

  /// `projection` / `event` / `task-board`，仅用于诊断。
  final String source;

  const SessionTeamMode({
    required this.enabled,
    this.tasks = 0,
    this.failure,
    this.source = '',
  });

  factory SessionTeamMode.fromJson(Map<String, dynamic> j) => SessionTeamMode(
    enabled: j['enabled'] == true,
    tasks: j['tasks'] is int ? j['tasks'] as int : 0,
    failure: j['failure'] is String && (j['failure'] as String).isNotEmpty
        ? j['failure'] as String
        : null,
    source: j['source'] is String ? j['source'] as String : '',
  );
}

class AppNotification {
  final String id;
  final String kind;
  final String sessionId;
  final String title;
  final String detail;
  final int time;
  final bool unread;
  AppNotification({
    required this.id,
    required this.kind,
    required this.sessionId,
    required this.title,
    required this.detail,
    required this.time,
    required this.unread,
  });
  factory AppNotification.fromJson(Map<String, dynamic> j) => AppNotification(
    id: j['id'] as String,
    kind: j['kind'] as String,
    sessionId: j['sessionId'] as String,
    title: j['title'] as String? ?? '',
    detail: j['detail'] as String? ?? '',
    time: (j['time'] as num?)?.toInt() ?? 0,
    unread: j['unread'] as bool? ?? false,
  );
}

// 消息流事件（服务端摘要格式）。新增 detail 元数据后，旧插件/旧 App 仍可互相忽略未知字段。
/// issue #99：compaction surface 投影操作 union（与 DSH 真实落盘一致）。
///
/// - 字符串 `"append"`（真实常见）→ [op] append，无 start/end；
/// - 对象 `{op:"replace"|"append", startSeq?, endSeq?}`；replace 必须带 start/end，
///   append 可省略（若出现则必须成对且有序）。
/// 只有对象 replace 触发 shadow；append 的 [ChatEvent.sourceEventSeqs] 仍保留。
class SurfaceOp {
  final String op;
  final int? startSeq;
  final int? endSeq;

  const SurfaceOp({required this.op, this.startSeq, this.endSeq});

  bool get isReplace => op == 'replace';

  static SurfaceOp? fromJson(Object? value) {
    if (value is String) {
      return value == 'append' ? const SurfaceOp(op: 'append') : null;
    }
    if (value is! Map) return null;
    final op = value['op'];
    if (op != 'replace' && op != 'append') return null;
    final rawStart = value['startSeq'];
    final rawEnd = value['endSeq'];
    if (op == 'replace') {
      if (rawStart is! int || rawEnd is! int) return null;
      if (rawStart < 0 || rawEnd < 0 || rawStart > rawEnd) return null;
      return SurfaceOp(op: op, startSeq: rawStart, endSeq: rawEnd);
    }
    // append：start/end 可整体省略；显式 null 不等于省略（与服务端同输入拒绝）。
    final hasStart = value.containsKey('startSeq');
    final hasEnd = value.containsKey('endSeq');
    if (!hasStart && !hasEnd) {
      return const SurfaceOp(op: 'append');
    }
    if (!hasStart || !hasEnd) return null;
    if (rawStart is! int || rawEnd is! int) return null;
    if (rawStart < 0 || rawEnd < 0 || rawStart > rawEnd) return null;
    return SurfaceOp(op: op, startSeq: rawStart, endSeq: rawEnd);
  }
}

class ChatEvent {
  final int? seq;
  final String type;
  final Map<String, dynamic>? data;
  // v2.7.2 review(M1)：事件所属会话（store 广播时附加）——叠层聊天页各收各的
  final String? sessionId;
  final bool detailAvailable;

  /// 详情正文长度提示（服务端 `detail.textChars`，仅 assistant/message 提供）：
  /// 与摘要同 `blocksToText` 口径的**未截断**正文长度，供“是否真有正文增量”判定。
  final int? detailTextChars;

  /// 事件时间戳（Unix 毫秒，服务端摘要顶层 `time`，issue #52 / ADR 0027 §2）。
  /// 旧插件不下发时为 null——**不得**用本地接收时间推算耗时。
  final int? time;

  /// 轮末信号（issue #53 / §6.20）：仅 `turn/end` 摘要的 `data.tail` 携带；
  /// `turnTails` 的历史增量由 [HistoryPage.turnTails] 提供。缺省 = 旧插件/该轮无产出物。
  final TurnTail? tail;

  /// issue #54（M3 Batch 1）：`tool/call` 的结构化摘要；旧插件/未知工具为 null。
  final ToolCallSummary? callSummary;

  /// issue #54：`tool/result` 的结构化摘要（退出码/信号/匹配数）；解析不到为 null。
  final ToolResultSummary? resultSummary;

  /// issue #99：compaction surface 投影元数据。旧插件/普通事件为 null/空。
  ///
  /// `surfaceOp.op == 'replace'` 表示本事件替换 [sourceEventSeqs] 对应的旧事件，
  /// 不是新的工具调用；App 必须按替换/遮蔽处理，避免多出历史工具卡。
  final SurfaceOp? surfaceOp;
  final List<int> sourceEventSeqs;

  bool get isSurfaceReplace =>
      surfaceOp?.op == 'replace' && sourceEventSeqs.isNotEmpty;

  /// 替换事件的原始锚点 seq（用于把工具卡留在旧位置）；无 source 时退回自身 seq。
  int? get surfaceAnchorSeq {
    if (!isSurfaceReplace) return seq;
    final anchor = sourceEventSeqs.reduce((a, b) => a < b ? a : b);
    return anchor;
  }

  ChatEvent({
    this.seq,
    required this.type,
    this.data,
    this.sessionId,
    this.detailAvailable = false,
    this.detailTextChars,
    this.time,
    this.tail,
    this.callSummary,
    this.resultSummary,
    this.surfaceOp,
    this.sourceEventSeqs = const [],
  });
  factory ChatEvent.fromJson(Map<String, dynamic> j) {
    final detail = j['detail'];
    final d = detail is Map ? detail : const <String, dynamic>{};
    // issue #99 复审 P2：surfaceOp/sourceEventSeqs 必须**原子解析**——以原始键是否
    // 存在区分缺失/显式 null；任一字段非法则整个 envelope 丢弃，不能保留一半。
    final hasSurfaceOp = j.containsKey('surfaceOp');
    final hasSources = j.containsKey('sourceEventSeqs');
    SurfaceOp? surfaceOp;
    var sourceEventSeqs = const <int>[];
    var envelopeValid = true;
    if (hasSurfaceOp) {
      surfaceOp = SurfaceOp.fromJson(j['surfaceOp']);
      if (surfaceOp == null) envelopeValid = false;
    }
    if (envelopeValid && hasSources) {
      final parsed = _surfaceSourceSeqsStrict(j['sourceEventSeqs'], j['seq']);
      if (parsed == null) {
        envelopeValid = false;
      } else {
        sourceEventSeqs = parsed;
      }
    }
    if (!envelopeValid) {
      surfaceOp = null;
      sourceEventSeqs = const <int>[];
    }
    return ChatEvent(
      seq: (j['seq'] as num?)?.toInt(),
      type: j['type'] as String? ?? 'unknown',
      data: j['data'] is Map
          ? Map<String, dynamic>.from(j['data'] as Map)
          : null,
      detailAvailable: d['available'] == true,
      detailTextChars: (d['textChars'] as num?)?.toInt(),
      time: (j['time'] as num?)?.toInt(),
      tail: TurnTail.fromJson(
        j['data'] is Map ? (j['data'] as Map)['tail'] : null,
      ),
      callSummary: j['type'] == 'tool/call' && j['data'] is Map
          ? ToolCallSummary.fromJson((j['data'] as Map)['summary'])
          : null,
      resultSummary: j['type'] == 'tool/result' && j['data'] is Map
          ? ToolResultSummary.fromJson((j['data'] as Map)['summary'])
          : null,
      surfaceOp: surfaceOp,
      sourceEventSeqs: sourceEventSeqs,
    );
  }
}

/// issue #99 复审 P2：source seq 只接受非负整数且严格小于当前事件 seq；
/// 返回 null 表示**非法**（调用方据此丢弃整个 envelope）；合法返回去重正序列表。
List<int>? _surfaceSourceSeqsStrict(Object? value, Object? currentSeq) {
  if (value is! List || value.isEmpty || value.length > 64) return null;
  if (currentSeq is! int || currentSeq < 0) return null;
  final unique = <int>[];
  final seen = <int>{};
  for (final item in value) {
    if (item is! int || item < 0 || item >= currentSeq) return null;
    if (seen.add(item)) unique.add(item);
  }
  if (unique.isEmpty) return null;
  unique.sort();
  return List.unmodifiable(unique);
}

/// 历史页结果：事件列表 + 服务端降级读取标记（v3.1.5，休眠会话 current-surface）
/// + durable cursor 分页标记（PR #24）。
/// `degraded=true` 表示时间线只含可恢复的表面、更早 log-only 历史不可用；
/// `hasMore=true` 表示按 seq 连续读取仍有缺口，可继续补齐。
class HistoryPage {
  const HistoryPage({
    required this.events,
    this.degraded = false,
    this.historyMode,
    this.hasMore = false,
    this.turnTails = const <int, TurnTail>{},
  });

  final List<ChatEvent> events;
  final bool degraded;
  final String? historyMode;
  final bool hasMore;

  /// issue #53 / §6.20：`turnTails` 增量（轮号 → 产出物信号）。
  final Map<int, TurnTail> turnTails;
}

/// 单个 Visible event 的按需详情及其读取来源。
class EventDetail {
  final Map<String, dynamic> event;
  final bool degraded;
  final String? detailMode;
  const EventDetail({
    required this.event,
    this.degraded = false,
    this.detailMode,
  });
}

class TimelineCapabilities {
  final int version;
  final bool live;
  final bool history;
  final bool detail;
  final bool unknownEvents;
  final bool callCorrelation;
  const TimelineCapabilities({
    this.version = 0,
    this.live = false,
    this.history = false,
    this.detail = false,
    this.unknownEvents = false,
    this.callCorrelation = false,
  });
  factory TimelineCapabilities.fromJson(Map<String, dynamic>? j) {
    final m = j ?? const <String, dynamic>{};
    return TimelineCapabilities(
      version: (m['version'] as num?)?.toInt() ?? 0,
      live: m['live'] == true,
      history: m['history'] == true,
      detail: m['detail'] == true,
      unknownEvents: m['unknownEvents'] == true,
      callCorrelation: m['callCorrelation'] == true,
    );
  }
}

/// issue #25 二期：轮次大纲能力声明（`/bootstrap` 与 SSE hello 的 `capabilities.turnOutline`）。
///
/// App **先读声明再决定是否渲染未加载刻度**——不按宿主版本自行推断；宿主没挂该投影时
/// 服务端显式回 `supported: false`，App 退回一期"只用已加载轮次"。
class TurnOutlineCapabilities {
  final int version;
  final bool supported;

  /// 未加载轮次可跳转（App 以短淡刻度区分）。
  final bool unloaded;

  /// 超限时服务端会按体积截断并显式标记。
  final bool truncated;

  const TurnOutlineCapabilities({
    this.version = 0,
    this.supported = false,
    this.unloaded = false,
    this.truncated = false,
  });

  factory TurnOutlineCapabilities.fromJson(Map<String, dynamic>? j) {
    final m = j ?? const <String, dynamic>{};
    return TurnOutlineCapabilities(
      version: (m['version'] as num?)?.toInt() ?? 0,
      supported: m['supported'] == true,
      unloaded: m['unloaded'] == true,
      truncated: m['truncated'] == true,
    );
  }
}

/// issue #53（§6.20）：轮末产出物能力位（`/bootstrap` 与 SSE hello 的
/// `capabilities.turnTail`）。旧插件不下发 → [available] 为 false，App 隐藏两卡与展示模式设置。
class TurnTailCapabilities {
  final int version;
  final bool presented;
  final bool changed;
  final bool changesDiff;

  const TurnTailCapabilities({
    this.version = 0,
    this.presented = false,
    this.changed = false,
    this.changesDiff = false,
  });

  /// 服务端明确下发了该能力位（新插件）；旧插件三项皆假。
  bool get available => version > 0 && presented;

  factory TurnTailCapabilities.fromJson(Map<String, dynamic>? j) {
    final m = j ?? const <String, dynamic>{};
    return TurnTailCapabilities(
      version: (m['version'] as num?)?.toInt() ?? 0,
      presented: m['presented'] == true,
      changed: m['changed'] == true,
      changesDiff: m['changesDiff'] == true,
    );
  }
}

/// issue #54（M3）：工具卡能力位（`/bootstrap` 与 SSE hello 的 `capabilities.toolCards`）。
///
/// 只有声明在 [tools] 里的工具才渲染专用卡；旧插件不下发 → [available] 为 false，
/// App 全部回退现有通用卡（不按宿主/App 版本推断）。
class ToolCardsCapabilities {
  final int version;
  final Set<String> tools;

  /// issue #68（M3 Batch 2-C）：PTC 子调用树能力版本（`toolCards.ptc.version`）。
  /// 旧插件不下发 → 0；App 只在 `ptcAvailable` 时把 PTC 子调用合入根工具卡。
  final int ptcVersion;

  const ToolCardsCapabilities({
    this.version = 0,
    this.tools = const <String>{},
    this.ptcVersion = 0,
  });

  bool get available => version > 0 && tools.isNotEmpty;

  /// issue #68：PTC 子调用树是否可用（与服务端 `ptc: { version: 1 }` 对齐；只增不改）。
  bool get ptcAvailable => ptcVersion >= 1;

  bool supports(String? tool) => tool != null && tools.contains(tool);

  factory ToolCardsCapabilities.fromJson(Map<String, dynamic>? j) {
    final m = j ?? const <String, dynamic>{};
    final raw = m['tools'];
    final ptc = m['ptc'];
    return ToolCardsCapabilities(
      version: (m['version'] as num?)?.toInt() ?? 0,
      tools: raw is List ? raw.whereType<String>().toSet() : const <String>{},
      ptcVersion: ptc is Map ? ((ptc['version'] as num?)?.toInt() ?? 0) : 0,
    );
  }
}

/// 宿主待办（提问/审批）等待上限能力位
/// （`/bootstrap` 与 SSE `hello` 的 `capabilities.hold`，宿主自本版本起下发）。
///
/// 语义（`docs/03-api.md` §3.1）：
/// - [onlineMs]：手机在线时的 fail-close 上限（毫秒，跟随宿主 `pendingTimeoutMs`）；
/// - [offlineMs]：离线等待上限；**`0` = 无时间上限**，不是「立即取消」；
/// - [offlineNoTimeout]：宿主显式声明离线不按时间取消；为 `true` 时 App **不得**
///   展示「离线 N 分钟后取消」类倒计时/提示；
/// - [offlineTakeover]：离线时手机侧是否仍创建待办条目（`false` = 离线交桌面 GUI）。
///
/// 容错（要求）：整项缺失/不是对象 → [tryParse] 返回 null，行为等价
/// 旧宿主；单项缺失或类型错 → 该字段为 null（三态：`null` = 宿主没声明，
/// `false` = 宿主明确声明否），且不影响其它能力位解析。绝不可把 `offlineMs: 0`
/// 解释成立即取消。
class HoldCapabilities {
  final int? version;
  final int? onlineMs;
  final int? offlineMs;
  final bool? offlineNoTimeout;
  final bool? offlineTakeover;

  const HoldCapabilities({
    this.version,
    this.onlineMs,
    this.offlineMs,
    this.offlineNoTimeout,
    this.offlineTakeover,
  });

  /// 宿主确实下发了可解析的 `hold`（版本 ≥1）；旧宿主 / 空对象为 false。
  bool get available => version != null && version! >= 1;

  /// 非负有限毫秒数；其它类型/负数/NaN/Infinity → null（不猜测单位或默认值）。
  static int? _msOf(Object? v) =>
      v is num && v.isFinite && v >= 0 ? v.toInt() : null;

  /// 解析 `capabilities.hold`；整项缺失/类型错 → null（旧宿主等价行为）。
  static HoldCapabilities? tryParse(Object? raw) {
    if (raw is! Map) return null;
    final version = raw['version'];
    final noTimeout = raw['offlineNoTimeout'];
    final takeover = raw['offlineTakeover'];
    return HoldCapabilities(
      version: version is num && version.isFinite ? version.toInt() : null,
      onlineMs: _msOf(raw['onlineMs']),
      offlineMs: _msOf(raw['offlineMs']),
      offlineNoTimeout: noTimeout is bool ? noTimeout : null,
      offlineTakeover: takeover is bool ? takeover : null,
    );
  }
}

// ── 内核问询/审批弹窗（question/requested · approval/requested，与 PC 端同一通道） ──

class AskOption {
  final String label;
  final String? description;
  AskOption({required this.label, this.description});
  factory AskOption.fromJson(Map<String, dynamic> j) => AskOption(
    label: j['label'] as String? ?? '',
    description: j['description'] as String?,
  );
}

class AskQuestion {
  final String id;
  final String question;
  final String? header;
  final String? detail;
  final List<AskOption> options;
  final bool multiSelect;
  final Map<String, dynamic>?
  intent; // { kind: 'plan-review', approve: 'label' }
  AskQuestion({
    required this.id,
    required this.question,
    this.header,
    this.detail,
    this.options = const [],
    this.multiSelect = false,
    this.intent,
  });
  factory AskQuestion.fromJson(Map<String, dynamic> j) => AskQuestion(
    id: j['id'] as String? ?? '',
    question: j['question'] as String? ?? '',
    header: j['header'] as String?,
    detail: j['detail'] as String?,
    options: (j['options'] as List? ?? [])
        .map((o) => AskOption.fromJson(o as Map<String, dynamic>))
        .toList(),
    multiSelect: j['multiSelect'] == true,
    intent: j['intent'] as Map<String, dynamic>?,
  );
}

/// question/requested 帧整体：rpcId 用于应答回写。
class QuestionRequest {
  final String rpcId;
  final String sessionId;
  final List<AskQuestion> questions;
  QuestionRequest({
    required this.rpcId,
    required this.sessionId,
    required this.questions,
  });
}

/// approval/requested 帧整体：工具权限审批。
class ApprovalRequest {
  final String rpcId;
  final String sessionId;
  final String approvalId;
  final String toolName;
  final String? callId;
  final String? reason;
  ApprovalRequest({
    required this.rpcId,
    required this.sessionId,
    required this.approvalId,
    required this.toolName,
    this.callId,
    this.reason,
  });
}
