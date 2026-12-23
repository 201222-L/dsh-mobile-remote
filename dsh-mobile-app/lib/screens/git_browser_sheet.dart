import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../git_browser_controller.dart';
import '../git_file_history_controller.dart';
import '../git_graph_logic.dart';
import '../git_graph_presentation.dart';
import '../git_models.dart';
import '../l10n.dart';
import '../store.dart';
import '../theme.dart';
import '../widgets/git_file_history_body.dart';
import '../widgets/git_file_viewer.dart';
import '../widgets/git_logo.dart';
import 'session_files_screen.dart';
import 'sheets.dart';

/// Full-screen, read-only Git browser route.
class GitBrowserSheet extends StatefulWidget {
  const GitBrowserSheet({
    super.key,
    required this.controller,
    required this.scrollController,
    this.tabs = const ['branches', 'graph', 'worktree'],
    this.initialFileHistoryPath,
    this.store,
    this.fileBrowserPicker,
  });

  final GitBrowserController controller;
  final ScrollController scrollController;
  final List<String> tabs;

  /// 应用状态（会话工作目录等）：文件历史的「选择文件」需要它打开会话文件浏览器。
  final AppStore? store;

  /// 测试注入的浏览器选择器：返回选中的文件绝对路径（null = 取消）。
  ///
  /// 生产默认用 [SessionFilesScreen]（selectionMode）实现；注入后不创建路由，
  /// 便于 widget 测试验证“选择后回到原历史视图”。
  final Future<String?> Function(BuildContext context, String sessionId)?
  fileBrowserPicker;

  /// 打开即深链到该文件的提交历史（issue #42）。
  ///
  /// 若 history tab 已启用则切到该 tab；否则显示无 TabBar 的独立历史视图，
  /// 返回时恢复进入前的视图（从会话文件页进入时直接返回原页面）。
  final String? initialFileHistoryPath;

  @override
  State<GitBrowserSheet> createState() => _GitBrowserSheetState();
}

enum _View { tab, commit, preview, history }

/// 图行固定高度：标签全部单行展示，行高不再随标签数量变化。
const double kGitGraphRowHeight = 86;

class _GitBrowserSheetState extends State<GitBrowserSheet>
    with TickerProviderStateMixin {
  _View _view = _View.tab;
  bool _temporaryGraph = false;

  /// 预览返回目标：worktree 预览→tab，提交详情文件→commit，历史行→历史 surface。
  _View _previewReturnView = _View.tab;
  String _previewKind = 'unstaged';
  String _previewPath = '';
  String? _previewOid;
  bool _choosingBranches = false;
  // issue #86/#126：触顶三档内联选择（筛选面板本身是 sheet，禁止再叠一层 sheet）。
  bool _showInlineLimit = false;
  GitBranch? _pendingCapBranch;
  String _graphQuery = '';
  bool _legacyLimitNoticeDone = false;
  String? _openingOid;

  /// 文件提交历史：tab 与独立历史视图共用同一个 controller/body。
  GitFileHistoryController? _history;
  String? _historySessionId;
  String? _historyRepositoryId;
  String? _pendingHistoryPath;
  bool _historyLinkHandled = false;
  int _lastTabIndex = 0;
  late final TabController _tabs;
  final ScrollController _branchScroll = ScrollController();
  final ScrollController _worktreeScroll = ScrollController();
  final ScrollController _commitScroll = ScrollController();
  final ScrollController _horizontal = ScrollController();
  Timer? _freshnessTimer;
  bool _defaultGraphRequested = false;
  bool _allGraphAutoRequested = false;

  /// 图行标签缓存：标签只在图数据变化时计算/测量一次（TextPainter 是 O(标签数)）。
  final Map<String, List<GitGraphLabel>> _rowLabels = {};
  List<String> _labelOids = const [];
  double _labelLineWidth = 0;
  String? _labelSnapshot;
  String? _labelTips;
  TextStyle? _labelStyle;
  TextScaler? _labelTextScaler;
  GraphLayout? _layout;
  // issue #102：可见行动态左边距（debounce 100ms + 150ms 平滑）。
  int _visibleLaneCount = 0;
  String? _laneSnapshotId;
  Timer? _laneDebounce;
  bool _horizontalClampScheduled = false;
  String? _focusScrolledSnapshotId;
  // issue #93：prev 页前插后的滚动锚定（保持当前可见 commit 不跳）。
  String? _pendingPrependAnchorOid;
  double? _pendingPrependAnchorOffset;
  // issue #100：focus 首屏稳定前禁止预取；只有真实用户拖到顶部才请求/应用 prev。
  bool _graphFocusSettled = false;
  String? _graphFocusSettledSnapshotId;
  double _graphRowHeight = kGitGraphRowHeight;
  bool _graphAtTopIntent = false;
  bool _graphPrefetchingPrev = false;
  String? _layoutSnapshot;
  String? _layoutTips;
  List<String> _laidOutOids = const [];

  GraphLayout _graphLayout(GitBrowserState state) {
    // issue #93：all 模式没有选择集，图/标签按全部分支 tips 计算 lane。
    final tipBranches = widget.controller.graphAllMode
        ? state.branches
        : state.selectedBranches;
    final tips = tipBranches
        .map((branch) => '${branch.name}\u0000${branch.oid}')
        .join('\u0001');
    final commits = state.commits;
    final append =
        _layout != null &&
        _layoutSnapshot == state.snapshotId &&
        _layoutTips == tips &&
        commits.length >= _laidOutOids.length &&
        List.generate(
          _laidOutOids.length,
          (index) => commits[index].oid == _laidOutOids[index],
        ).every((same) => same);
    _syncGraphLabels(state, rebuild: !append);
    if (!append) {
      _layout = layoutGraph(commits, tipBranches);
    } else if (commits.length > _laidOutOids.length) {
      final tail = layoutGraph(
        commits.sublist(_laidOutOids.length),
        tipBranches,
        state: _layout!.continuation,
      );
      _layout = GraphLayout(
        List.unmodifiable([..._layout!.rows, ...tail.rows]),
        tail.laneCount,
        tail.continuation,
      );
    }
    _layoutSnapshot = state.snapshotId;
    _layoutTips = tips;
    _laidOutOids = [for (final commit in commits) commit.oid];
    return _layout!;
  }

  /// 依据图数据增量刷新标签缓存（[rebuild] 为 true 时整体重算）。
  ///
  /// 排序/归一/去重全部由 [gitGraphLabels] 统一处理；这里只做缓存与宽度测量：
  /// 每行标签共用图的横向滚动轴，需要提前知道"最宽一行"才能确定滚动范围。
  void _syncGraphLabels(GitBrowserState state, {required bool rebuild}) {
    final style = Theme.of(context).textTheme.labelSmall;
    final textScaler = MediaQuery.textScalerOf(context);
    final tips = (widget.controller.graphAllMode
            ? state.branches
            : state.selectedBranches)
        .map((branch) => '${branch.name}\u0000${branch.oid}')
        .join('\u0001');
    // 字号或系统文字缩放变化都会改变标签宽度，必须重算横向滚动范围。
    if (style != _labelStyle || textScaler != _labelTextScaler) {
      _labelStyle = style;
      _labelTextScaler = textScaler;
      rebuild = true;
    }
    if (rebuild ||
        state.snapshotId != _labelSnapshot ||
        tips != _labelTips ||
        _labelOids.length > state.commits.length) {
      _rowLabels.clear();
      _labelOids = const [];
      _labelLineWidth = 0;
      _labelSnapshot = state.snapshotId;
      _labelTips = tips;
    }
    if (_labelOids.length == state.commits.length) return;
    for (final commit in state.commits.skip(_labelOids.length)) {
      final labels = gitGraphLabels(commit.resolvedDecoration);
      _rowLabels[commit.oid] = labels;
      final width = _measureLabelLine(labels, style, textScaler);
      if (width > _labelLineWidth) _labelLineWidth = width;
    }
    _labelOids = [for (final commit in state.commits) commit.oid];
  }

  /// 一行全部标签的像素宽度（pill 内边距 6*2 + 右边距 5 + 边框 1*2）。
  ///
  /// 宽度宁大勿小：这里算出的滚动范围要保证全部标签单行、不被裁切。
  double _measureLabelLine(
    List<GitGraphLabel> labels,
    TextStyle? style,
    TextScaler textScaler,
  ) {
    var width = 0.0;
    for (final label in labels) {
      final painter = TextPainter(
        text: TextSpan(text: label.text, style: style),
        maxLines: 1,
        textDirection: TextDirection.ltr,
        textScaler: textScaler,
      )..layout();
      width += painter.width + 19;
    }
    return width;
  }

  List<String> get _tabIds => widget.tabs.isEmpty
      ? const ['branches', 'graph', 'worktree']
      : widget.tabs;

  String get _activeTab => _temporaryGraph ? 'graph' : _tabIds[_tabs.index];

  int get _graphTabIndex => _tabIds.indexOf('graph');

  @override
  void initState() {
    super.initState();
    // issue #86：上限来自全局设置；打开面板即生效（控制器可能由调用方按默认档构造）。
    _syncLimitFromStore();
    _tabs = TabController(length: _tabIds.length, vsync: this);
    _lastTabIndex = _tabs.index;
    _tabs.addListener(_onTabControllerChanged);
    _pendingHistoryPath = widget.initialFileHistoryPath;
    widget.scrollController.addListener(_onGraphScroll);
    _commitScroll.addListener(_onCommitScroll);
    widget.controller.addListener(_onState);
    _freshnessTimer = Timer.periodic(const Duration(seconds: 30), (_) {
      widget.controller.checkWorktreeFreshness();
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _maybeHandleHistoryDeepLink();
      _maybeOpenDefaultGraph();
      if (mounted && _tabIds.first == 'worktree') {
        widget.controller.loadWorktree();
      }
    });
  }

  @override
  void didUpdateWidget(GitBrowserSheet oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.scrollController != widget.scrollController) {
      oldWidget.scrollController.removeListener(_onGraphScroll);
      widget.scrollController.addListener(_onGraphScroll);
    }
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_onState);
      widget.controller.addListener(_onState);
      _syncLimitFromStore();
      _layout = null;
      _laidOutOids = const [];
      _history?.dispose();
      _history = null;
      _historySessionId = null;
      _historyRepositoryId = null;
    }
  }

  @override
  void dispose() {
    _freshnessTimer?.cancel();
    widget.scrollController.removeListener(_onGraphScroll);
    _commitScroll.removeListener(_onCommitScroll);
    widget.controller.removeListener(_onState);
    _tabs.removeListener(_onTabControllerChanged);
    _tabs.dispose();
    _history?.dispose();
    _branchScroll.dispose();
    _worktreeScroll.dispose();
    _commitScroll.dispose();
    _horizontal.dispose();
    super.dispose();
  }

  void _onState() {
    if (!mounted) return;
    final state = widget.controller.state;
    if (_activeTab == 'worktree' &&
        state.repository != null &&
        state.worktree == null &&
        !state.loadingWorktree &&
        state.worktreeError == null) {
      widget.controller.loadWorktree();
    }
    setState(() {});
    _maybeHandleLegacyLimit();
    _maybeHandleHistoryDeepLink();
    _maybeOpenDefaultGraph();
    // A short first page may not generate a scroll event at all.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _onScroll(
        widget.controller.state.commit != null && _view == _View.commit
            ? _commitScroll
            : widget.scrollController,
      );
    });
  }

  void _onTabControllerChanged() {
    // TabController 在切换动画期间会多次通知；只在 index 真正变化时重建。
    if (!mounted || _tabs.index == _lastTabIndex) return;
    _lastTabIndex = _tabs.index;
    setState(() {});
  }

  void _onGraphScroll() {
    _onScroll(widget.scrollController);
    _scheduleLaneUpdateFromScroll();
  }

  void _scheduleLaneUpdateFromScroll() {
    final layout = _layout;
    if (layout == null) return;
    _scheduleVisibleLaneUpdate(
      layout,
      _graphRowHeight,
      widget.controller.state.snapshotId,
    );
  }
  void _onCommitScroll() => _onScroll(_commitScroll);

  void _onScroll(ScrollController source) {
    if (!mounted || !source.hasClients) return;
    final state = widget.controller.state;
    if (state.stale || state.loading || state.error != null) return;
    if ((_view == _View.tab && _activeTab == 'graph' || _temporaryGraph) &&
        identical(source, widget.scrollController) &&
        _graphFocusSettled &&
        state.graphNextCursor != null &&
        !state.loadingGraphPage &&
        !state.graphPageTimedOut &&
        source.position.extentAfter <= 240) {
      widget.controller.loadNextGraphPage();
    } else if (_view == _View.commit &&
        identical(source, _commitScroll) &&
        state.commit?.filesNextCursor != null &&
        !state.loadingFilesPage &&
        source.position.extentAfter <= 240) {
      widget.controller.loadNextFilesPage();
    }
  }

  void _maybeOpenDefaultGraph() {
    if (!mounted || _defaultGraphRequested || _activeTab != 'graph') return;
    // 带文件历史深链打开时不要抢先打开默认分支图；深链处理完后
    // 用户再切到图谱 tab 仍应正常打开默认分支。
    if (_pendingHistoryPath != null && !_historyLinkHandled) return;
    if (_view == _View.history || _activeTab == 'fileHistory') return;
    final state = widget.controller.state;
    if (state.loading ||
        state.loadingGraph ||
        state.repository == null ||
        state.snapshotId != null ||
        state.capabilities?.available != true) {
      return;
    }
    if (widget.controller.graphAllMode) {
      // issue #93：全部分支模式不需要选择集；首屏直接 all=true + focus 当前分支。
      if (_allGraphAutoRequested) return;
      _allGraphAutoRequested = true;
      _defaultGraphRequested = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _allGraphAutoRequested = false;
        if (mounted) widget.controller.openAllGraph();
      });
      return;
    }
    if (state.selectedBranches.isEmpty) return;
    _defaultGraphRequested = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) widget.controller.openBranch(state.selectedBranches.first);
    });
  }

  void _selectTab(int index) {
    if (index < 0 || index >= _tabIds.length) return;
    setState(() => _temporaryGraph = false);
    final id = _tabIds[index];
    if (id == 'graph') _maybeOpenDefaultGraph();
    if (id == 'worktree') {
      if (widget.controller.state.worktree == null) {
        widget.controller.loadWorktree();
      } else if (!widget.controller.state.worktreeStale) {
        widget.controller.checkWorktreeFreshness();
      }
    }
  }

  void _showGraph(GitBranch branch) {
    setState(() {
      _view = _View.tab;
      _temporaryGraph = _graphTabIndex < 0;
      _choosingBranches = false;
      _graphQuery = '';
      if (_graphTabIndex >= 0) _tabs.animateTo(_graphTabIndex);
    });
    _defaultGraphRequested = true;
    if (widget.controller.graphAllMode) {
      widget.controller.openAllGraph(focus: branch.name);
    } else {
      widget.controller.openBranch(branch);
    }
  }

  Future<void> _showCommit(String oid) async {
    setState(() => _openingOid = oid);
    await widget.controller.openCommit(oid);
    if (!mounted || _openingOid != oid) return;
    setState(() {
      _openingOid = null;
      if (widget.controller.state.commit?.oid == oid) _view = _View.commit;
    });
  }

  Future<void> _showPreview({
    required String kind,
    required String path,
    String? oid,
    required _View returnTo,
  }) async {
    setState(() {
      _previewReturnView = returnTo;
      _previewKind = kind;
      _previewPath = path;
      _previewOid = oid;
      _view = _View.preview;
    });
    await widget.controller.openPreview(kind: kind, path: path, oid: oid);
  }

  bool _historyEnabled(GitBrowserState state) =>
      state.capabilities?.fileHistory == true &&
      state.repository != null &&
      state.sessionId != null;

  GitFileHistoryController _ensureHistoryController(GitBrowserState state) {
    final sessionId = state.sessionId!;
    final repositoryId = state.repository!.repositoryId;
    final existing = _history;
    if (existing != null &&
        _historySessionId == sessionId &&
        _historyRepositoryId == repositoryId) {
      return existing;
    }
    existing?.dispose();
    final created = GitFileHistoryController(
      api: widget.controller.readApi,
      sessionId: sessionId,
      repositoryId: repositoryId,
      repositoryEmpty: state.repository?.empty == true,
    );
    _history = created;
    _historySessionId = sessionId;
    _historyRepositoryId = repositoryId;
    return created;
  }

  /// 打开即深链（来自会话文件页，或构造参数 [GitBrowserSheet.initialFileHistoryPath]）。
  void _maybeHandleHistoryDeepLink() {
    final path = _pendingHistoryPath;
    if (path == null || _historyLinkHandled) return;
    final state = widget.controller.state;
    if (state.loading || state.repository == null) return;
    _historyLinkHandled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _openFileHistory(path);
    });
  }

  /// 深链到某文件的提交历史：已启用 history tab 则切 tab，否则显示独立历史视图。
  ///
  /// 独立历史视图的返回键直接退出 Git 浏览器（不恢复进入前的预览/提交详情），
  /// 避免“历史 → 预览 → 历史”的循环；tab 模式返回键在 tab 根退出。
  void _openFileHistory(String path) {
    final state = widget.controller.state;
    if (!_historyEnabled(state)) {
      // 查看器入口在能力缺失时隐藏，因此这里只可能是初始深链：仍进入历史
      // 视图，由 body 显示不可用提示，而不是静默丢掉深链。
      setState(() => _view = _View.history);
      return;
    }
    final history = _ensureHistoryController(state);
    unawaited(history.selectFile(path));
    final tabIndex = _tabIds.indexOf('fileHistory');
    if (tabIndex >= 0) {
      // 设计决策（US11）：history tab 已启用时深链切换过去，不叠加独立历史视图。
      // 返回键行为与手动切到该 tab 一致——在 tab 根退出 Git 浏览器。
      setState(() {
        _temporaryGraph = false;
        _view = _View.tab;
      });
      _tabs.animateTo(tabIndex);
      return;
    }
    if (_view == _View.preview) widget.controller.closePreview();
    setState(() => _view = _View.history);
  }

  /// 历史行点按：直接打开该文件在此提交上的 diff（不经过通用提交详情）。
  Future<void> _openHistoryEntryDiff(String oid) async {
    final path = _history?.selectedPath;
    if (path == null || path.isEmpty) return;
    final returnTo = _view == _View.history ? _View.history : _View.tab;
    await _showPreview(
      kind: 'commit',
      path: path,
      oid: oid,
      returnTo: returnTo,
    );
  }

  /// 文件历史的主「选择文件」入口：打开会话文件浏览器选中文件后，回到本历史
  /// 视图直接加载该文件的历史（不叠加第二个 GitBrowserSheet）。
  Future<void> _browseFilesForHistory() async {
    final sessionId = widget.controller.state.sessionId;
    final history = _history;
    if (history == null || sessionId == null) return;
    final picker = widget.fileBrowserPicker;
    final path = picker != null
        ? await picker(context, sessionId)
        : await _pushSessionFileBrowser(sessionId, history);
    if (!mounted) return;
    final selected = path?.trim() ?? '';
    if (selected.isEmpty) return;
    await history.selectFile(selected);
  }

  Future<String?> _pushSessionFileBrowser(
    String sessionId,
    GitFileHistoryController history,
  ) async {
    final store = widget.store;
    if (store == null) return null;
    return Navigator.of(context).push<String?>(
      MaterialPageRoute<String?>(
        builder: (_) => SessionFilesScreen(
          store: store,
          sessionId: sessionId,
          gitReadApi: history.api,
          selectionMode: true,
        ),
      ),
    );
  }

  /// 文件查看器顶部的「提交历史」入口（capability 缺失时隐藏）。
  List<Widget> _historyActions(GitBrowserState state, String path) {
    if (state.capabilities?.fileHistory != true || state.repository == null) {
      return const [];
    }
    return [
      IconButton(
        key: const Key('git-file-history'),
        tooltip: L10n.t('提交历史', 'Commit history'),
        icon: const Icon(Icons.history),
        onPressed: () => _openFileHistory(path),
      ),
    ];
  }

  /// tab 与独立历史视图共用的 body。
  Widget _historySurface(GitBrowserState state) {
    if (state.repository == null) {
      return const Center(child: CircularProgressIndicator());
    }
    if (!_historyEnabled(state)) {
      return _MessageState(
        message: L10n.t(
          '此宿主不支持文件提交历史',
          'File history is not supported by this host',
        ),
        onRetry: _refresh,
      );
    }
    final history = _ensureHistoryController(state);
    final canBrowse =
        widget.store != null || widget.fileBrowserPicker != null;
    return GitFileHistoryBody(
      controller: history,
      onOpenCommitDiff: _openHistoryEntryDiff,
      onBrowseFiles: canBrowse ? _browseFilesForHistory : null,
    );
  }

  void _back() {
    if (_view == _View.history) {
      // 独立历史视图：返回直接退出 Git 浏览器到调用方（不恢复预览/提交详情），
      // 这样重复“历史 → diff → 历史”也不会形成导航回环。
      Navigator.of(context).pop();
    } else if (_view == _View.preview) {
      widget.controller.closePreview();
      setState(() => _view = _previewReturnView);
    } else if (_view == _View.commit) {
      setState(() => _view = _View.tab);
    } else if (_temporaryGraph) {
      setState(() => _temporaryGraph = false);
    } else {
      Navigator.of(context).pop();
    }
  }

  Future<void> _refresh() async {
    if (_view == _View.history ||
        (_view == _View.tab && _activeTab == 'fileHistory')) {
      await _history?.refresh();
      return;
    }
    final activeTab = _activeTab;
    final worktreePreview = _view == _View.preview && _previewKind != 'commit';
    if (activeTab == 'worktree' || worktreePreview) {
      final reloadingPreview = worktreePreview;
      await widget.controller.loadWorktree(refresh: true);
      if (reloadingPreview &&
          mounted &&
          !widget.controller.state.worktreeStale) {
        await widget.controller.openPreview(
          kind: _previewKind,
          path: _previewPath,
        );
      }
    } else {
      // issue #95：刷新后重新允许默认图请求；all 模式必须重新 openAllGraph(focus 当前分支)，
      // 不能因 _defaultGraphRequested 常驻而停留在旧/空选择集。
      _defaultGraphRequested = false;
      _allGraphAutoRequested = false;
      await widget.controller.refresh();
      if (mounted &&
          widget.controller.graphAllMode &&
          (_activeTab == 'graph' || _temporaryGraph)) {
        await widget.controller.openAllGraph(
          focus: widget.controller.state.repository?.currentBranch,
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = widget.controller.state;
    final baseView = _view == _View.tab && !_temporaryGraph;
    return PopScope(
      canPop: baseView,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && mounted) _back();
      },
      child: Scaffold(
        appBar: AppBar(
          leading: IconButton(
            tooltip: _view == _View.tab && !_temporaryGraph
                ? L10n.t('返回聊天', 'Back to chat')
                : L10n.t('返回', 'Back'),
            onPressed: _back,
            icon: const Icon(Icons.arrow_back),
          ),
          titleSpacing: 0,
          title: Row(
            children: [
              const GitLogo(size: 23),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  _view == _View.preview
                      ? (state.preview?.path ?? L10n.t('文件预览', 'File preview'))
                      : _view == _View.commit
                      ? L10n.t('提交详情', 'Commit details')
                      : _view == _View.history
                      ? L10n.t('文件历史', 'File history')
                      : _temporaryGraph
                      ? L10n.t('分支图', 'Branch graph')
                      : state.repository?.name ?? 'Git',
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          actions: [
            IconButton(
              tooltip: L10n.t('刷新', 'Refresh'),
              onPressed: state.loading || state.loadingWorktree
                  ? null
                  : _refresh,
              icon: const Icon(Icons.refresh),
            ),
          ],
          bottom: baseView
              ? TabBar(
                  controller: _tabs,
                  onTap: _selectTab,
                  tabs: [for (final id in _tabIds) Tab(text: _tabLabel(id))],
                )
              : null,
        ),
        body: Column(
          children: [
            if (state.stale && (_activeTab == 'graph' || _view == _View.commit))
              MaterialBanner(
                content: Text(
                  L10n.t('提交图已过期，刷新以更新', 'Graph is stale. Refresh to update.'),
                ),
                actions: [
                  TextButton(
                    onPressed: _refresh,
                    child: Text(L10n.t('刷新', 'Refresh')),
                  ),
                ],
              ),
            if (state.worktreeStale &&
                (_activeTab == 'worktree' ||
                    (_view == _View.preview && _previewKind != 'commit')))
              MaterialBanner(
                content: Text(
                  L10n.t(
                    '工作区已变化，当前内容保持不变',
                    'Worktree changed; keeping the current view.',
                  ),
                ),
                actions: [
                  TextButton(
                    onPressed: _refresh,
                    child: Text(L10n.t('刷新', 'Refresh')),
                  ),
                ],
              ),
            if (state.error != null &&
                !state.stale &&
                state.branches.isNotEmpty &&
                _view == _View.tab)
              MaterialBanner(
                content: Text(_graphErrorText(state.error!)),
                actions: [
                  TextButton(
                    onPressed: _refresh,
                    child: Text(L10n.t('重试', 'Retry')),
                  ),
                ],
              ),
            Expanded(
              child: Stack(
                fit: StackFit.expand,
                children: [
                  Offstage(
                    offstage: !baseView,
                    child: IndexedStack(
                      index: _tabs.index,
                      children: [for (final id in _tabIds) _tabBody(id, state)],
                    ),
                  ),
                  if (_temporaryGraph && _view == _View.tab)
                    _tabBody('graph', state),
                  if (_view == _View.preview) _preview(state),
                  if (_view == _View.commit) _detail(state),
                  if (_view == _View.history) _historySurface(state),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  String _tabLabel(String id) => switch (id) {
    'branches' => L10n.t('分支列表', 'Branches'),
    'graph' => L10n.t('分支图', 'Graph'),
    'worktree' => L10n.t('工作区', 'Worktree'),
    'fileHistory' => L10n.t('文件历史', 'History'),
    _ => id,
  };

  Widget _tabBody(String id, GitBrowserState state) {
    if (state.loading && state.capabilities == null) {
      return const Center(child: CircularProgressIndicator());
    }
    if (state.capabilities?.available == false) {
      return _MessageState(
        message:
            state.capabilities?.reason ??
            L10n.t('此会话无法使用 Git', 'Git is unavailable for this session'),
        onRetry: _refresh,
      );
    }
    if (id == 'fileHistory') {
      if (state.repository == null) {
        return const Center(child: CircularProgressIndicator());
      }
      if (state.capabilities?.fileHistory != true) {
        return _MessageState(
          message: L10n.t(
            '此宿主不支持文件提交历史',
            'File history is not supported by this host',
          ),
          onRetry: _refresh,
        );
      }
      // 只在当前激活该 tab 时挂载 body：避免未打开就自动弹文件选择器。
      if (_activeTab != 'fileHistory') return const SizedBox.shrink();
      return _historySurface(state);
    }
    if (id == 'worktree') return _worktree(state);
    if (state.error != null && state.branches.isEmpty && !state.stale) {
      return _MessageState(message: _graphErrorText(state.error!), onRetry: _refresh);
    }
    if (state.repository?.empty == true || state.branches.isEmpty) {
      return _MessageState(
        message: L10n.t('没有分支', 'No branches'),
        onRetry: _refresh,
      );
    }
    return id == 'graph' ? _graph(state) : _branches(state);
  }

  Widget _branches(GitBrowserState state) {
    final branches = state.filteredBranches;
    final locals = branches.where((branch) => branch.isLocal).toList();
    final remotes = branches.where((branch) => branch.isRemote).toList();
    final other = branches
        .where((branch) => !branch.isLocal && !branch.isRemote)
        .toList();
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          child: TextFormField(
            key: const Key('git-branch-search'),
            initialValue: state.branchQuery,
            onChanged: widget.controller.setBranchQuery,
            decoration: InputDecoration(
              prefixIcon: const Icon(Icons.search),
              hintText: L10n.t('搜索分支', 'Search branches'),
              border: const OutlineInputBorder(),
            ),
          ),
        ),
        Expanded(
          child: ListView(
            controller: _branchScroll,
            children: [
              _branchGroup(L10n.t('本地分支', 'Local branches'), locals),
              _branchGroup(L10n.t('远程分支', 'Remote branches'), remotes),
              if (other.isNotEmpty) _branchGroup(L10n.t('其他', 'Other'), other),
              if (branches.isEmpty)
                Padding(
                  padding: const EdgeInsets.all(24),
                  child: Text(L10n.t('没有匹配的分支', 'No matching branches')),
                ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _worktree(GitBrowserState state) {
    final snapshot = state.worktree;
    if (snapshot == null && state.loadingWorktree) {
      return const Center(child: CircularProgressIndicator());
    }
    if (snapshot == null) {
      return _MessageState(
        message:
            state.worktreeError ?? L10n.t('无法读取工作区', 'Could not read worktree'),
        onRetry: () => widget.controller.loadWorktree(refresh: true),
      );
    }
    final total =
        snapshot.staged.length +
        snapshot.unstaged.length +
        snapshot.untracked.length;
    return ListView(
      key: const Key('git-worktree-list'),
      controller: _worktreeScroll,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
          child: Text(
            L10n.t('当前工作区 · $total 个改动项', 'Current worktree · $total changes'),
            style: Theme.of(context).textTheme.titleSmall,
          ),
        ),
        _worktreeGroup(L10n.t('已暂存', 'Staged'), 'staged', snapshot.staged),
        _worktreeGroup(
          L10n.t('未暂存', 'Unstaged'),
          'unstaged',
          snapshot.unstaged,
        ),
        _worktreeGroup(
          L10n.t('未跟踪', 'Untracked'),
          'untracked',
          snapshot.untracked,
        ),
        if (snapshot.truncated)
          Padding(
            padding: const EdgeInsets.all(16),
            child: Text(
              L10n.t(
                '文件清单过多，已截取显示',
                'File list is large; entries are truncated.',
              ),
            ),
          ),
        if (total == 0)
          Padding(
            padding: const EdgeInsets.all(28),
            child: Center(child: Text(L10n.t('工作区干净', 'Working tree clean'))),
          ),
        if (state.worktreeError != null)
          ListTile(
            leading: const Icon(Icons.info_outline),
            title: Text(state.worktreeError!),
            trailing: TextButton(
              onPressed: () => widget.controller.loadWorktree(refresh: true),
              child: Text(L10n.t('重试', 'Retry')),
            ),
          ),
      ],
    );
  }

  Widget _worktreeGroup(
    String title,
    String kind,
    List<GitWorktreeFile> files,
  ) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
        child: Text(
          '$title (${files.length})',
          style: Theme.of(context).textTheme.titleSmall,
        ),
      ),
      if (files.isEmpty)
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
          child: Text(
            L10n.t('无', 'None'),
            style: Theme.of(context).textTheme.bodySmall,
          ),
        ),
      for (final file in files)
        ListTile(
          key: Key('git-worktree-$kind-${file.path}'),
          dense: true,
          title: Text(file.path, maxLines: 2, overflow: TextOverflow.ellipsis),
          subtitle: file.oldPath == null
              ? null
              : Text('${file.oldPath} → ${file.path}'),
          leading: file.conflicted
              ? Icon(
                  Icons.warning_amber_rounded,
                  color: DshColors.danger(context),
                )
              : const Icon(Icons.insert_drive_file_outlined),
          trailing: Text(
            file.conflicted
                ? L10n.t('冲突', 'Conflict')
                : _statusLabel(file.status),
          ),
          onTap: file.conflicted || widget.controller.state.worktreeStale
              ? null
              : () => _showPreview(
                  kind: kind,
                  path: file.path,
                  returnTo: _View.tab,
                ),
        ),
    ],
  );

  String _statusLabel(String status) => switch (status) {
    'added' => L10n.t('新增', 'Added'),
    'deleted' => L10n.t('删除', 'Deleted'),
    'renamed' => L10n.t('重命名', 'Renamed'),
    'untracked' => L10n.t('未跟踪', 'Untracked'),
    'conflicted' => L10n.t('冲突', 'Conflict'),
    _ => L10n.t('修改', 'Modified'),
  };

  /// 工作区/提交 diff 预览：只做数据适配，渲染交给统一的 GitFileViewer。
  Widget _preview(GitBrowserState state) {
    final preview = state.preview;
    if (state.loadingPreview) {
      return GitFileViewer(
        key: const Key('git-file-preview'),
        mode: GitFileViewerMode.diff,
        path: _previewPath,
        loading: true,
        topActions: _historyActions(state, _previewPath),
        keys: const GitFileViewerKeys(prefix: 'git'),
      );
    }
    if (preview == null) {
      final error = state.previewError;
      return GitFileViewer(
        key: const Key('git-file-preview'),
        mode: GitFileViewerMode.diff,
        path: _previewPath,
        error: error ?? L10n.t('无法读取文件差异', 'Could not load file changes'),
        onRetry: error != null && !state.worktreeStale
            ? () => widget.controller.openPreview(
                kind: _previewKind,
                path: _previewPath,
                oid: _previewOid,
              )
            : null,
        topActions: _historyActions(state, _previewPath),
        keys: const GitFileViewerKeys(prefix: 'git'),
      );
    }
    return GitFileViewer(
      key: const Key('git-file-preview'),
      mode: GitFileViewerMode.diff,
      path: preview.path,
      oldPath: preview.oldPath,
      diff: preview.diff,
      truncated: preview.truncated,
      truncatedMessage: L10n.t(
        '差异已截断，仅显示安全上限内的内容',
        'Diff truncated at the safety limit.',
      ),
      binary: preview.binary,
      notice: preview.notice,
      rawAddedContent: preview.kind == 'untracked',
      topActions: _historyActions(state, preview.path),
      keys: const GitFileViewerKeys(prefix: 'git'),
    );
  }

  Widget _branchGroup(String title, List<GitBranch> branches) {
    if (branches.isEmpty) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
          child: Text(title, style: Theme.of(context).textTheme.titleSmall),
        ),
        for (final branch in branches)
          ListTile(
            key: Key('git-branch-${branch.name}'),
            leading: Icon(
              branch.current
                  ? Icons.check_circle_outline
                  : Icons.account_tree_outlined,
            ),
            title: Text(branch.displayName),
            subtitle:
                branch.tracking == null &&
                    branch.ahead == 0 &&
                    branch.behind == 0
                ? null
                : Text(
                    [
                      if (branch.tracking != null) branch.tracking!,
                      if (branch.ahead != 0) '↑${branch.ahead}',
                      if (branch.behind != 0) '↓${branch.behind}',
                    ].join('  '),
                  ),
            trailing: const Icon(Icons.chevron_right),
            onTap: () => _showGraph(branch),
          ),
      ],
    );
  }

  /// issue #86：从全局设置同步上限（打开面板 / 从设置页返回时）。
  void _syncLimitFromStore() {
    final store = widget.store;
    if (store == null) return;
    final limit = store.gitGraphBranchLimit;
    if (limit != widget.controller.branchLimit) {
      widget.controller.setBranchLimit(limit);
    }
  }

  /// task-28：旧宿主（无 graphTips/POST）打开面板时**只在运行时**降级为 5。
  ///
  /// 绝不把全局偏好写回 5——否则用户在新宿主上的「不限」档会在连一次旧宿主后
  /// 被永久改写，切回新宿主也无法恢复全部分支图。偏好保持原值，下次在新宿主
  /// 打开分支图时仍按偏好决定档位/all 模式。
  void _maybeHandleLegacyLimit() {
    if (_legacyLimitNoticeDone || !mounted) return;
    final caps = widget.controller.state.capabilities;
    if (caps == null || caps.supportsGraphPost) return;
    _legacyLimitNoticeDone = true;
    final store = widget.store;
    final preferred =
        store?.gitGraphBranchLimit ?? widget.controller.branchLimit;
    if (widget.controller.branchLimit != GitGraphBranchLimit.five) {
      widget.controller.setBranchLimit(GitGraphBranchLimit.five);
    }
    if (preferred == GitGraphBranchLimit.five) return;
    _toast(
      preferred.isUnlimited
          ? L10n.t(
              '该电脑端不支持全部分支图，暂按最多 5 个勾选分支显示',
              'This desktop does not support all-branch graphs; showing up to 5 selected branches for now',
            )
          : L10n.t(
              '电脑端版本过低：分支图上限暂按 5 显示',
              'Desktop version too old: graph limit temporarily capped at 5',
            ),
    );
  }

  Future<void> _persistLimit(GitGraphBranchLimit limit) async {
    final store = widget.store;
    if (store != null) await store.setGitGraphBranchLimit(limit);
  }

  String _limitLabel(GitGraphBranchLimit limit) => limit.isUnlimited
      ? L10n.t('不限', 'Unlimited')
      : '${limit.max}';

  String get _limitStatusText {
    final limit = widget.controller.branchLimit;
    return L10n.t(
      '已选 ${widget.controller.state.selectedBranches.length} / 上限 ${_limitLabel(limit)}',
      'Selected ${widget.controller.state.selectedBranches.length} / limit ${_limitLabel(limit)}',
    );
  }

  /// issue #86：三档快捷 sheet（设置页同款底部弹层）——改档保留选择；
  /// 降档由 controller 裁剪前 N 并 toast，升档 toast 档位。
  Future<void> _applyInlineLimit(GitGraphBranchLimit choice) async {
    final controller = widget.controller;
    if (choice == controller.branchLimit) {
      setState(() => _showInlineLimit = false);
      return;
    }
    final removed = controller.setBranchLimit(choice);
    unawaited(_persistLimit(choice));
    final pending = _pendingCapBranch;
    _pendingCapBranch = null;
    setState(() => _showInlineLimit = false);
    if (!mounted) return;
    if (removed > 0) {
      _toast(
        L10n.t(
          '已按新上限保留前 ${controller.state.selectedBranches.length} 个分支',
          'Kept the first ${controller.state.selectedBranches.length} branches under the new limit',
        ),
      );
    }
    if (pending == null) return;
    final newMax = controller.branchLimit.max;
    final count = controller.state.selectedBranches.length;
    if (newMax != null && count >= newMax) return;
    if (count >= controller.effectiveSelectionCap) return;
    final query = _graphQuery.trim().toLowerCase();
    if (query.isNotEmpty &&
        !pending.displayName.toLowerCase().contains(query)) {
      return;
    }
    unawaited(controller.toggleGraphBranch(pending));
  }

  Widget _inlineLimitOptions() {
    final supportsPost =
        widget.controller.state.capabilities?.supportsGraphPost ?? true;
    final current = widget.controller.branchLimit;
    return Container(
      key: const Key('git-graph-limit-inline'),
      margin: const EdgeInsets.fromLTRB(12, 4, 12, 6),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        border: Border.all(color: DshColors.line(context)),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final limit in GitGraphBranchLimit.values)
            InkWell(
              key: Key('git-graph-limit-${limit.storageValue}'),
              onTap: !supportsPost && limit != GitGraphBranchLimit.five
                  ? null
                  : () => unawaited(_applyInlineLimit(limit)),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 10),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        limit == current
                            ? '${_limitLabel(limit)}  ${L10n.t('当前', 'Current')}'
                            : _limitLabel(limit),
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: limit == current
                              ? FontWeight.w700
                              : FontWeight.w500,
                          color: supportsPost ||
                                  limit == GitGraphBranchLimit.five
                              ? DshColors.ink(context)
                              : DshColors.ink3(context),
                        ),
                      ),
                    ),
                    if (!supportsPost && limit != GitGraphBranchLimit.five)
                      Flexible(
                        child: Text(
                          L10n.t(
                            '当前电脑端版本不支持',
                            'Unsupported by this desktop version',
                          ),
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 10, color: DshColors.ink3(context)),
                        ),
                      ),
                    if (limit == current)
                      Icon(Icons.check, size: 16, color: DshColors.brand(context)),
                  ],
                ),
              ),
            ),
          InkWell(
            key: const Key('git-graph-limit-cancel'),
            onTap: () => setState(() {
              _showInlineLimit = false;
              _pendingCapBranch = null;
            }),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 10),
              child: Text(
                L10n.t('取消', 'Cancel'),
                style: TextStyle(fontSize: 14, color: DshColors.ink2(context)),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Future<bool> _showGraphLimitSheet({bool capReached = false}) async {
    final current = widget.controller.branchLimit;
    final selectedCount = widget.controller.state.selectedBranches.length;
    final choice = await showGitGraphLimitSheet(
      context,
      current: current,
      currentSelectedCount: selectedCount,
      supportsGraphPost:
          widget.controller.state.capabilities?.supportsGraphPost ?? true,
      title: capReached
          ? L10n.t(
              '已达上限（${current.max} 个）',
              'Limit reached (${current.max})',
            )
          : null,
      note: capReached
          ? L10n.t(
              '可提高上限继续；本次筛选的选择会保留',
              'Raise the limit to keep selecting; your selection stays for this session',
            )
          : null,
    );
    if (!mounted || choice == null || choice == current) return false;
    // P2-2：上限/选择先同步原子更新，偏好写入与 graph 加载异步进行（不阻塞 UI）。
    final removed = widget.controller.setBranchLimit(choice);
    unawaited(_persistLimit(choice));
    if (!mounted) return true;
    if (removed > 0) {
      _toast(
        L10n.t(
          '已按新上限保留前 ${widget.controller.state.selectedBranches.length} 个分支',
          'Kept the first ${widget.controller.state.selectedBranches.length} branches under the new limit',
        ),
      );
    } else {
      final label = choice.isUnlimited
          ? L10n.t('不限', 'unlimited')
          : '${choice.max}';
      _toast(L10n.t('已改为 $label 档', 'Limit changed to $label'));
    }
    return true;
  }

  void _toast(String message) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  /// issue #86：勾选分支（5/10 达上限 → 快捷改档；升档后自动补选触发项）。
  Future<void> _toggleGraphBranch(GitBranch branch, bool? value) async {
    final controller = widget.controller;
    final selected = controller.state.selectedBranches;
    final unlimited = controller.branchLimit.isUnlimited;
    if (value == false && selected.length <= 1 && !unlimited) {
      _toast(L10n.t('至少保留 1 个分支', 'Keep at least one branch'));
      return;
    }
    if (value == true) {
      if (unlimited) {
        final serverMax =
            widget.controller.state.capabilities?.effectiveGraphTipsMax ?? 5;
        if (selected.length >= serverMax) {
          _toast(
            L10n.t(
              '已达电脑端上限（$serverMax 个分支）',
              'Desktop limit reached ($serverMax branches)',
            ),
          );
          return;
        }
      }
      final max = controller.branchLimit.max;
      if (max != null && selected.length >= max) {
        // issue #126：筛选面板本身已是 sheet，改为当前 sheet 内联三档；
        // 记录触发项，改档成功后在同一流程补选（保持原行为）。
        setState(() {
          _showInlineLimit = true;
          _pendingCapBranch = branch;
        });
        return;
      }
    }
    await controller.toggleGraphBranch(branch);
  }

  /// issue #86：超时面板「改回 10 档」——写偏好、裁剪并重载，toast 提示。
  Future<void> _applyLimitTenAndReload() async {
    unawaited(_persistLimit(GitGraphBranchLimit.ten));
    widget.controller.setBranchLimit(GitGraphBranchLimit.ten);
    if (!mounted) return;
    _toast(
      L10n.t('已改回 10 档，正在重新加载', 'Switched to 10; reloading'),
    );
  }

  /// issue #86：超时面板「打开设置」——**在 Git sheet 内**打开同一个三档设置弹层，
  /// 不 push 主设置页、不丢当前选择/controller。
  Future<void> _openGitGraphSettings() async {
    await _showGraphLimitSheet();
  }

  /// issue #86：超时面板（仅「不限」档可达）：标题/正文/主次动作分层，窄屏堆叠。
  Widget _graphTimeoutPanel() {
    final ink2 = DshColors.ink2(context);
    final ink3 = DshColors.ink3(context);
    final width = MediaQuery.sizeOf(context).width;
    final scale = MediaQuery.textScalerOf(context).scale(12) / 12;
    final singleRow = width >= 360 && scale <= 1.2;
    const compact = ButtonStyle(
      visualDensity: VisualDensity.compact,
      padding: WidgetStatePropertyAll(
        EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      ),
      minimumSize: WidgetStatePropertyAll(Size(0, 40)),
    );
    final primary = FilledButton.tonal(
      key: const Key('git-graph-timeout-ten'),
      style: compact,
      onPressed: _applyLimitTenAndReload,
      child: Text(L10n.t('改回 10 档', 'Switch to 10')),
    );
    final secondary = OutlinedButton(
      key: const Key('git-graph-timeout-settings'),
      style: compact,
      onPressed: _openGitGraphSettings,
      child: Text(L10n.t('打开设置', 'Open settings')),
    );
    final retry = TextButton(
      key: const Key('git-graph-timeout-retry'),
      style: compact,
      onPressed: () => widget.controller.retryGraphLoad(),
      child: Text(L10n.t('重试', 'Retry')),
    );
    // 优先单行；装不下（英文/大字号/320）时 Wrap 自动换行，绝不强制一行溢出。
    final actions = singleRow
        ? Wrap(
            alignment: WrapAlignment.center,
            spacing: 8,
            runSpacing: 8,
            children: [primary, secondary, retry],
          )
        : Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              primary,
              const SizedBox(height: 8),
              Wrap(
                alignment: WrapAlignment.center,
                spacing: 8,
                runSpacing: 8,
                children: [secondary, retry],
              ),
            ],
          );
    return Expanded(
      child: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 420),
            child: Container(
              padding: const EdgeInsets.all(16),
              decoration: BoxDecoration(
                color: DshColors.surface(context),
                border: Border.all(color: DshColors.line(context)),
                borderRadius: BorderRadius.circular(DshTheme.radiusMd),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(Icons.hourglass_bottom, size: 32, color: ink3),
                  const SizedBox(height: 8),
                  Text(
                    L10n.t('加载超时', 'Load timed out'),
                    key: const Key('git-graph-timeout-message'),
                    style: const TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    L10n.t(
                      '分支过多或网络较慢。可改回 10 个上限分支，或稍后重试。',
                      'Too many branches or a slow network. Switch back to a 10-branch limit, or try again later.',
                    ),
                    key: const Key('git-graph-timeout-body'),
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 12.5, height: 1.4, color: ink2),
                  ),
                  const SizedBox(height: 14),
                  actions,
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// task-28：POST 新错误码 → 可读文案（旧错误原样显示）。
  String _graphErrorText(String error) => switch (error) {
    'graph-too-many-tips' => L10n.t(
      '分支数超过电脑端上限',
      'Too many branches for this desktop',
    ),
    'payload-too-large' || 'git-output-too-large' => L10n.t(
      '请求或输出过大',
      'Request or output too large',
    ),
    'graph-timeout' => L10n.t('分支图加载超时', 'Branch graph timed out'),
    'graph-too-many-refs' => L10n.t(
      '分支数量超过电脑端全部分支图保护上限',
      'Too many branches for the all-branches guard on this desktop',
    ),
    'graph-focus-invalid' => L10n.t(
      '当前分支定位参数无效',
      'Current branch focus is invalid',
    ),
    'graph-focus-not-found' => L10n.t(
      '当前分支在扫描上限内未找到，无法自动定位',
      'Current branch was not found within the scan limit',
    ),
    'graph-stale' => L10n.t(
      '分支已变化，保留已加载页；刷新以更新',
      'Branches changed; loaded pages are kept. Refresh to update.',
    ),
    _ => error,
  };

  bool get _allMatchesSelected {
    final query = _graphQuery.trim().toLowerCase();
    final matches = widget.controller.state.branches.where(
      (branch) => branch.displayName.toLowerCase().contains(query),
    );
    if (matches.isEmpty) return true;
    final names = {
      for (final branch in widget.controller.state.selectedBranches) branch.name,
    };
    return matches.every((branch) => names.contains(branch.name));
  }

  bool get _atSelectedBranchCap {
    final max = widget.controller.branchLimit.max;
    return max != null && widget.controller.state.selectedBranches.length >= max;
  }

  /// issue #86：达上限 chip（warn@10% 底 + ink 文字；可点开三档快捷 sheet）。
  Widget _limitReachedChip() {
    final warn = DshColors.warn(context);
    final ink = DshColors.ink(context);
    return Semantics(
      button: true,
      label: L10n.t('已达上限，点按改上限', 'Limit reached; tap to change'),
      child: InkWell(
        key: const Key('git-graph-limit-reached'),
        onTap: () => setState(() => _showInlineLimit = true),
        borderRadius: BorderRadius.circular(6),
        child: Container(
          height: 24,
          padding: const EdgeInsets.symmetric(horizontal: 7),
          decoration: BoxDecoration(
            color: warn.withValues(alpha: 0.10),
            borderRadius: BorderRadius.circular(6),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.info_outline, size: 12, color: warn),
              const SizedBox(width: 4),
              Text(
                L10n.t('已达上限', 'Limit reached'),
                style: TextStyle(
                  fontSize: 10.5,
                  fontWeight: FontWeight.w600,
                  color: ink,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// issue #100：只有真实手势（dragDetails 非空）滚到顶部才触发 prev。
  bool _onGraphScrollNotification(ScrollNotification notification) {
    if (!mounted) return false;
    _scheduleLaneUpdateFromScroll();
    if (!_graphFocusSettled) return false;
    final dragging = (notification is ScrollStartNotification &&
            notification.dragDetails != null) ||
        (notification is ScrollUpdateNotification &&
            notification.dragDetails != null) ||
        (notification is OverscrollNotification &&
            notification.dragDetails != null);
    if (dragging) {
      final atTop = notification.metrics.extentBefore <= 24;
      _graphAtTopIntent = atTop;
      if (atTop) _handleGraphTopIntent();
    }
    // 注意：不能处理 ScrollEndNotification——程序性 jumpTo(0)/animateTo(0) 也会
    // 产生 ScrollEnd（无 dragDetails），会把 focus 页误判为用户到顶并触发 prev。
    // 真实手势的 ScrollUpdate/Overscroll 已覆盖到顶场景。
    return false;
  }

  void _handleGraphTopIntent() {
    final state = widget.controller.state;
    if (!_graphFocusSettled ||
        !_graphAtTopIntent ||
        widget.scrollController.hasClients == false ||
        widget.scrollController.position.extentBefore > 24 ||
        state.stale ||
        state.loadingGraph) {
      return;
    }
    if (widget.controller.hasPendingPrevGraphPage) {
      _applyPendingPrevGraphPage();
    } else if (state.graphPrevCursor != null &&
        !state.loadingGraphPage &&
        !state.graphPageTimedOut) {
      _prefetchPrevGraphPage();
    }
  }

  Future<void> _prefetchPrevGraphPage() async {
    if (_graphPrefetchingPrev) return;
    _graphPrefetchingPrev = true;
    try {
      await widget.controller.prefetchPrevGraphPage();
    } finally {
      _graphPrefetchingPrev = false;
    }
    if (!mounted) return;
    // 预取只缓存；用户此刻仍在顶部才应用，否则保持 pending 等下一次真实到顶。
    if (_graphAtTopIntent &&
        widget.controller.hasPendingPrevGraphPage &&
        widget.scrollController.hasClients &&
        widget.scrollController.position.extentBefore <= 24) {
      await _applyPendingPrevGraphPage();
    }
  }

  Future<void> _applyPendingPrevGraphPage() async {
    if (_graphPrefetchingPrev ||
        !widget.controller.hasPendingPrevGraphPage ||
        !widget.controller.graphAllMode) {
      return;
    }
    // 用“当前可见首行”做锚点（而非 commits.first）；应用后由补偿逻辑保持不跳。
    _rememberVisiblePrependAnchor();
    _graphAtTopIntent = false;
    await widget.controller.applyPendingPrevGraphPage();
  }

  /// issue #100：记录当前可见首行及其像素偏移，prepend 后据此补偿。
  void _rememberVisiblePrependAnchor() {
    final commits = widget.controller.state.commits;
    if (commits.isEmpty) return;
    final offset = widget.scrollController.hasClients
        ? widget.scrollController.offset
        : 0.0;
    final row = (offset / _graphRowHeight)
        .floor()
        .clamp(0, commits.length - 1);
    _pendingPrependAnchorOid = commits[row].oid;
    _pendingPrependAnchorOffset = offset;
  }

  /// issue #93：把 prev 前插造成的内容高度位移补回滚动位置。
  void _maybeReconcilePrependAnchor(GitBrowserState state, double rowHeight) {
    final anchorOid = _pendingPrependAnchorOid;
    if (anchorOid == null || state.commits.isEmpty) return;
    final index = state.commits.indexWhere((commit) => commit.oid == anchorOid);
    if (index <= 0) {
      // 尚未前插（或 anchor 就是首行）：保留锚点等待状态落地。
      return;
    }
    final baseOffset = _pendingPrependAnchorOffset;
    _pendingPrependAnchorOid = null;
    _pendingPrependAnchorOffset = null;
    final addedExtent = index * rowHeight;
    final desired = (baseOffset ?? 0) + addedExtent;
    void apply(int attempt) {
      if (!mounted) return;
      final controller = widget.scrollController;
      // 列表未 attach / 新尺寸尚未布局时，下一帧（有界）再校准，避免把 0 当成上限。
      if (!controller.hasClients || controller.position.maxScrollExtent + 0.5 < desired) {
        if (attempt < 3) {
          WidgetsBinding.instance.addPostFrameCallback((_) => apply(attempt + 1));
        }
        return;
      }
      final position = controller.position;
      final target = desired.clamp(position.minScrollExtent, position.maxScrollExtent);
      controller.jumpTo(target);
    }
    WidgetsBinding.instance.addPostFrameCallback((_) => apply(0));
  }

  /// issue #93/#100：focus 页加载后滚动到 focus 行；动画完成前 `_graphFocusSettled`
  /// 保持 false，禁止 prev/next 预取。snapshot 变化时重算 focus，不依赖旧 target。
  void _maybeScrollToGraphFocus(GitBrowserState state, double rowHeight) {
    if (!widget.controller.graphAllMode) {
      // 普通 5/10 选择模式没有 all focus 滚动；首批提交稳定后允许正常分页。
      if (state.snapshotId != null && state.commits.isNotEmpty) {
        _graphFocusSettled = true;
      }
      return;
    }
    final snapshotId = state.snapshotId;
    if (snapshotId == null || state.commits.isEmpty) return;
    if (_graphFocusSettledSnapshotId != snapshotId) {
      _graphFocusSettledSnapshotId = snapshotId;
      _graphFocusSettled = false;
      // 新快照不得沿用上一份图的用户意图/可见锚点。
      _graphAtTopIntent = false;
      _pendingPrependAnchorOid = null;
      _pendingPrependAnchorOffset = null;
    }
    final focusOid = state.graphFocusOid;
    if (focusOid == null) {
      // 该页无 focus：首屏稳定后允许普通分页；prev 仍只由真实手势触发。
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _graphFocusSettledSnapshotId == snapshotId) {
          _graphFocusSettled = true;
        }
      });
      return;
    }
    if (_focusScrolledSnapshotId == snapshotId) return;
    final index = state.commits.indexWhere((commit) => commit.oid == focusOid);
    if (index < 0) {
      _graphFocusSettled = true;
      return;
    }
    _focusScrolledSnapshotId = snapshotId;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.scrollController.hasClients) return;
      final position = widget.scrollController.position;
      final target = (index * rowHeight).clamp(
        position.minScrollExtent,
        position.maxScrollExtent,
      );
      widget.scrollController
          .animateTo(
            target,
            duration: const Duration(milliseconds: 220),
            curve: Curves.easeOut,
          )
          .whenComplete(() {
        if (mounted && _graphFocusSettledSnapshotId == snapshotId) {
          _graphFocusSettled = true;
        }
      });
    });
  }

  /// issue #102：按当前滚动视口计算目标 lane 数；快照切换立即重置，其余 100ms debounce。
  int _visibleLaneTarget(GraphLayout layout, double rowHeight) {
    final controller = widget.scrollController;
    final offset = controller.hasClients ? controller.position.pixels : 0.0;
    final viewport = controller.hasClients
        ? controller.position.viewportDimension
        : rowHeight * 8;
    final range = graphVisibleRowRange(
      rowCount: layout.rows.length,
      offset: offset,
      rowHeight: rowHeight,
      viewportExtent: viewport,
    );
    return graphVisibleLaneCount(
      layout.rows,
      start: range.start,
      end: range.end,
    );
  }

  void _scheduleVisibleLaneUpdate(GraphLayout layout, double rowHeight, String? snapshotId) {
    if (snapshotId != _laneSnapshotId) {
      // snapshot 切换：取消旧目标，立即按新首屏计算，避免沿用上一张图的宽度。
      _laneSnapshotId = snapshotId;
      _laneDebounce?.cancel();
      _laneDebounce = null;
      _visibleLaneCount = _visibleLaneTarget(layout, rowHeight);
      // 首帧可能还没 attach ScrollController（viewportDimension 用 8 行兜底）；
      // attach 后下一帧按真实视口重算一次，避免初始左边距偏差。
      final snapshot = snapshotId;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || _laneSnapshotId != snapshot) return;
        final target = _visibleLaneTarget(layout, rowHeight);
        if (target != _visibleLaneCount) {
          setState(() => _visibleLaneCount = target);
        }
      });
      return;
    }
    final immediate = _visibleLaneTarget(layout, rowHeight);
    if (immediate == _visibleLaneCount) {
      _laneDebounce?.cancel();
      _laneDebounce = null;
      return;
    }
    _laneDebounce?.cancel();
    _laneDebounce = Timer(const Duration(milliseconds: 100), () {
      _laneDebounce = null;
      if (!mounted || _laneSnapshotId != snapshotId) return;
      final target = _visibleLaneTarget(layout, rowHeight);
      if (target != _visibleLaneCount) {
        setState(() => _visibleLaneCount = target);
      }
    });
  }

  /// issue #102：共享横向滚动宽度变化后 offset clamp，不自动跳左/不重置 0。
  void _clampHorizontalOffset() {
    if (_horizontalClampScheduled) return;
    _horizontalClampScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _horizontalClampScheduled = false;
      if (!mounted || !_horizontal.hasClients) return;
      final position = _horizontal.position;
      final max = position.maxScrollExtent;
      if (position.pixels > max) position.jumpTo(max);
    });
  }

  Widget _graph(GitBrowserState state) {
    final selected = state.selectedBranches;
    final unlimited = widget.controller.branchLimit.isUnlimited;
    // issue #93：不限档 + 宿主 graphAll → 真正的全部分支模式（无选择集/筛选）。
    final allMode = widget.controller.graphAllMode;
    final query = _graphQuery.trim().toLowerCase();
    final matches = state.branches.where(
      (branch) => branch.displayName.toLowerCase().contains(query),
    );
    final layout = _graphLayout(state);
    // 正常字号下保持设计稿固定 86；系统文字缩放时按文本高度放大行高，
    // 避免主题/无障碍字号下标签行被纵向裁切。
    final textScaler = MediaQuery.textScalerOf(context);
    final rowHeight = math.max(
      kGitGraphRowHeight,
      // issue #95：大字号下 commit 标签行比纯文本多一行，原公式在 1.5x 时
      // 会有 8px 纵向溢出；按多出的一行文本高度补偿（1x 保持设计值 86）。
      textScaler.scale(kGitGraphRowHeight - 22) +
          22 +
          math.max(0.0, textScaler.scale(20) - 20),
    );
    _graphRowHeight = rowHeight;
    // issue #102 复审：必须先调度/更新可见 lane，再计算 targetGraphWidth。
    // 否则首帧/快照切换会先按旧值（0→80）算宽，post-frame 又因已赋值相等
    // 而不再 setState，导致一直沿用旧宽度。
    _scheduleVisibleLaneUpdate(layout, rowHeight, state.snapshotId);
    // 只按视口内可见行（含 parentLanes/continuation、±1 overscan）的最大 lane
    // 决定左边距；空图/无可见 lane 时最小 80。
    final targetGraphWidth = math.max(
      80.0,
      math.max(1, _visibleLaneCount) * 30.0 + 32,
    );
    _maybeReconcilePrependAnchor(state, rowHeight);
    _maybeScrollToGraphFocus(state, rowHeight);
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      allMode
                          ? L10n.t(
                              '全部分支 · 当前分支 ${state.repository?.currentBranch?.replaceFirst('refs/heads/', '') ?? ''}',
                              'All branches · current ${state.repository?.currentBranch?.replaceFirst('refs/heads/', '') ?? ''}',
                            )
                          : selected.map((branch) => branch.displayName).join(' · '),
                      key: allMode ? const Key('git-graph-all-label') : null,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    Wrap(
                      spacing: 6,
                      runSpacing: 2,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        Text(
                          allMode
                              ? L10n.t(
                                  '覆盖全部 ${state.branches.length} 个 local + remote 分支',
                                  'All ${state.branches.length} local + remote branches',
                                )
                              : _limitStatusText,
                          key: const Key('git-graph-limit-status'),
                          style: Theme.of(context).textTheme.bodySmall,
                        ),
                        if (!allMode && _atSelectedBranchCap) _limitReachedChip(),
                      ],
                    ),
                  ],
                ),
              ),
              if (!allMode)
                TextButton.icon(
                  key: const Key('git-graph-filter'),
                  onPressed: () =>
                      setState(() => _choosingBranches = !_choosingBranches),
                  icon: const Icon(Icons.filter_alt_outlined),
                  label: Text(L10n.t('分支', 'Branches')),
                ),
            ],
          ),
        ),
        if (!allMode && _showInlineLimit) _inlineLimitOptions(),
        // issue #95：all 模式向上加载（更新页）超时——顶部单侧重试，保留已加载页。
        if (allMode && state.graphPageTimedOut && state.graphPageTimedOutNewer)
          Container(
            key: const Key('git-graph-page-timeout-top'),
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Text(
                  L10n.t('加载更新超时', 'Loading newer commits timed out'),
                  style: TextStyle(fontSize: 12, color: DshColors.ink2(context)),
                ),
                TextButton(
                  key: const Key('git-graph-page-retry-top'),
                  onPressed: () => widget.controller.retryGraphPage(),
                  child: Text(L10n.t('重试', 'Retry')),
                ),
              ],
            ),
          ),
        if (!allMode && _choosingBranches) ...[
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: TextField(
              key: const Key('git-graph-search'),
              onChanged: (value) => setState(() => _graphQuery = value),
              decoration: InputDecoration(
                prefixIcon: const Icon(Icons.search),
                hintText: L10n.t('搜索分支', 'Search branches'),
              ),
            ),
          ),
          // issue #86：不限档动作行（搜索框下、复选框列表上）；5/10 不显示。
          if (widget.controller.branchLimit.isUnlimited)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
              child: Wrap(
                spacing: 8,
                runSpacing: 4,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  TextButton(
                    key: const Key('git-graph-select-all'),
                    style: TextButton.styleFrom(
                      visualDensity: VisualDensity.compact,
                      minimumSize: const Size(44, 36),
                    ),
                    onPressed: matches.isEmpty || _allMatchesSelected
                        ? null
                        : () {
                            final result = widget.controller.selectGraphBranches(
                              matches.toList(growable: false),
                            );
                            if (!mounted) return;
                            final added = result.added;
                            final skipped = result.skipped;
                            if (added == 0) {
                              _toast(
                                L10n.t(
                                  '已达电脑端上限，未加入新分支',
                                  'Desktop limit reached; no branches added',
                                ),
                              );
                            } else if (skipped > 0) {
                              _toast(
                                L10n.t(
                                  '已加入 $added 个（达到上限，$skipped 个未加入）',
                                  'Added $added (limit reached; $skipped skipped)',
                                ),
                              );
                            } else {
                              _toast(
                                L10n.t(
                                  '已加入当前搜索结果中的 $added 个分支',
                                  'Added $added branches from the current search',
                                ),
                              );
                            }
                          },
                    child: Text(
                      L10n.t('全选 (${matches.length})', 'Select all (${matches.length})'),
                    ),
                  ),
                  TextButton(
                    key: const Key('git-graph-clear'),
                    style: TextButton.styleFrom(
                      visualDensity: VisualDensity.compact,
                      minimumSize: const Size(44, 36),
                    ),
                    onPressed: selected.isEmpty
                        ? null
                        : () {
                            widget.controller.clearGraphBranches();
                            _toast(L10n.t('已清空已选分支', 'Cleared selected branches'));
                            setState(() {});
                          },
                    child: Text(L10n.t('清空', 'Clear')),
                  ),
                ],
              ),
            ),
          if (widget.controller.branchLimit.isUnlimited &&
              _graphQuery.trim().isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 2),
              child: Text(
                L10n.t(
                  '全选只作用于当前搜索结果',
                  'Select-all applies to the current search only',
                ),
                style: TextStyle(
                  fontSize: 10.5,
                  color: DshColors.ink3(context),
                ),
              ),
            ),
          SizedBox(
            height: 176,
            child: ListView(
              key: const Key('git-graph-branch-list'),
              children: [
                for (final branch in matches)
                  CheckboxListTile(
                    key: Key('git-filter-${branch.name}'),
                    dense: true,
                    title: Text(branch.displayName),
                    value: selected.any((item) => item.name == branch.name),
                    onChanged: (value) => _toggleGraphBranch(branch, value),
                  ),
              ],
            ),
          ),
          if (!widget.controller.branchLimit.isUnlimited &&
              _atSelectedBranchCap)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 4),
              child: Text(
                L10n.t(
                  '已达上限：继续勾选可改档',
                  'Limit reached: keep selecting to raise the limit',
                ),
                key: const Key('git-graph-at-limit-hint'),
                style: TextStyle(
                  fontSize: 10.5,
                  color: DshColors.ink2(context),
                ),
              ),
            ),
        ],
        // issue #86：不限档初始加载用 spinner 卡（不双进度）；分页仍用顶部细进度条。
        // issue #93：进度条槽位**始终存在**（高度 0/2），避免加载态插入/移除兄弟节点导致
        // ListView 被重建、滚动位置在前插锚定后又被重置为 0。
        SizedBox(
          height: (state.loadingGraph || state.loadingGraphPage) &&
                  !(unlimited &&
                      state.loadingGraph &&
                      state.commits.isEmpty &&
                      !state.graphTimedOut)
              ? 2
              : 0,
          child: (state.loadingGraph || state.loadingGraphPage) &&
                  !(unlimited &&
                      state.loadingGraph &&
                      state.commits.isEmpty &&
                      !state.graphTimedOut)
              ? const LinearProgressIndicator(minHeight: 2)
              : null,
        ),
        if (state.graphTimedOut)
          _graphTimeoutPanel()
        else if (!allMode && selected.isEmpty)
          Expanded(
            child: Center(
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      Icons.call_split,
                      size: 40,
                      color: DshColors.ink3(context),
                    ),
                    const SizedBox(height: 10),
                    Text(
                      L10n.t('未选择分支', 'No branches selected'),
                      key: const Key('git-graph-empty-selection'),
                      style: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      L10n.t(
                        '在上方筛选里选择要显示的分支，或使用「全选」',
                        'Pick branches in the filter above, or use Select all',
                      ),
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 11.5,
                        height: 1.4,
                        color: DshColors.ink2(context),
                      ),
                    ),
                    const SizedBox(height: 10),
                    TextButton(
                      key: const Key('git-graph-empty-pick'),
                      onPressed: () =>
                          setState(() => _choosingBranches = true),
                      child: Text(L10n.t('选择分支', 'Pick branches')),
                    ),
                  ],
                ),
              ),
            ),
          )
        else if ((allMode || unlimited) &&
            state.loadingGraph &&
            state.commits.isEmpty &&
            !state.graphTimedOut)
          Expanded(
            child: Center(
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    SizedBox(
                      width: 20,
                      height: 20,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: DshColors.brand(context),
                      ),
                    ),
                    const SizedBox(height: 12),
                    Text(
                      L10n.t('正在加载分支图…', 'Loading branch graph…'),
                      style: const TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      L10n.t(
                        '分支较多，可在设置中调回 10 档',
                        'Many branches; you can switch back to 10 in Settings',
                      ),
                      key: const Key('git-graph-unlimited-hint'),
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 11.5,
                        height: 1.4,
                        color: DshColors.ink2(context),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          )
        else
          Expanded(
          child: TweenAnimationBuilder<double>(
            tween: Tween<double>(end: targetGraphWidth),
            duration: const Duration(milliseconds: 150),
            curve: Curves.easeOutCubic,
            builder: (context, animatedWidth, _) {
              final graphWidth = math.max(80.0, animatedWidth);
              // 标签列左边界随 graphWidth 变化；横向滚动范围按同宽重算。
              final horizontalWidth = math.max(
                MediaQuery.sizeOf(context).width,
                graphWidth + _labelLineWidth + 56,
              );
              _clampHorizontalOffset();
              return SingleChildScrollView(
            key: const Key('git-graph-horizontal'),
            controller: _horizontal,
            scrollDirection: Axis.horizontal,
            child: SizedBox(
              width: horizontalWidth,
              child: NotificationListener<ScrollNotification>(
                onNotification: _onGraphScrollNotification,
                child: ListView.builder(
                key: const Key('git-graph-vertical'),
                controller: widget.scrollController,
                itemCount:
                    state.commits.length +
                    (state.graphNextCursor != null ||
                            (state.graphPageTimedOut &&
                                !state.graphPageTimedOutNewer)
                        ? 1
                        : 0),
                itemBuilder: (context, index) {
                  if (index == state.commits.length) {
                    if (state.graphPageTimedOut &&
                        !state.graphPageTimedOutNewer) {
                      return Padding(
                        key: const Key('git-graph-page-timeout'),
                        padding: const EdgeInsets.symmetric(vertical: 12),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              L10n.t('加载更多超时', 'Loading more timed out'),
                              style: TextStyle(color: DshColors.ink2(context)),
                            ),
                            TextButton(
                              key: const Key('git-graph-page-retry'),
                              onPressed: () =>
                                  widget.controller.retryGraphPage(),
                              child: Text(L10n.t('重试', 'Retry')),
                            ),
                          ],
                        ),
                      );
                    }
                    return Center(
                      child: state.loadingGraphPage
                          ? const CircularProgressIndicator()
                          : Text(L10n.t('加载更多…', 'Loading more…')),
                    );
                  }
                  final commit = state.commits[index];
                  final row = layout.rows[index];
                  final labels =
                      _rowLabels[commit.oid] ?? const <GitGraphLabel>[];
                  return SizedBox(
                    height: rowHeight,
                    child: InkWell(
                      key: Key('git-commit-${commit.oid}'),
                      onTap: () => _showCommit(commit.oid),
                      child: Row(
                        children: [
                          CustomPaint(
                            key: Key('git-graph-painter-${commit.oid}'),
                            size: Size(graphWidth, rowHeight),
                            painter: _GraphRowPainter(
                              row,
                              selected,
                              isHead: commit.oid == state.repository?.headOid,
                              brightness: Theme.of(context).brightness,
                              surface: Theme.of(context).colorScheme.surface,
                            ),
                          ),
                          Expanded(
                            child: Column(
                              mainAxisAlignment: MainAxisAlignment.center,
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  commit.subject,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                Text(
                                  '${commit.author} · ${_time(commit.timestamp)} · ${_short(commit.oid)}',
                                  style: Theme.of(context).textTheme.bodySmall,
                                ),
                                if (labels.isNotEmpty)
                                  Row(
                                    children: [
                                      for (final label in labels)
                                        _graphLabel(label),
                                    ],
                                  ),
                              ],
                            ),
                          ),
                          if (_openingOid == commit.oid)
                            const SizedBox(
                              width: 20,
                              height: 20,
                              child: CircularProgressIndicator(),
                            ),
                          const SizedBox(width: 12),
                        ],
                      ),
                    ),
                  );
                },
              ),
              ),
            ),
          );
            },
          ),
        ),
      ],
    );
  }

  /// 图行单个标签 pill：全量展示、不截断（滚动由外层共享横向轴负责）。
  Widget _graphLabel(GitGraphLabel label) {
    final theme = Theme.of(context);
    final colors = gitGraphLabelColors(
      label,
      scheme: theme.colorScheme,
      brightness: theme.brightness,
    );
    final pill = Container(
      margin: const EdgeInsets.only(right: 5, top: 3),
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: colors.background,
        borderRadius: BorderRadius.circular(4),
        border: colors.border == null
            ? null
            : Border.all(color: colors.border!, width: 1),
      ),
      child: Text(
        label.text,
        maxLines: 1,
        softWrap: false,
        style: theme.textTheme.labelSmall?.copyWith(color: colors.foreground),
      ),
    );
    final hint = label.hint;
    if (hint == null) return pill;
    return Tooltip(message: _tagHintLabel(hint), child: pill);
  }

  String _tagHintLabel(String hint) => switch (hint) {
    'nested-tag' => L10n.t(
      '嵌套 tag：目标不是该提交',
      'Nested tag: does not target this commit',
    ),
    'non-commit-target' => L10n.t(
      'tag 指向非 commit 对象',
      'Tag targets a non-commit object',
    ),
    _ => hint,
  };

  Widget _detail(GitBrowserState state) {
    final commit = state.commit;
    if (commit == null) return const Center(child: CircularProgressIndicator());
    return ListView(
      key: const Key('git-detail-list'),
      controller: _commitScroll,
      children: [
        Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SelectableText(
                commit.message,
                style: Theme.of(context).textTheme.titleMedium,
              ),
              const SizedBox(height: 12),
              _metadata(L10n.t('作者', 'Author'), commit.author),
              _metadata(L10n.t('时间', 'Time'), _time(commit.timestamp)),
              _metadata('OID', commit.oid),
              _metadata(L10n.t('父提交', 'Parents'), commit.parents.join(', ')),
              _metadata('Refs', _refsText(commit.resolvedDecoration)),
              _metadata('Tags', _tagsText(commit.resolvedDecoration)),
              ..._annotatedTagWidgets(commit.resolvedDecoration),
              _metadata(
                L10n.t('统计', 'Stats'),
                '${commit.stats.files} files · +${commit.stats.additions} −${commit.stats.deletions}',
              ),
              const SizedBox(height: 12),
              Text(
                '${L10n.t('变更文件', 'Changed files')} (${commit.files.length}/${commit.filesTotal})',
                style: Theme.of(context).textTheme.titleSmall,
              ),
            ],
          ),
        ),
        for (final file in commit.files)
          ListTile(
            key: Key('git-file-${file.path}'),
            title: Text(file.path),
            subtitle: file.oldPath == null ? null : Text(file.oldPath!),
            trailing: Text(
              '+${file.additions} −${file.deletions}${file.binary ? ' · binary' : ''}',
            ),
            onTap: () => _showPreview(
              kind: 'commit',
              path: file.path,
              oid: commit.oid,
              returnTo: _View.commit,
            ),
          ),
        if (state.loadingFilesPage)
          const Center(child: CircularProgressIndicator()),
        if (commit.filesNextCursor != null && !state.loadingFilesPage)
          Center(child: Text(L10n.t('加载更多…', 'Loading more…'))),
      ],
    );
  }

  /// 详情 Refs：结构化 refsDetail 优先（HEAD → 本地 → 远程），旧宿主由原始
  /// 装饰字符串解析兜底；空态显示 `none`（与图行一致）。
  String _refsText(GitDecoration decoration) {
    final labels = gitRefLabels(decoration);
    return labels.isEmpty
        ? 'none'
        : labels.map((label) => label.text).join(', ');
  }

  /// 详情 Tags：结构化 tagsDetail 优先；旧宿主的 Tags 从 refs 装饰派生。
  /// tag 目标非 commit / 嵌套 tag 时附加宿主 hint。
  String _tagsText(GitDecoration decoration) {
    final labels = gitTagLabels(decoration);
    if (labels.isEmpty) return 'none';
    return labels
        .map(
          (label) => label.hint == null
              ? label.text
              : '${label.text} (${_tagHintLabel(label.hint!)})',
        )
        .join(', ');
  }

  /// annotated tag 元数据（tagger / 日期 / 说明）；无元数据时不占位。
  List<Widget> _annotatedTagWidgets(GitDecoration decoration) {
    final tags = decoration.tags
        .where((tag) => tag.annotated && tag.hasMetadata)
        .toList();
    if (tags.isEmpty) return const [];
    return [
      const SizedBox(height: 4),
      Text(
        L10n.t('Tag 详情', 'Tag details'),
        style: Theme.of(context).textTheme.titleSmall,
      ),
      for (final tag in tags)
        Padding(
          padding: const EdgeInsets.only(top: 6),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SelectableText(
                tag.shortName,
                style: const TextStyle(fontWeight: FontWeight.w600),
              ),
              if ((tag.tagger ?? '').isNotEmpty)
                _metadata(L10n.t('Tagger', 'Tagger'), tag.tagger!),
              if (tag.timestamp != null)
                _metadata(L10n.t('日期', 'Date'), _time(tag.timestamp!)),
              if ((tag.subject ?? '').isNotEmpty)
                SelectableText(tag.subject!),
            ],
          ),
        ),
    ];
  }

  Widget _metadata(String label, String value) => Padding(
    padding: const EdgeInsets.only(bottom: 6),
    child: SelectableText('$label: $value'),
  );

  String _short(String oid) => oid.length <= 8 ? oid : oid.substring(0, 8);

  String _time(int seconds) => DateTime.fromMillisecondsSinceEpoch(
    seconds * 1000,
    isUtc: true,
  ).toLocal().toString().split('.').first;
}

class _GraphRowPainter extends CustomPainter {
  const _GraphRowPainter(
    this.row,
    this.selected, {
    required this.isHead,
    required this.brightness,
    required this.surface,
  });

  final GraphRow row;
  final List<GitBranch> selected;
  final bool isHead;
  final Brightness brightness;
  final Color surface;

  Color _color(int slot) => gitLaneColor(slot, selected, brightness);
  double _x(int lane) => 24.0 + lane * 30;

  @override
  void paint(Canvas canvas, Size size) {
    final nodeY = size.height / 2;
    final linePaint = Paint()
      ..strokeWidth = 2.5
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;

    void edge(double x1, double y1, double x2, double y2, int color) {
      linePaint.color = _color(color);
      final path = Path()..moveTo(x1, y1);
      if (x1 == x2) {
        path.lineTo(x2, y2);
      } else {
        final dy = y2 - y1;
        path.cubicTo(x1, y1 + dy * .38, x2, y2 - dy * .38, x2, y2);
      }
      canvas.drawPath(path, linePaint);
    }

    for (final continuation in row.continuations) {
      edge(
        _x(continuation.from),
        0,
        _x(continuation.to),
        size.height,
        continuation.colorSlot,
      );
    }
    if (row.hasIncomingEdge) {
      edge(_x(row.lane), 0, _x(row.lane), nodeY, row.incomingColorSlot);
    }
    for (var i = 0; i < row.parentLanes.length; i++) {
      edge(
        _x(row.lane),
        nodeY,
        _x(row.parentLanes[i]),
        size.height,
        row.parentColorSlots[i],
      );
    }

    final center = Offset(_x(row.lane), nodeY);
    if (row.tipColorSlots.length > 1) {
      for (var i = 0; i < row.tipColorSlots.length; i++) {
        canvas.drawArc(
          Rect.fromCircle(center: center, radius: 6),
          -math.pi / 2 + i * 2 * math.pi / row.tipColorSlots.length,
          2 * math.pi / row.tipColorSlots.length,
          false,
          Paint()
            ..color = _color(row.tipColorSlots[i])
            ..strokeWidth = 5
            ..style = PaintingStyle.stroke,
        );
      }
    } else {
      final slot = row.tipColorSlots.isEmpty
          ? row.colorSlot
          : row.tipColorSlots.single;
      canvas.drawCircle(center, 5, Paint()..color = _color(slot));
    }
    canvas.drawCircle(center, 2, Paint()..color = surface);
    if (row.merge || isHead) {
      canvas.drawCircle(
        center,
        isHead ? 9 : 7.5,
        Paint()
          ..color = isHead
              ? gitBranchColor('HEAD', brightness)
              : _color(row.colorSlot)
          ..style = PaintingStyle.stroke
          ..strokeWidth = isHead ? 1.8 : 1.2,
      );
    }
  }

  @override
  bool shouldRepaint(_GraphRowPainter oldDelegate) =>
      oldDelegate.row != row ||
      oldDelegate.selected != selected ||
      oldDelegate.isHead != isHead ||
      oldDelegate.brightness != brightness ||
      oldDelegate.surface != surface;
}

class _MessageState extends StatelessWidget {
  const _MessageState({required this.message, required this.onRetry});
  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.all(24),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.account_tree_outlined, size: 40),
          const SizedBox(height: 12),
          Text(message, textAlign: TextAlign.center),
          const SizedBox(height: 12),
          FilledButton.tonalIcon(
            onPressed: onRetry,
            icon: const Icon(Icons.refresh),
            label: Text(L10n.t('重试', 'Retry')),
          ),
        ],
      ),
    ),
  );
}
