// issue #53（§6.23 / issue 正文 §5）：按轮末记录坐标打开的全屏文件预览页。
//
// 取数只经 `/m/api/turn-file?sessionId&kind&seq&index`——客户端**不提交路径**，
// 服务端从会话记录解析。文本复用 GitFileViewer（行号/Markdown/复制），图片用
// Image.memory + 缩放手势；失败给原因 + 重试。
//
// issue #97（Phase 1）：下载动作收进本页——右上角常驻「下载」；不可预览
// （二进制 / GB18030 解码失败 / 图片解码失败或过大）时展示文件信息卡（类型、
// 大小、修改时间、前 64 字节 hexdump + 下载），不再只给一句「无法预览」。
//
// 返回用普通 pop：本页不持有会话滚动/折叠状态，ChatScreen 在下面保持原状。

import 'dart:typed_data';

import 'package:flutter/material.dart';

import '../api.dart';
import '../download.dart';
import '../file_info.dart';
import '../file_preview.dart';
import '../l10n.dart';
import '../media_preview.dart';
import '../session_files_logic.dart';
import '../theme.dart';
import '../turn_file_actions.dart';
import '../turn_tail.dart';
import '../widgets/file_info_card.dart';
import '../widgets/git_file_viewer.dart';

/// 图片预览上限：图片不能按文本 256 KiB 截断（会解码失败），单独给 8 MiB；
/// 超过时显示"图片过大"而不是渲染半张图。
const int kTurnTailImagePreviewLimit = 8 * 1024 * 1024;

class TurnFilePreviewScreen extends StatefulWidget {
  const TurnFilePreviewScreen({
    super.key,
    required this.api,
    required this.coordinate,
    required this.display,
    required this.name,
  }) : absolutePath = null;

  /// issue #83：按**用户确认过的绝对路径**打开预览（非轮末记录坐标）。
  ///
  /// 只应在本页打开前由用户显式确认；不在渲染阶段探测/预加载。
  const TurnFilePreviewScreen.path({
    super.key,
    required this.api,
    required String path,
    required this.display,
    required this.name,
  }) : coordinate = null,
       absolutePath = path;

  final Api api;

  /// 轮末记录坐标；与 [absolutePath] 二选一。
  final TurnFileCoordinate? coordinate;

  /// 用户确认后的绝对路径；与 [coordinate] 二选一。
  final String? absolutePath;

  /// 展示路径（`display`，工作区外通常是 basename）。
  final String display;

  /// 文件名（用于图片判定与下载命名）。
  final String name;

  @override
  State<TurnFilePreviewScreen> createState() => _TurnFilePreviewScreenState();
}

class _TurnFilePreviewScreenState extends State<TurnFilePreviewScreen> {
  bool _loading = true;
  String? _error;
  Uint8List? _imageBytes;
  Uint8List? _pdfBytes;
  PreviewVerdict? _preview;
  bool _imageTooLarge = false;

  /// 图片解码失败（errorBuilder 触发）：下一帧切到文件信息卡。
  bool _imageDecodeFailed = false;

  /// issue #97：不可预览时的文件信息快照（类型/大小/mtime/前 64 字节）。
  FileInfoData? _info;

  /// issue #97：下载进行中（右上角按钮转圈 + 防重复触发）。
  bool _downloading = false;

  bool get _isImage => isPreviewableImageName(widget.name);

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<DownloadPrefix> _prefix(int maxBytes) {
    final path = widget.absolutePath;
    if (path != null) return widget.api.downloadFilePrefix(path, maxBytes);
    return widget.api.turnFilePrefix(widget.coordinate!, maxBytes);
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
      _imageTooLarge = false;
      _imageDecodeFailed = false;
      _info = null;
    });
    try {
      if (isPdf(widget.name)) {
        final prefix = await _prefix(previewMediaLimit + 1);
        final over =
            prefix.truncated || prefix.bytes.length > previewMediaLimit;
        _pdfBytes = over ? null : prefix.bytes;
        _preview = const PreviewUnavailable('PDF');
        _info = FileInfoData.fromPrefix(
          name: widget.name,
          displayPath: widget.display,
          prefix: prefix,
          notice: over
              ? L10n.t(
                  'PDF 超过 8 MiB，下载后查看',
                  'PDF over 8 MiB. Download to view.',
                )
              : L10n.t(
                  '无法预览此 PDF，可下载后查看',
                  'PDF preview unavailable. Download to view.',
                ),
        );
      } else if (_isImage) {
        final prefix = await _prefix(kTurnTailImagePreviewLimit);
        final total = prefix.total;
        if (total != null && total > prefix.bytes.length) {
          _imageTooLarge = true;
          _info = FileInfoData.fromPrefix(
            name: widget.name,
            displayPath: widget.display,
            prefix: prefix,
            notice: L10n.t(
              '图片过大，无法在手机预览（${_formatBytes(total)}）',
              'Image too large to preview (${_formatBytes(total)})',
            ),
          );
        } else {
          _imageBytes = prefix.bytes;
          // 图片正常预览时不展示，但解码失败要用同一份元数据转文件信息卡。
          _info = FileInfoData.fromPrefix(
            name: widget.name,
            displayPath: widget.display,
            prefix: prefix,
          );
        }
      } else {
        final prefix = await _prefix(kPreviewByteLimit);
        final verdict = await resolvePreviewVerdict(
          prefix.bytes,
          truncated: prefix.truncated,
        );
        _preview = verdict;
        if (verdict is PreviewUnavailable) {
          _info = FileInfoData.fromPrefix(
            name: widget.name,
            displayPath: widget.display,
            prefix: prefix,
            notice: previewUnavailableReason(verdict),
          );
        }
      }
      _loading = false;
    } catch (e) {
      _loading = false;
      _error = L10n.t('无法读取文件：$e', 'Cannot read file: $e');
    }
    if (mounted) setState(() {});
  }

  /// issue #97：下载到手机（与「⋮ → 保存到手机」同一链路），失败明确报错。
  Future<void> _download() async {
    if (_downloading) return;
    setState(() => _downloading = true);
    try {
      await savePreviewFileToPhone(
        context,
        api: widget.api,
        coordinate: widget.coordinate,
        absolutePath: widget.absolutePath,
        name: widget.name,
      );
    } finally {
      if (mounted) setState(() => _downloading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text(
          widget.display.isEmpty ? widget.name : widget.display,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        actions: [
          IconButton(
            key: const Key('turn-file-download'),
            tooltip: L10n.t('下载', 'Download'),
            icon: _downloading
                ? const SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.download_outlined),
            onPressed: _downloading ? null : _download,
          ),
        ],
      ),
      body: SafeArea(child: _body()),
    );
  }

  Widget _body() {
    if (_isImage) {
      // issue #97：解码失败 → 文件信息卡（可区分「图片坏了」和「不支持预览」）。
      if (_imageDecodeFailed) return _infoBody();
      return _imageBody();
    }
    final pdf = _pdfBytes;
    if (pdf != null && !_loading && _error == null) {
      return PdfPreview(key: ObjectKey(pdf), bytes: pdf, fallback: _infoBody());
    }
    final verdict = _preview;
    if (_loading || verdict == null) {
      return GitFileViewer(
        key: const Key('turn-file-preview'),
        mode: GitFileViewerMode.content,
        path: widget.display,
        loading: _loading,
        error: _loading ? null : _error,
        onRetry: _load,
        keys: const GitFileViewerKeys(prefix: 'turn-file-preview'),
      );
    }
    if (verdict is PreviewUnavailable) {
      return _infoBody();
    }
    final text = verdict as PreviewText;
    return GitFileViewer(
      key: const Key('turn-file-preview'),
      mode: GitFileViewerMode.content,
      path: widget.display,
      content: text.text,
      imageLoader: widget.coordinate == null
          ? null
          : documentImages(
              widget.api,
              widget.coordinate!.sessionId,
              widget.display,
            ),
      encodingLabel: text.encodingLabel,
      truncated: text.truncated,
      truncatedMessage: L10n.t(
        '文件较大，仅显示前 ${text.bytesShown ~/ 1024} KiB',
        'File is large: showing first ${text.bytesShown ~/ 1024} KiB',
      ),
      keys: const GitFileViewerKeys(prefix: 'turn-file-preview'),
    );
  }

  /// 不可预览时的文件信息卡（卡片底部同样有下载按钮，复用同一回调）。
  Widget _infoBody() {
    final raw = _info;
    if (raw == null) {
      return const Center(child: CircularProgressIndicator());
    }
    final info = _imageDecodeFailed
        ? raw.withNotice(L10n.t('图片解码失败', 'Failed to decode image'))
        : raw;
    return FileInfoCard(
      key: const Key('turn-file-preview'),
      info: info,
      onDownload: _download,
      downloading: _downloading,
      keys: const FileInfoKeys(prefix: 'turn-file-preview'),
    );
  }

  Widget _imageBody() {
    if (_loading && _imageBytes == null) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null) {
      return _ImageUnavailable(
        title: widget.display,
        message: _error!,
        onRetry: _load,
      );
    }
    if (_imageTooLarge) {
      return _infoBody();
    }
    final bytes = _imageBytes;
    if (bytes == null) {
      return const Center(child: CircularProgressIndicator());
    }
    return Container(
      color: DshColors.surface(context),
      alignment: Alignment.center,
      child: InteractiveViewer(
        maxScale: 8,
        minScale: 0.5,
        child: Image.memory(
          bytes,
          key: const Key('turn-file-preview-image'),
          fit: BoxFit.contain,
          gaplessPlayback: true,
          errorBuilder: (context, error, stack) {
            // 解码失败发生在 build 阶段：帧末再切到文件信息卡，避免 build 期 setState。
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (mounted && !_imageDecodeFailed) {
                setState(() => _imageDecodeFailed = true);
              }
            });
            return Center(
              child: Icon(
                Icons.broken_image_outlined,
                size: 40,
                color: DshColors.ink2(context),
              ),
            );
          },
        ),
      ),
    );
  }

  static String _formatBytes(int? bytes) {
    if (bytes == null) return '';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(0)} KiB';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MiB';
  }
}

class _ImageUnavailable extends StatelessWidget {
  const _ImageUnavailable({
    required this.title,
    required this.message,
    this.onRetry,
  });

  final String title;
  final String message;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) {
    final ink2 = DshColors.ink2(context);
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.image_not_supported_outlined, size: 40, color: ink2),
            const SizedBox(height: 12),
            Text(
              title,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 14, color: ink2),
            ),
            const SizedBox(height: 6),
            Text(
              message,
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12.5, color: ink2),
            ),
            if (onRetry != null)
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: TextButton(
                  key: const Key('turn-file-preview-retry'),
                  onPressed: onRetry,
                  child: Text(L10n.t('重试', 'Retry')),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
