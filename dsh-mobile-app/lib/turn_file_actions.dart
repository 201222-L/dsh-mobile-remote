// issue #53（issue 正文 §4）：交付文件行的「⋮」操作——用其他应用打开 / 分享 / 保存到手机。
//
// issue #97（Phase 1）：下载动作收进预览页。预览页右上角与文件信息卡底部的
// 「下载」都复用这里的保存链路——流式下载到临时文件 → 原生 `dsh/files`
// `saveFileFromPath`（Android 10+ 走 content:// 保存目录），不整块进内存。
//
// 下载目标二选一：轮末记录坐标（不提交路径，走 `/turn-file`）或用户确认过的
// 绝对路径（走 `/files`）。

import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';

import 'api.dart';
import 'file_info.dart';
import 'l10n.dart';
import 'toast.dart';
import 'turn_tail.dart';

const MethodChannel _filesChannel = MethodChannel('dsh/files');

/// 交付文件 MIME（原生打开/分享需要；未知按二进制处理）。
String mimeOfTurnFileName(String name) =>
    inferFileMimeFromName(name) ?? 'application/octet-stream';

/// 打开「⋮」操作面板。返回时页面可能已经切换（下载期间），调用方无需处理返回值。
Future<void> showTurnFileActions(
  BuildContext context, {
  required Api api,
  required TurnFileCoordinate coordinate,
  required String name,
}) async {
  final action = await showModalBottomSheet<String>(
    context: context,
    builder: (ctx) => SafeArea(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ListTile(
            dense: true,
            leading: const Icon(Icons.open_in_new, size: 20),
            title: Text(L10n.t('用其他应用打开', 'Open with another app')),
            onTap: () => Navigator.of(ctx).pop('open'),
          ),
          ListTile(
            dense: true,
            leading: const Icon(Icons.share_outlined, size: 20),
            title: Text(L10n.t('分享', 'Share')),
            onTap: () => Navigator.of(ctx).pop('share'),
          ),
          ListTile(
            dense: true,
            leading: const Icon(Icons.download_outlined, size: 20),
            title: Text(L10n.t('保存到手机', 'Save to phone')),
            onTap: () => Navigator.of(ctx).pop('save'),
          ),
          const SizedBox(height: 6),
        ],
      ),
    ),
  );
  if (action == null || !context.mounted) return;
  final messenger = ScaffoldMessenger.maybeOf(context);
  final mime = mimeOfTurnFileName(name);
  try {
    final saved = await downloadPreviewFileToPhone(
      api,
      coordinate: coordinate,
      name: name,
    );
    if (!context.mounted) return;
    if (action == 'save') {
      showToast(
        context,
        saved == null
            ? L10n.t('已保存到手机', 'Saved to phone')
            : L10n.t('已保存到手机：$saved', 'Saved to phone: $saved'),
      );
      return;
    }
    if (saved == null || !saved.startsWith('content://')) {
      // Android 9 及以下保存为应用私有路径，原生 open/share 只接受 content://。
      showToast(
        context,
        L10n.t(
          '已保存到手机（该 Android 版本不支持直接打开/分享）',
          'Saved (open/share unavailable on this Android version)',
        ),
      );
      return;
    }
    final method = action == 'open' ? 'openFile' : 'shareFile';
    await _filesChannel.invokeMethod<dynamic>(method, {
      'uri': saved,
      'mime': mime,
    });
  } catch (e) {
    if (messenger != null && context.mounted) {
      showToast(context, L10n.t('操作失败：$e', 'Action failed: $e'));
    }
  }
}

/// 下载预览中的文件到手机，返回 saved（Android 10+ 为 content:// URI）。
///
/// [coordinate] 与 [absolutePath] 二选一：轮末产出物走 `/turn-file` 坐标，
/// 会话文件浏览/确认路径走 `/files`。与「⋮ → 保存到手机」共用同一条流式下载 +
/// 原生保存链路（保留 Android 10+ content:// 保存语义与 Android 9 私有路径降级）。
///
/// [tempDir] 仅供测试注入临时目录（默认 path_provider 的应用临时目录）；
/// [downloadClient] 仅供测试注入 HTTP 客户端（流式下载默认自建连接）。
Future<String?> downloadPreviewFileToPhone(
  Api api, {
  TurnFileCoordinate? coordinate,
  String? absolutePath,
  required String name,
  Directory? tempDir,
  http.Client? downloadClient,
}) async {
  assert(
    (coordinate == null) != (absolutePath == null),
    'coordinate 与 absolutePath 必须二选一',
  );
  final dir = tempDir ?? await getTemporaryDirectory();
  final safeName = name.isEmpty ? 'file' : name;
  final target = File(
    '${dir.path}/dsh-preview-${DateTime.now().microsecondsSinceEpoch}-$safeName',
  );
  try {
    if (coordinate != null) {
      await api.turnFileToFile(
        coordinate,
        target,
        downloadClient: downloadClient,
      );
    } else {
      await api.downloadFileToFile(
        absolutePath!,
        target,
        downloadClient: downloadClient,
      );
    }
    return await _filesChannel.invokeMethod<String>('saveFileFromPath', {
      'path': target.path,
      'name': safeName,
    });
  } finally {
    try {
      await target.delete();
    } catch (_) {}
  }
}

/// 预览页「下载」入口：显示保存进度，结束后给成功/失败 toast（失败不静默）。
///
/// 不用 `showToast(context, …)` 是因为等下载结束时页面可能已被替换；这里捕获
/// [ScaffoldMessengerState] 再提示，与既有 `showTurnFileActions` 同样的处理。
Future<void> savePreviewFileToPhone(
  BuildContext context, {
  required Api api,
  TurnFileCoordinate? coordinate,
  String? absolutePath,
  required String name,
}) async {
  final messenger = ScaffoldMessenger.maybeOf(context);
  final navigator = Navigator.of(context, rootNavigator: true);
  var dialogOpen = true;
  unawaited(
    showDialog<void>(
      context: context,
      barrierDismissible: false,
      builder: (_) => const _SavingToPhoneDialog(),
    ).then((_) => dialogOpen = false),
  );
  String? saved;
  Object? failure;
  try {
    saved = await downloadPreviewFileToPhone(
      api,
      coordinate: coordinate,
      absolutePath: absolutePath,
      name: name,
    );
  } catch (e) {
    failure = e;
  } finally {
    if (dialogOpen && navigator.mounted) navigator.pop();
  }
  if (messenger == null) return;
  if (failure != null) {
    showToastAt(messenger, L10n.t('保存失败：$failure', 'Save failed: $failure'));
    return;
  }
  showToastAt(
    messenger,
    saved == null || saved.isEmpty
        ? L10n.t('已保存到手机', 'Saved to phone')
        : L10n.t('已保存到手机：$saved', 'Saved to phone: $saved'),
  );
}

/// 保存期间的模态进度提示（不可取消：原生保存是一次性动作）。
class _SavingToPhoneDialog extends StatelessWidget {
  const _SavingToPhoneDialog();

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      key: const Key('preview-save-progress'),
      content: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const SizedBox(
            width: 20,
            height: 20,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
          const SizedBox(width: 14),
          Flexible(
            child: Text(L10n.t('正在保存到手机…', 'Saving to phone…')),
          ),
        ],
      ),
    );
  }
}
