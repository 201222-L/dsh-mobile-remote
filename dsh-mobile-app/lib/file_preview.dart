// issue #97（Phase 1）：预览判定的**统一入口**。
//
// 背景：轮末文件预览页与会话文件浏览页原本各写一份「检测编码 → GB18030 走平台
// 解码 → buildPreview」的流程，两处一旦漂移就会出现「同一个文件在两个入口一个
// 能预览、一个说二进制」。这里把流程收敛成 [resolvePreviewVerdict] 一处，两个
// 页面只负责取前缀字节并渲染结果。
//
// 二进制判定本身仍在纯逻辑层（[detectPreviewEncoding]/[buildPreview]），本文件
// 只补平台通道（GB18030 解码）与降级。

import 'package:flutter/services.dart';

import 'session_files_logic.dart';

/// GB18030 解码用的原生通道（`dsh/files` `decodeText`）。
const MethodChannel filePreviewChannel = MethodChannel('dsh/files');

/// 判定一段前缀字节能否以文本预览；GB18030 走平台解码，失败降级为不可预览。
///
/// 文本/图片的正常预览路径不受影响：图片由调用方按扩展名先行判定，不进入这里。
Future<PreviewVerdict> resolvePreviewVerdict(
  Uint8List bytes, {
  bool truncated = false,
}) async {
  final encoding = detectPreviewEncoding(bytes);
  if (encoding != PreviewEncoding.gb18030) {
    return buildPreview(bytes, encoding: encoding, truncated: truncated);
  }
  try {
    final text = await filePreviewChannel.invokeMethod<String>('decodeText', {
      'bytes': bytes,
      'charset': 'GB18030',
    });
    if (text == null) throw StateError('empty decode result');
    return PreviewText(
      text: text,
      truncated: truncated,
      bytesShown: bytes.length,
      encodingLabel: previewEncodingLabel(PreviewEncoding.gb18030),
    );
  } catch (_) {
    return const PreviewUnavailable(
      'GB18030 文件：系统解码失败',
      kind: PreviewUnavailableKind.gb18030,
    );
  }
}
