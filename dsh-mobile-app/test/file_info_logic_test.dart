// issue #97（Phase 1）：文件信息页的纯逻辑单测。
//
// 覆盖 hexdump 对齐、大小/时间格式化（含 null 降级）、MIME 推断与降级、
// 前缀响应 → FileInfoData 的快照（只保留前 64 字节）以及不可预览原因的本地化。

import 'dart:typed_data';

import 'package:dsh_mobile_app/download.dart';
import 'package:dsh_mobile_app/file_info.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/session_files_logic.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('hexDumpLines', () {
    test('经典 hexdump：偏移 + 两列十六进制 + ASCII 列', () {
      final lines = hexDumpLines(List.generate(20, (i) => i));

      expect(lines, hasLength(2));
      expect(
        lines[0],
        '00000000  00 01 02 03 04 05 06 07  08 09 0a 0b 0c 0d 0e 0f  '
        '|................|',
      );
      // 不足一行的部分用空格补齐：ASCII 列仍对齐（`|` 在同一列）。
      expect(lines[1], startsWith('00000010  10 11 12 13 '));
      expect(lines[1], endsWith('|....|'));
      expect(lines[1].indexOf('|'), lines[0].indexOf('|'));
    });

    test('只取前 64 字节（不把整个文件塞进内存）', () {
      final lines = hexDumpLines(
        List.generate(4096, (i) => i & 0xff),
      );
      expect(lines, hasLength(4));
      expect(lines.last, startsWith('00000030 '));
    });

    test('控制字符与非 ASCII 显示为点，可打印 ASCII 原样保留', () {
      final lines = hexDumpLines([0x00, 0x1f, 0x20, 0x7e, 0x7f, 0xff]);
      expect(lines.single, endsWith('|.. ~..|'));
    });

    test('空字节返回空行列表；上限为 0 时也不崩', () {
      expect(hexDumpLines(const []), isEmpty);
      expect(hexDumpLines(const [1, 2, 3], limit: 0), isEmpty);
    });
  });

  group('formatFileSize', () {
    test('null 降级为未知大小（本地化文案由调用方传入）', () {
      expect(formatFileSize(null), '未知大小');
      expect(
        formatFileSize(null, byteUnit: 'bytes', unknown: 'Unknown size'),
        'Unknown size',
      );
    });

    test('小于 1 KiB 只给精确字节数，不重复人类可读部分', () {
      expect(formatFileSize(0), '0 字节');
      expect(formatFileSize(512), '512 字节');
      expect(formatFileSize(1023), '1023 字节');
    });

    test('KiB / MiB / GiB 换算保留精确字节数', () {
      expect(formatFileSize(1024), '1 KiB (1024 字节)');
      expect(formatFileSize(1536), '1.5 KiB (1536 字节)');
      expect(formatFileSize(1024 * 1024), '1 MiB (1048576 字节)');
      expect(
        formatFileSize(1024 * 1024 * 1024 * 2),
        '2 GiB (2147483648 字节)',
      );
      expect(
        formatFileSize(2048, byteUnit: 'bytes'),
        '2 KiB (2048 bytes)',
      );
    });
  });

  group('formatFileMtime', () {
    test('毫秒时间戳按本地时间格式化为 yyyy-MM-dd HH:mm', () {
      final local = DateTime(2026, 3, 4, 5, 6);
      expect(
        formatFileMtime(local.millisecondsSinceEpoch),
        '2026-03-04 05:06',
      );
    });

    test('补零与跨年边界', () {
      final local = DateTime(2025, 12, 31, 23, 9);
      expect(
        formatFileMtime(local.millisecondsSinceEpoch),
        '2025-12-31 23:09',
      );
    });

    test('null 降级为未知', () {
      expect(formatFileMtime(null), '未知');
      expect(formatFileMtime(null, unknown: 'Unknown'), 'Unknown');
    });
  });

  group('MIME 推断', () {
    test('大小写不敏感；未知扩展名与无扩展名返回 null', () {
      expect(fileExtensionOf('A.PNG'), 'png');
      expect(fileExtensionOf('.gitignore'), isNull);
      expect(fileExtensionOf('noext'), isNull);
      expect(fileExtensionOf('ends.'), isNull);

      expect(inferFileMimeFromName('a.PNG'), 'image/png');
      expect(inferFileMimeFromName('a.jpeg'), 'image/jpeg');
      expect(inferFileMimeFromName('notes.md'), 'text/markdown');
      expect(inferFileMimeFromName('report.pdf'), 'application/pdf');
      expect(inferFileMimeFromName('blob.bin'), isNull);
      expect(inferFileMimeFromName('noext'), isNull);
    });

    test('服务端 MIME 优先；octet-stream 视为缺失后按扩展名推断', () {
      expect(
        resolveFileMime(serverMime: 'image/png; charset=binary', name: 'a.bin'),
        'image/png',
      );
      expect(
        resolveFileMime(serverMime: 'application/octet-stream', name: 'a.png'),
        'image/png',
      );
      expect(
        resolveFileMime(serverMime: 'APPLICATION/OCTET-STREAM', name: 'a.bin'),
        isNull,
      );
      expect(resolveFileMime(serverMime: null, name: 'a.pdf'), 'application/pdf');
    });
  });

  group('FileInfoData.fromPrefix', () {
    test('取 total/Last-Modified/类型，只保留前 64 字节', () {
      final bytes = Uint8List.fromList(List.generate(200, (i) => i & 0xff));
      final info = FileInfoData.fromPrefix(
        name: 'a.dat',
        displayPath: 'out/a.dat',
        prefix: DownloadPrefix(
          bytes: bytes,
          total: 999,
          contentType: 'application/octet-stream',
          lastModifiedMs: 1767225600000,
        ),
        notice: '二进制',
      );

      expect(info.name, 'a.dat');
      expect(info.displayPath, 'out/a.dat');
      expect(info.sizeBytes, 999);
      expect(info.mtimeMs, 1767225600000);
      expect(info.mime, isNull);
      expect(info.headBytes, hasLength(64));
      expect(info.headBytes!.first, 0);
      expect(info.headBytes![63], 63);
      expect(info.notice, '二进制');
    });

    test('文件不足 64 字节时全部保留；读取失败字段为 null', () {
      final info = FileInfoData.fromPrefix(
        name: 'tiny.txt',
        prefix: DownloadPrefix(bytes: Uint8List.fromList([1, 2, 3])),
      );
      expect(info.headBytes, [1, 2, 3]);
      expect(info.sizeBytes, isNull);
      expect(info.mtimeMs, isNull);
      expect(info.mime, 'text/plain');

      final failed = FileInfoData.fromPrefix(
        name: 'broken.bin',
        prefix: DownloadPrefix(bytes: Uint8List(0)),
      );
      expect(failed.headBytes, isEmpty);
      expect(failed.mime, isNull);
    });
  });

  group('previewUnavailableReason', () {
    tearDown(() => L10n.lang = 'zh');

    test('按 kind 给本地化文案，不是后端中文直出', () {
      expect(
        previewUnavailableReason(
          const PreviewUnavailable(
            '二进制文件，无法以文本预览',
            kind: PreviewUnavailableKind.binary,
          ),
        ),
        contains('二进制'),
      );
      L10n.lang = 'en';
      expect(
        previewUnavailableReason(
          const PreviewUnavailable(
            '二进制文件，无法以文本预览',
            kind: PreviewUnavailableKind.binary,
          ),
        ),
        'Binary file: no text preview',
      );
      expect(
        previewUnavailableReason(
          const PreviewUnavailable(
            'GB18030 文件：系统解码失败',
            kind: PreviewUnavailableKind.gb18030,
          ),
        ),
        contains('GB18030'),
      );
      // 未分类原因保留后端文案（兜底，不丢诊断信息）。
      expect(
        previewUnavailableReason(const PreviewUnavailable('自定义原因')),
        '自定义原因',
      );
    });
  });
}
