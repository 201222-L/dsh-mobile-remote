// issue #97（Phase 1）：预览页「下载」与不可预览文件的「文件信息卡」Widget 测试。
//
// 覆盖两个入口：轮末产出物预览页（TurnFilePreviewScreen）与会话文件浏览预览
// （SessionFilesScreen）；都用 MockClient 注入假服务端，走真实 Api 链路。
// 「下载」按钮点击后的真实保存链路（临时文件 + 原生通道）在
// preview_file_download_test.dart 里用普通 test 覆盖（真实文件 IO 不能在
// testWidgets 的假时钟里完成）。

import 'dart:convert';
import 'dart:typed_data';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/file_info.dart';
import 'package:dsh_mobile_app/models.dart';
import 'package:dsh_mobile_app/screens/session_files_screen.dart';
import 'package:dsh_mobile_app/screens/turn_file_preview_screen.dart';
import 'package:dsh_mobile_app/session_files_controller.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:dsh_mobile_app/turn_tail.dart';
import 'package:dsh_mobile_app/widgets/file_info_card.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _coordinate = TurnFileCoordinate(
  sessionId: 's1',
  kind: TurnFileKind.presented,
  seq: 1,
  index: 0,
);

/// 80 字节二进制样本（前 16 字节正好是 00..0f，方便断言 hexdump）。
final _binary = Uint8List.fromList(List.generate(80, (i) => i & 0xff));

Api _api(Future<http.Response> Function(http.Request) handler) => Api(
  client: MockClient(handler),
)..baseUrl = 'http://issue97.test'
 ..path = '/m'
 ..token = '';

Widget _turnPreview(
  Api api, {
  required String name,
  String display = 'out/app.bin',
}) => MaterialApp(
  home: TurnFilePreviewScreen(
    api: api,
    coordinate: _coordinate,
    display: display,
    name: name,
  ),
);

// ── 轮末产出物预览页 ──

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('轮末预览：二进制文件显示文件信息卡、hexdump 与下载按钮', (tester) async {
    final api = _api((request) async {
      return http.Response.bytes(
        _binary,
        200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': '${_binary.length}',
          'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
        },
      );
    });

    await tester.pumpWidget(_turnPreview(api, name: 'app.bin'));
    await tester.pumpAndSettle();

    // 不再只有一句「无法预览」：标题 + 元数据 + hexdump + 下载。
    expect(find.text('文件信息'), findsOneWidget);
    expect(find.byKey(const Key('turn-file-preview-info')), findsOneWidget);
    expect(find.textContaining('00000000'), findsOneWidget);
    expect(find.byKey(const Key('turn-file-preview-hex')), findsOneWidget);
    // 不可预览原因（保留旧键名约定）与大小/类型降级。
    expect(
      find.byKey(const Key('turn-file-preview-unavailable')),
      findsOneWidget,
    );
    expect(find.textContaining('二进制'), findsWidgets);
    expect(find.textContaining('80 字节'), findsOneWidget);
    // 服务端给的是 octet-stream（占位值）→ 回退扩展名提示，仍属「未知类型」。
    expect(find.textContaining('未知类型'), findsOneWidget);
    expect(find.textContaining('（.bin）'), findsOneWidget);

    // 右上角 AppBar 下载 + 卡片底部下载（同一保存链路）。
    expect(find.byKey(const Key('turn-file-download')), findsOneWidget);
    expect(find.byKey(const Key('turn-file-preview-download')), findsOneWidget);
    expect(find.byTooltip('下载'), findsWidgets);
  });

  testWidgets('轮末预览：文本文件不受影响，AppBar 仍有下载按钮', (tester) async {
    final api = _api((request) async {
      return http.Response.bytes(
        utf8.encode('const a = 1;\n'),
        200,
        headers: {
          'content-type': 'text/plain',
          'content-length': '13',
          'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
        },
      );
    });

    await tester.pumpWidget(_turnPreview(api, name: 'a.txt'));
    await tester.pumpAndSettle();

    expect(find.textContaining('const a = 1;'), findsWidgets);
    expect(find.byKey(const Key('turn-file-preview')), findsOneWidget);
    expect(find.byKey(const Key('turn-file-download')), findsOneWidget);
    // 文本/正常预览路径不出现文件信息卡。
    expect(find.text('文件信息'), findsNothing);
    expect(find.byKey(const Key('turn-file-preview-info')), findsNothing);
  });

  testWidgets('轮末预览：图片解码失败转为文件信息卡（类型仍显示 image/png）', (
    tester,
  ) async {
    final broken = Uint8List.fromList([1, 2, 3, 4, 5, 6, 7, 8]);
    final api = _api((request) async {
      return http.Response.bytes(
        broken,
        200,
        headers: {
          'content-type': 'image/png',
          'content-length': '${broken.length}',
        },
      );
    });

    await tester.pumpWidget(_turnPreview(api, name: 'broken.png'));
    await tester.pumpAndSettle();

    expect(find.text('文件信息'), findsOneWidget);
    expect(find.text('image/png'), findsOneWidget);
    expect(find.textContaining('图片解码失败'), findsOneWidget);
    expect(find.byKey(const Key('turn-file-preview-hex')), findsOneWidget);
  });

  testWidgets('文件信息卡：下载按钮触发回调，下载中禁用', (tester) async {
    var taps = 0;
    final info = FileInfoData(
      name: 'a.bin',
      displayPath: 'out/a.bin',
      sizeBytes: 10,
      headBytes: Uint8List.fromList([0x41, 0x42]),
      notice: '二进制文件，无法以文本预览',
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: FileInfoCard(info: info, onDownload: () => taps++),
        ),
      ),
    );

    await tester.tap(find.byKey(const Key('file-info-download')));
    expect(taps, 1);

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: FileInfoCard(
            info: info,
            onDownload: () => taps++,
            downloading: true,
          ),
        ),
      ),
    );
    await tester.tap(find.byKey(const Key('file-info-download')));
    expect(taps, 1, reason: '下载中按钮应禁用，避免重复触发');
  });

  // ── 会话文件浏览预览 ──

  group('会话文件浏览', () {
    testWidgets('二进制预览显示文件信息卡、返回按钮与 AppBar 下载', (tester) async {
      final b = _FilesBackend();
      await _pumpSessionFiles(tester, b.api);

      await tester.tap(find.byKey(const Key('sf-file-photo.png')));
      await tester.pumpAndSettle();

      expect(find.text('文件信息'), findsOneWidget);
      expect(find.byKey(const Key('sf-preview-info')), findsOneWidget);
      // 旧键名保留：二进制不可预览原因仍能找到。
      expect(find.byKey(const Key('sf-preview-unavailable')), findsOneWidget);
      expect(find.text('image/png'), findsOneWidget);
      expect(find.byKey(const Key('sf-preview-hex')), findsOneWidget);
      expect(find.byKey(const Key('sf-preview-back')), findsOneWidget);
      // 卡片底部 + 右上角都提供下载。
      expect(find.byKey(const Key('sf-preview-download')), findsOneWidget);
      expect(find.byKey(const Key('sf-download')), findsOneWidget);
      expect(find.byTooltip('下载'), findsWidgets);

      await tester.tap(find.byKey(const Key('sf-preview-back')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('sf-listing')), findsOneWidget);
    });

    testWidgets('文本预览不出现文件信息卡，AppBar 仍有下载按钮', (tester) async {
      final b = _FilesBackend();
      await _pumpSessionFiles(tester, b.api);

      await tester.tap(find.byKey(const Key('sf-file-notes.txt')));
      await tester.pumpAndSettle();

      expect(find.textContaining('line one'), findsWidgets);
      expect(find.byKey(const Key('sf-preview-source')), findsOneWidget);
      expect(find.byKey(const Key('sf-download')), findsOneWidget);
      expect(find.text('文件信息'), findsNothing);
      expect(find.byKey(const Key('sf-preview-info')), findsNothing);
    });

    testWidgets('目录列表阶段没有下载入口（只在预览上下文出现）', (tester) async {
      final b = _FilesBackend();
      await _pumpSessionFiles(tester, b.api);

      expect(find.byKey(const Key('sf-listing')), findsOneWidget);
      expect(find.byKey(const Key('sf-download')), findsNothing);
    });
  });
}

/// 会话文件浏览的假服务端：photo.png 是二进制，notes.txt 是文本。
class _FilesBackend {
  _FilesBackend() {
    api = Api(client: MockClient(_handle))
      ..baseUrl = 'http://sf-issue97.test'
      ..path = '/m'
      ..token = '';
  }

  late final Api api;

  Future<http.Response> _handle(http.Request request) async {
    final path = request.url.queryParameters['path'] ?? '';
    if (request.url.path == '/m/api/directories') {
      return http.Response(
        jsonEncode({
          'ok': true,
          'path': path,
          'dirs': <String>[],
          'files': ['photo.png', 'notes.txt'],
        }),
        200,
      );
    }
    if (request.url.path == '/m/api/files') {
      if (path.endsWith('photo.png')) {
        final bytes = Uint8List.fromList([
          0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05,
          0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f,
        ]);
        return http.Response.bytes(
          bytes,
          200,
          headers: {
            'content-type': 'image/png',
            'content-length': '${bytes.length}',
            'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
          },
        );
      }
      return http.Response.bytes(
        utf8.encode('line one\nline two\n'),
        200,
        headers: {
          'content-type': 'text/plain',
          'content-length': '18',
        },
      );
    }
    return http.Response('{}', 404);
  }
}

AppStore _store({String sessionId = 's1', String? cwd = '/work'}) {
  final store = AppStore();
  store.sessions = [
    Session(id: sessionId, title: 'S', cwd: cwd, createdAt: 1),
  ];
  return store;
}

Future<void> _pumpSessionFiles(WidgetTester tester, Api api) async {
  final store = _store();
  final c = SessionFilesController(
    store: store,
    sessionId: 's1',
    apiClient: api,
  );
  await tester.pumpWidget(
    MaterialApp(
      home: SessionFilesScreen(
        store: store,
        sessionId: 's1',
        controller: c,
      ),
    ),
  );
  await tester.pumpAndSettle();
}
