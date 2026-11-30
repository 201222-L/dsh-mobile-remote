// issue #97（Phase 1）：文件信息页的纯逻辑——类型/大小/修改时间格式化、hexdump。
//
// 背景：预览页原本对二进制文件只显示一句「无法预览」，用户无法区分「文件坏了」
// 还是「这个格式不支持预览」。这里集中提供「文件信息卡」需要的纯函数与数据模型，
// 不依赖 Flutter Widget 层（只依赖 dart:typed_data / download 的响应模型），
// 便于单测覆盖 hexdump 对齐、单位换算、时区与 MIME 降级等边界。

import 'dart:typed_data';

import 'download.dart';
import 'l10n.dart';
import 'session_files_logic.dart';

/// 文件信息卡展示的十六进制上限：只取前 64 字节，绝不把整个二进制读进内存。
const int kFileInfoHexLimit = 64;

/// 经典 hexdump 每行字节数（两列各 8 字节 + ASCII 列）。
const int kFileInfoHexBytesPerLine = 16;

/// 扩展名 → MIME 映射（原生打开/分享与文件信息页共用）。
///
/// 只做纯查表，不引入新依赖；未知扩展名返回 null，由调用方决定显示
/// 「未知类型」还是退回 `application/octet-stream`。
const Map<String, String> kFileMimeByExtension = {
  // 图片
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'webp': 'image/webp',
  'gif': 'image/gif',
  'bmp': 'image/bmp',
  'svg': 'image/svg+xml',
  'ico': 'image/x-icon',
  // 文档 / 文本
  'pdf': 'application/pdf',
  'md': 'text/markdown',
  'markdown': 'text/markdown',
  'txt': 'text/plain',
  'log': 'text/plain',
  'json': 'application/json',
  'jsonl': 'application/json',
  'csv': 'text/csv',
  'tsv': 'text/tab-separated-values',
  'html': 'text/html',
  'htm': 'text/html',
  'xml': 'application/xml',
  'yaml': 'application/yaml',
  'yml': 'application/yaml',
  'toml': 'application/toml',
  // 压缩包
  'zip': 'application/zip',
  'gz': 'application/gzip',
  'tar': 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  'rar': 'application/vnd.rar',
  // Office
  'doc': 'application/msword',
  'docx':
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'xls': 'application/vnd.ms-excel',
  'xlsx':
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'ppt': 'application/vnd.ms-powerpoint',
  'pptx':
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // 音视频 / 安装包
  'mp3': 'audio/mpeg',
  'wav': 'audio/wav',
  'ogg': 'audio/ogg',
  'mp4': 'video/mp4',
  'webm': 'video/webm',
  'mov': 'video/quicktime',
  'apk': 'application/vnd.android.package-archive',
};

/// 取文件名的小写扩展名（不含点）；无扩展名或点开头文件返回 null。
String? fileExtensionOf(String name) {
  final dot = name.lastIndexOf('.');
  if (dot <= 0 || dot == name.length - 1) return null;
  return name.substring(dot + 1).toLowerCase();
}

/// 按扩展名推断 MIME；未知返回 null（与 [kFileMimeByExtension] 同源）。
String? inferFileMimeFromName(String name) {
  final ext = fileExtensionOf(name);
  if (ext == null) return null;
  return kFileMimeByExtension[ext];
}

/// 服务端 `Content-Type` 归一：去掉参数并转小写；占位值按「没有」处理。
String? normalizeServerMime(String? raw) {
  if (raw == null) return null;
  final value = raw.split(';').first.trim().toLowerCase();
  if (value.isEmpty || value == 'application/octet-stream') return null;
  return value;
}

/// 统一 MIME 判定：服务端给的语义类型优先，否则按扩展名推断；都没有为 null。
///
/// 服务端 `fileMimeOf` 与 App 一样按扩展名查表，未知扩展名会回
/// `application/octet-stream`——那是「没有类型信息」而不是真正类型，所以降级到
/// 客户端推断（旧宿主/代理没给 `Content-Type` 时同样走这里）。
String? resolveFileMime({String? serverMime, required String name}) =>
    normalizeServerMime(serverMime) ?? inferFileMimeFromName(name);

/// 人类可读大小 + 精确字节数，例如 `1.5 KiB (1536 字节)`。
///
/// 小于 1 KiB 时人类可读部分就是字节数，不重复展示；[byteUnit]/[unknown] 由
/// 调用方传入本地化文案（默认中文）。
String formatFileSize(
  int? bytes, {
  String byteUnit = '字节',
  String unknown = '未知大小',
}) {
  if (bytes == null) return unknown;
  if (bytes < 1024) return '$bytes $byteUnit';
  return '${humanFileSize(bytes)} ($bytes $byteUnit)';
}

/// 人类可读大小（不含精确字节数），如 `1.5 KiB` / `2 MiB`。
String humanFileSize(int bytes) {
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  var value = bytes / 1024;
  var unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return '${_trimTrailingZero(value.toStringAsFixed(1))} ${units[unit]}';
}

String _trimTrailingZero(String fixed) =>
    fixed.endsWith('.0') ? fixed.substring(0, fixed.length - 2) : fixed;

/// 修改时间（毫秒时间戳）→ **本地时间** `yyyy-MM-dd HH:mm`；null 给 [unknown]。
///
/// 服务端的 `Last-Modified` 只有秒级精度；旧插件/代理不返回该头时由调用方降级。
String formatFileMtime(int? mtimeMs, {String unknown = '未知'}) {
  if (mtimeMs == null) return unknown;
  final t = DateTime.fromMillisecondsSinceEpoch(mtimeMs);
  String two(int v) => v.toString().padLeft(2, '0');
  return '${t.year}-${two(t.month)}-${two(t.day)} ${two(t.hour)}:${two(t.minute)}';
}

/// 经典 hexdump 样式的多行文本（issue #97）：偏移 + 两列十六进制 + ASCII 列。
///
/// 每行 [kFileInfoHexBytesPerLine] 字节（两列各 8），只取前 [limit] 字节；
/// 不足一行时用空格补齐，保证 ASCII 列纵向对齐（`|` 固定在同一列）。
/// 控制字符/非 ASCII 一律显示 `.`，避免在终端/手机字体下变成不可见字符。
List<String> hexDumpLines(
  List<int> bytes, {
  int limit = kFileInfoHexLimit,
  int bytesPerLine = kFileInfoHexBytesPerLine,
}) {
  final max = limit <= 0 ? 0 : limit;
  final shown = bytes.length > max ? bytes.sublist(0, max) : bytes;
  final lines = <String>[];
  final half = bytesPerLine ~/ 2;
  for (var offset = 0; offset < shown.length; offset += bytesPerLine) {
    final end = offset + bytesPerLine > shown.length
        ? shown.length
        : offset + bytesPerLine;
    final chunk = shown.sublist(offset, end);
    final hex = StringBuffer();
    final ascii = StringBuffer();
    for (var i = 0; i < bytesPerLine; i++) {
      if (i == half) hex.write(' '); // 两列之间的间隔
      if (i < chunk.length) {
        hex
          ..write(chunk[i].toRadixString(16).padLeft(2, '0'))
          ..write(' ');
        ascii.write(
          chunk[i] >= 0x20 && chunk[i] <= 0x7e
              ? String.fromCharCode(chunk[i])
              : '.',
        );
      } else {
        hex.write('   ');
      }
    }
    lines.add(
      '${offset.toRadixString(16).padLeft(8, '0')}  $hex |$ascii|',
    );
  }
  return lines;
}

/// 文件信息页的数据快照（预览判定失败时由取数侧构造）。
class FileInfoData {
  const FileInfoData({
    required this.name,
    this.displayPath = '',
    this.mime,
    this.sizeBytes,
    this.mtimeMs,
    this.headBytes,
    this.notice,
  });

  /// 从预览前缀响应构造：大小取 `total`，mtime 取 `Last-Modified`，前 64 字节
  /// 从已读前缀里**复制**一小段（不持有 256 KiB / 8 MiB 的大 buffer）。
  factory FileInfoData.fromPrefix({
    required String name,
    String displayPath = '',
    required DownloadPrefix prefix,
    String? notice,
  }) {
    final bytes = prefix.bytes;
    final head = bytes.length > kFileInfoHexLimit
        ? Uint8List.fromList(bytes.sublist(0, kFileInfoHexLimit))
        : Uint8List.fromList(bytes);
    return FileInfoData(
      name: name,
      displayPath: displayPath,
      mime: resolveFileMime(serverMime: prefix.contentType, name: name),
      sizeBytes: prefix.total,
      mtimeMs: prefix.lastModifiedMs,
      headBytes: head,
      notice: notice,
    );
  }

  /// 文件名（不含目录）。
  final String name;

  /// 展示路径（工作区外通常是 basename）。
  final String displayPath;

  /// MIME 类型；null 表示未知（文件信息页显示「未知类型」）。
  final String? mime;

  /// 文件总字节数；服务端没给 `Content-Length`/`Content-Range` 时为 null。
  final int? sizeBytes;

  /// 修改时间（毫秒时间戳，本地展示）；服务端没给 `Last-Modified` 时为 null。
  final int? mtimeMs;

  /// 文件前若干字节；null 表示读取失败（显示「无法读取字节」）。
  final Uint8List? headBytes;

  /// 不可预览的具体原因（二进制 / 图片解码失败 / 图片过大等）。
  final String? notice;

  /// 复制一份并替换 [notice]（图片解码失败时复用同一份元数据快照）。
  FileInfoData withNotice(String? notice) => FileInfoData(
    name: name,
    displayPath: displayPath,
    mime: mime,
    sizeBytes: sizeBytes,
    mtimeMs: mtimeMs,
    headBytes: headBytes,
    notice: notice,
  );
}

/// 不可预览原因的统一本地化文案（两种预览页共用，后端 reason 只做兜底）。
String previewUnavailableReason(PreviewUnavailable verdict) =>
    switch (verdict.kind) {
      PreviewUnavailableKind.binary => L10n.t(
        '二进制文件，无法以文本预览',
        'Binary file: no text preview',
      ),
      PreviewUnavailableKind.gb18030 => L10n.t(
        'GB18030 文本：系统解码失败',
        'GB18030 text: system decoding failed',
      ),
      PreviewUnavailableKind.other => verdict.reason,
    };
