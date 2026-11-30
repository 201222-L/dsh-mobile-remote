// issue #97（Phase 1）：不可预览文件的「文件信息卡」。
//
// 背景：预览判定失败（二进制 / GB18030 解码失败 / 图片解码失败或过大）时，旧界面
// 只有一句「无法预览」，用户分不清是文件坏了还是格式不支持。这里给出可核对的
// 事实：文件名、类型、大小、修改时间、前 64 字节 hexdump，并附下载按钮——入口
// 只有一个：能预览就预览，想存下来就点下载。
//
// 组件只做展示（数据由取数侧按前缀响应构造 [FileInfoData]），不重新拉取文件；
// 头部（返回按钮 / 提交历史）与 [GitFileViewer] 同款注入方式，两个预览页共用。

import 'package:flutter/material.dart';

import '../file_info.dart';
import '../l10n.dart';
import '../theme.dart';

/// 文件信息卡的 Key 集合；沿用 `sf-*` / `turn-file-*` 前缀习惯。
class FileInfoKeys {
  const FileInfoKeys({this.prefix = 'file-info'});

  final String prefix;

  /// 「文件信息」标题。
  Key get title => Key('$prefix-info');

  /// hexdump 文本（读取失败时为空态文案）。
  Key get hex => Key('$prefix-hex');

  /// 空文件说明。
  Key get empty => Key('$prefix-empty');

  /// 不可预览原因（旧键名 `*-unavailable` 保持兼容）。
  Key get notice => Key('$prefix-unavailable');

  /// 卡片底部的下载按钮。
  Key get download => Key('$prefix-download');
}

/// 不可预览文件的文件信息卡：元数据 + hexdump + 下载按钮。
class FileInfoCard extends StatelessWidget {
  const FileInfoCard({
    super.key,
    required this.info,
    required this.onDownload,
    this.downloading = false,
    this.leading,
    this.topActions = const <Widget>[],
    this.keys = const FileInfoKeys(),
  });

  final FileInfoData info;

  /// 下载回调（父页面负责真正的下载 + toast）。
  final VoidCallback onDownload;

  /// 下载进行中：按钮显示转圈并禁用，避免重复触发。
  final bool downloading;

  /// 头栏左侧控件（会话文件浏览的「返回目录」）。
  final Widget? leading;

  /// 头栏右侧操作（会话文件浏览的「提交历史」）。
  final List<Widget> topActions;

  final FileInfoKeys keys;

  bool get _showHeader => leading != null || topActions.isNotEmpty;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (_showHeader) _header(context),
        if (_showHeader) const Divider(height: 1),
        Expanded(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(12, 12, 12, 24),
            children: [_card(context)],
          ),
        ),
      ],
    );
  }

  /// 与 [GitFileViewer] 同款头栏：头栏在任何状态都保持可见（返回/历史入口不丢）。
  Widget _header(BuildContext context) {
    final path = info.displayPath.isEmpty ? info.name : info.displayPath;
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 4, 4, 4),
      child: Row(
        children: [
          ?leading,
          Expanded(
            child: Text(
              path,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context)),
            ),
          ),
          ...topActions,
        ],
      ),
    );
  }

  Widget _card(BuildContext context) {
    final ink = DshColors.ink(context);
    final ink3 = DshColors.ink3(context);
    final name = info.name.isEmpty
        ? (info.displayPath.isEmpty ? '—' : info.displayPath)
        : info.name;
    return Card(
      elevation: 0,
      margin: EdgeInsets.zero,
      color: DshColors.brandSoft(context),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: DshColors.line(context)),
      ),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(Icons.insert_drive_file_outlined, size: 18, color: ink3),
                const SizedBox(width: 8),
                Text(
                  L10n.t('文件信息', 'File info'),
                  key: keys.title,
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                    color: ink,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              name,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 13, color: ink),
            ),
            _infoRow(context, L10n.t('类型', 'Type'), _typeLabel()),
            _infoRow(
              context,
              L10n.t('大小', 'Size'),
              formatFileSize(
                info.sizeBytes,
                byteUnit: L10n.t('字节', 'bytes'),
                unknown: L10n.t('未知大小', 'Unknown size'),
              ),
            ),
            _infoRow(
              context,
              L10n.t('修改时间', 'Modified'),
              formatFileMtime(info.mtimeMs, unknown: L10n.t('未知', 'Unknown')),
            ),
            if (info.notice != null && info.notice!.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(
                      Icons.info_outline,
                      size: 16,
                      color: DshColors.warn(context),
                    ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text(
                        info.notice!,
                        key: keys.notice,
                        style: TextStyle(
                          fontSize: 12.5,
                          height: 1.4,
                          color: DshColors.warn(context),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            const SizedBox(height: 14),
            Text(
              L10n.t('十六进制（最多 64 字节）', 'Hex dump (first 64 bytes)'),
              style: TextStyle(fontSize: 12, color: ink3),
            ),
            const SizedBox(height: 6),
            _hexBlock(context),
            const SizedBox(height: 16),
            SizedBox(
              width: double.infinity,
              child: FilledButton.tonalIcon(
                key: keys.download,
                onPressed: downloading ? null : onDownload,
                icon: downloading
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.download_outlined, size: 18),
                label: Text(L10n.t('下载', 'Download')),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// 类型行：MIME 优先；没有 MIME 时显示扩展名提示；都没有给「未知类型」。
  String _typeLabel() {
    final mime = info.mime;
    if (mime != null && mime.isNotEmpty) return mime;
    final ext = fileExtensionOf(info.name);
    if (ext == null) return L10n.t('未知类型', 'Unknown type');
    return '${L10n.t('未知类型', 'Unknown type')}（.$ext）';
  }

  Widget _infoRow(BuildContext context, String label, String value) {
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 76,
            child: Text(
              label,
              style: TextStyle(fontSize: 12.5, color: DshColors.ink3(context)),
            ),
          ),
          Expanded(
            child: Text(
              value,
              style: TextStyle(fontSize: 12.5, color: DshColors.ink(context)),
            ),
          ),
        ],
      ),
    );
  }

  /// 前 64 字节的 hexdump；写入侧保证只传入这小段，不整个文件进内存。
  Widget _hexBlock(BuildContext context) {
    final head = info.headBytes;
    if (head == null) {
      return Text(
        L10n.t('无法读取字节', 'Unable to read bytes'),
        key: keys.hex,
        style: TextStyle(fontSize: 12, color: DshColors.ink3(context)),
      );
    }
    if (head.isEmpty) {
      return Text(
        L10n.t('文件为空（0 字节）', 'Empty file (0 bytes)'),
        key: keys.empty,
        style: TextStyle(fontSize: 12, color: DshColors.ink3(context)),
      );
    }
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: DshColors.line(context)),
      ),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Text(
          hexDumpLines(head).join('\n'),
          key: keys.hex,
          style: TextStyle(
            fontFamily: 'monospace',
            fontSize: 11,
            height: 1.45,
            color: DshColors.ink2(context),
          ),
        ),
      ),
    );
  }
}
