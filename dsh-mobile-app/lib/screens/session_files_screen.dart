// 会话文件浏览页（issue #15）：只读浏览当前会话工作目录的目录与文件内容。
//
// 设计约束（见 ADR 0015）：
// - 纯只读；不复用新建文件夹等写操作。
// - 路径夹在会话工作目录内，不提供向上越出。
// - 隐藏 `.git/` 由服务端过滤点开头条目实现（服务端只回非点开头项）。
// - 浏览根就是会话工作目录：不提供工作区选择，也不写回全局工作区筛选状态。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../git_browser_controller.dart';
import '../l10n.dart';
import '../media_preview.dart';
import '../session_files_controller.dart';
import '../session_files_logic.dart';
import '../store.dart';
import '../theme.dart';
import '../turn_file_actions.dart';
import '../widgets/file_info_card.dart';
import '../widgets/git_file_viewer.dart';
import 'git_browser_sheet.dart';

/// 打开「会话文件浏览」全屏只读页。
///
/// [sessionId] 决定浏览根（该会话的工作目录）；[apiClient] 仅供测试注入。
void openSessionFiles(
  BuildContext context,
  AppStore store,
  String sessionId, {
  SessionFilesController? controller,
  GitReadApi? gitReadApi,
  bool selectionMode = false,
  String? initialRelativePath,
  Api? apiClient,
}) {
  Navigator.of(context).push(
    MaterialPageRoute<String?>(
      builder: (_) => SessionFilesScreen(
        store: store,
        sessionId: sessionId,
        controller: controller,
        gitReadApi: gitReadApi,
        selectionMode: selectionMode,
        initialRelativePath: initialRelativePath,
        apiClient: apiClient,
      ),
    ),
  );
}

class SessionFilesScreen extends StatefulWidget {
  const SessionFilesScreen({
    super.key,
    required this.store,
    required this.sessionId,
    this.controller,
    this.gitReadApi,
    this.selectionMode = false,
    this.initialRelativePath,
    this.apiClient,
  });

  final AppStore store;
  final String sessionId;

  /// 测试可注入；为 null 时页面自己建一个。
  final SessionFilesController? controller;

  /// 只读 Git API（文件提交历史入口用）；为 null 时走全局 [api] 单例。
  final GitReadApi? gitReadApi;

  /// 选择模式：预览页的「提交历史」按钮改为确认选择，`Navigator.pop(previewPath)`
  /// 返回给调用方（文件历史页用），不打开第二个 GitBrowserSheet。
  final bool selectionMode;

  /// issue #67：从工具卡路径进入时的初始 cwd 相对路径；仅在页面自建控制器时生效
  /// （注入 `controller` 的测试自行构造，页面不覆盖其状态）。
  final String? initialRelativePath;

  /// 页面自建控制器时注入的 Api（测试用；生产为 null → 全局 [api] 单例）。
  final Api? apiClient;

  @override
  State<SessionFilesScreen> createState() => _SessionFilesScreenState();
}

class _SessionFilesScreenState extends State<SessionFilesScreen> {
  late final SessionFilesController _c;
  late final bool _ownsController;
  late final GitReadApi _gitApi;

  /// 宿主是否支持文件提交历史（capability `fileHistory` 且会话在仓库内）。
  bool _fileHistoryAvailable = false;

  /// issue #97：预览页「下载」进行中（按钮转圈 + 防重复触发）。
  bool _downloading = false;

  /// 是否处于文件预览上下文中（预览中或预览加载中）。
  bool get _inPreview =>
      _c.stage == BrowseStage.preview ||
      (_c.stage == BrowseStage.loading && _c.previewPath.isNotEmpty);

  @override
  void initState() {
    super.initState();
    _c =
        widget.controller ??
        SessionFilesController(
          store: widget.store,
          sessionId: widget.sessionId,
          apiClient: widget.apiClient,
          initialRelativePath: widget.initialRelativePath,
        );
    _ownsController = widget.controller == null;
    _gitApi = widget.gitReadApi ?? api;
    _c.addListener(_onChange);
    _c.open();
    unawaited(_probeFileHistory());
  }

  /// 探测 Git 能力：旧宿主 / 非仓库 / 读取失败一律隐藏历史入口。
  Future<void> _probeFileHistory() async {
    try {
      final capabilities = await _gitApi.capabilities(widget.sessionId);
      if (!capabilities.available || !capabilities.fileHistory) return;
      final repository = await _gitApi.repository(widget.sessionId);
      if (repository.repositoryId.isEmpty) return;
      if (mounted) setState(() => _fileHistoryAvailable = true);
    } catch (_) {
      // 非 Git 仓库 / 旧宿主：不显示入口，不影响文件浏览。
    }
  }

  /// 从文件预览深链到「文件历史」。
  ///
  /// 复用 Git 浏览器：history tab 已启用则打开该 tab，否则显示无 TabBar 的独立
  /// 历史视图；返回时回到当前文件预览（本页面未被替换）。
  Future<void> _openFileHistory() async {
    final path = _c.previewPath;
    if (path.isEmpty || !_fileHistoryAvailable) return;
    if (widget.selectionMode) {
      // 选择模式：把当前预览文件的绝对路径返回给文件历史页，由它 selectFile。
      Navigator.of(context).pop(path);
      return;
    }
    final controller = GitBrowserController(
      _gitApi,
      graphPageSize: 16,
      branchLimit: widget.store.gitGraphBranchLimit,
    );
    unawaited(controller.open(widget.sessionId));
    final graphScrollController = ScrollController();
    try {
      await Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => GitBrowserSheet(
            controller: controller,
            scrollController: graphScrollController,
            tabs: widget.store.gitTabs,
            store: widget.store,
            initialFileHistoryPath: path,
          ),
        ),
      );
    } finally {
      graphScrollController.dispose();
      controller.dispose();
    }
  }

  /// issue #97：预览页右上角「下载」——复用「⋮ → 保存到手机」的同一条保存链路
  /// （流式下载到临时文件 → `dsh/files` `saveFileFromPath`），失败会明确报错。
  Future<void> _downloadPreview() async {
    final path = _c.previewPath;
    if (path.isEmpty || _downloading) return;
    setState(() => _downloading = true);
    try {
      await savePreviewFileToPhone(
        context,
        api: _c.apiClient,
        absolutePath: path,
        name: _c.previewName,
      );
    } finally {
      if (mounted) setState(() => _downloading = false);
    }
  }

  /// 下载按钮（预览上下文才出现，与「刷新」并列在右上角）。
  List<Widget> _previewDownloadActions() {
    if (!_inPreview) return const [];
    return [
      IconButton(
        key: const Key('sf-download'),
        tooltip: L10n.t('下载', 'Download'),
        icon: _downloading
            ? const SizedBox(
                width: 20,
                height: 20,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            : const Icon(Icons.download_outlined),
        onPressed: _downloading ? null : _downloadPreview,
      ),
    ];
  }

  /// 文件查看器顶部的「提交历史」入口；能力缺失时隐藏。
  List<Widget> _historyActions() {
    if (!_fileHistoryAvailable) return const [];
    return [
      IconButton(
        key: const Key('sf-history'),
        tooltip: widget.selectionMode
            ? L10n.t('选择此文件', 'Choose this file')
            : L10n.t('提交历史', 'Commit history'),
        icon: Icon(widget.selectionMode ? Icons.check : Icons.history),
        onPressed: _openFileHistory,
      ),
    ];
  }

  @override
  void dispose() {
    _c.removeListener(_onChange);
    if (_ownsController) _c.dispose();
    super.dispose();
  }

  void _onChange() {
    if (mounted) setState(() {});
  }

  /// 页面内部还有"上一层"可回吗（预览中，或已下钻到子目录）。
  ///
  /// 与同栏的 Git 页面（git_browser_sheet.dart 的 PopScope/_back）保持一致的
  /// 「返回是往回走一层，而不是直接离开」范式；此前没有这层拦截，右滑会在
  /// 任意深度直接退出整个页面，用户丢掉已下钻的层级。
  bool get _hasInnerLevel =>
      _c.stage == BrowseStage.preview || (_c.root.isNotEmpty && !_c.atRoot);

  /// 系统返回（手势/返回键）触发的"往回走一层"。
  ///
  /// 只在 [_hasInnerLevel] 为真时被调用：退出预览 → 逐级返回上级目录。
  /// 已经在浏览根时 canPop 为真，交给系统正常退出，不会走到这里。
  void _handleBack() {
    if (_c.stage == BrowseStage.preview) {
      _c.closePreview();
    } else if (_c.root.isNotEmpty && !_c.atRoot) {
      _c.goUp();
    }
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: !_hasInnerLevel,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && mounted) _handleBack();
      },
      child: Scaffold(
        appBar: AppBar(
          title: Text(
            widget.selectionMode
                ? L10n.t('选择文件', 'Choose file')
                : L10n.t('文件', 'Files'),
          ),
          actions: [
            ..._previewDownloadActions(),
            IconButton(
              key: const Key('sf-refresh'),
              icon: const Icon(Icons.refresh),
              tooltip: L10n.t('刷新', 'Refresh'),
              onPressed: () => _c.refresh(),
            ),
          ],
        ),
        body: SafeArea(child: _body()),
      ),
    );
  }

  Widget _body() {
    switch (_c.stage) {
      case BrowseStage.error:
        // 已加载过内容时保留它（只提示原因），避免刷新失败让页面变空。
        if (_c.dirs.isNotEmpty || _c.files.isNotEmpty) {
          return Column(
            children: [
              _errorBanner(),
              Expanded(child: _listing()),
            ],
          );
        }
        return _errorPane();
      case BrowseStage.loading:
        // 文件预览加载态：保留 in-content 返回按钮（目录加载仍用整页 spinner）。
        if (_c.previewPath.isNotEmpty) {
          return GitFileViewer(
            key: const Key('sf-preview'),
            mode: GitFileViewerMode.content,
            path: _c.previewPath,
            loading: true,
            leading: _previewBackButton(),
            topActions: _historyActions(),
            keys: const GitFileViewerKeys(
              prefix: 'sf-preview',
              modePrefix: 'sf',
            ),
          );
        }
        return const Center(child: CircularProgressIndicator());
      case BrowseStage.listing:
        return _listing();
      case BrowseStage.preview:
        return _preview();
    }
  }

  // ── 目录列表 ──
  Widget _listing() {
    return Column(
      key: const Key('sf-listing'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _rootBar(),
        _breadcrumbBar(),
        if (_c.hiddenCount > 0) _truncationNotice(),
        const Divider(height: 1),
        Expanded(
          child: ListView(
            children: [
              for (final d in _c.dirs)
                ListTile(
                  key: Key('sf-dir-$d'),
                  leading: const Icon(Icons.folder, size: 20),
                  title: Text(d),
                  onTap: () => _c.openDir(d),
                ),
              for (final f in _c.files)
                ListTile(
                  key: Key('sf-file-$f'),
                  leading: const Icon(Icons.description_outlined, size: 20),
                  title: Text(f),
                  onTap: () => _c.openFile(f),
                ),
              if (_c.dirs.isEmpty && _c.files.isEmpty)
                Padding(
                  padding: const EdgeInsets.all(24),
                  child: Text(
                    L10n.t('这个目录是空的', 'This directory is empty'),
                    style: TextStyle(color: DshColors.ink3(context)),
                  ),
                ),
            ],
          ),
        ),
      ],
    );
  }

  /// 浏览根提示：会话工作目录。只读展示——浏览范围由会话决定，不在这里切换。
  Widget _rootBar() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 10, 12, 2),
      child: Row(
        key: const Key('sf-root'),
        children: [
          Icon(Icons.work_outline, size: 16, color: DshColors.ink3(context)),
          const SizedBox(width: 6),
          Expanded(
            child: Text(
              _c.root,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context)),
            ),
          ),
        ],
      ),
    );
  }

  Widget _breadcrumbBar() {
    final crumbs = _c.breadcrumbs;
    return SizedBox(
      height: 40,
      child: ListView(
        key: const Key('sf-breadcrumb'),
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 12),
        children: [
          for (var i = 0; i < crumbs.length; i++) ...[
            if (i > 0)
              Icon(
                Icons.chevron_right,
                size: 16,
                color: DshColors.ink3(context),
              ),
            TextButton(
              key: Key('sf-crumb-${crumbs[i].path}'),
              onPressed: i == crumbs.length - 1
                  ? null
                  : () => _c.jumpTo(crumbs[i].path),
              child: Text(crumbs[i].label),
            ),
          ],
        ],
      ),
    );
  }

  Widget _truncationNotice() {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
      child: Text(
        L10n.t(
          '条目较多，仅显示前 ${_c.dirs.length + _c.files.length} 项，共 ${_c.totalEntries} 项',
          'Many entries: showing first ${_c.dirs.length + _c.files.length} of ${_c.totalEntries}',
        ),
        key: const Key('sf-truncated-dir'),
        style: TextStyle(fontSize: 12, color: DshColors.warn(context)),
      ),
    );
  }

  // ── 文件预览 ──
  //
  // 渲染交给统一的 GitFileViewer（issue #42）：本页只保留「取数 + 返回目录」的
  // 适配职责；Markdown 切换、行号、横向滚动与复制等交互由组件统一提供。
  Widget _preview() {
    final v = _c.preview;
    if (v is PreviewUnavailable) {
      // issue #97：不可预览不再只给一句提示——展示文件信息卡（类型/大小/
      // 修改时间/前 64 字节 hexdump + 下载），用户能分辨「文件坏了」还是
      // 「格式不支持预览」。返回与提交历史入口保持不变。
      final info = _c.previewInfo;
      if (info != null) {
        final fallback = FileInfoCard(
          key: const Key('sf-preview'),
          info: info,
          onDownload: _downloadPreview,
          downloading: _downloading,
          leading: _c.previewMedia == null ? _previewBackButton() : null,
          topActions: _c.previewMedia == null ? _historyActions() : const [],
          keys: const FileInfoKeys(prefix: 'sf-preview'),
        );
        final data = _c.previewMedia;
        if (data == null) return fallback;
        final content = isPdf(_c.previewName)
            ? PdfPreview(key: ObjectKey(data), bytes: data, fallback: fallback)
            : InteractiveViewer(
                key: const Key('sf-preview-image'),
                maxScale: 8,
                child: Center(
                  child: Image(
                    image: ResizeImage(
                      MemoryImage(data),
                      width: 2048,
                      height: 2048,
                      policy: ResizeImagePolicy.fit,
                    ),
                    fit: BoxFit.contain,
                    errorBuilder: (_, _, _) => fallback,
                  ),
                ),
              );
        return Column(
          children: [
            Row(
              children: [
                _previewBackButton(),
                Expanded(
                  child: Text(
                    _c.previewName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                ..._historyActions(),
              ],
            ),
            Expanded(child: content),
          ],
        );
      }
      return GitFileViewer(
        key: const Key('sf-preview'),
        mode: GitFileViewerMode.content,
        path: _c.previewPath,
        notice: v.reason,
        leading: _previewBackButton(),
        topActions: _historyActions(),
        keys: const GitFileViewerKeys(prefix: 'sf-preview', modePrefix: 'sf'),
      );
    }
    if (v is! PreviewText) {
      return const Center(child: CircularProgressIndicator());
    }
    return GitFileViewer(
      key: const Key('sf-preview'),
      mode: GitFileViewerMode.content,
      path: _c.previewPath,
      content: v.text,
      imageLoader: documentImages(
        _c.apiClient,
        widget.sessionId,
        _c.previewPath,
      ),
      encodingLabel: v.encodingLabel,
      truncated: v.truncated,
      truncatedMessage: L10n.t(
        '文件较大，仅显示前 ${v.bytesShown ~/ 1024} KiB',
        'File is large: showing first ${v.bytesShown ~/ 1024} KiB',
      ),
      leading: _previewBackButton(),
      topActions: _historyActions(),
      keys: const GitFileViewerKeys(prefix: 'sf-preview', modePrefix: 'sf'),
    );
  }

  Widget _previewBackButton() => IconButton(
    key: const Key('sf-preview-back'),
    icon: const Icon(Icons.arrow_back),
    tooltip: L10n.t('返回目录', 'Back to directory'),
    onPressed: () => _c.closePreview(),
  );

  // ── 错误 ──
  Widget _errorBanner() {
    return Container(
      width: double.infinity,
      color: DshColors.brandSoft(context),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      child: Row(
        children: [
          Expanded(
            child: Text(
              _c.errorReason,
              key: const Key('sf-error-banner'),
              style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context)),
            ),
          ),
          TextButton(
            key: const Key('sf-retry'),
            onPressed: () => _c.retry(),
            child: Text(L10n.t('重试', 'Retry')),
          ),
        ],
      ),
    );
  }

  Widget _errorPane() {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              Icons.folder_off_outlined,
              size: 40,
              color: DshColors.ink3(context),
            ),
            const SizedBox(height: 12),
            Text(
              _c.errorReason,
              key: const Key('sf-error'),
              textAlign: TextAlign.center,
              style: TextStyle(color: DshColors.ink2(context)),
            ),
            const SizedBox(height: 16),
            FilledButton(
              key: const Key('sf-retry'),
              onPressed: () => _c.retry(),
              child: Text(L10n.t('重试', 'Retry')),
            ),
          ],
        ),
      ),
    );
  }
}
