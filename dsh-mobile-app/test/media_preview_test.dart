import 'dart:convert';
import 'dart:typed_data';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/file_preview.dart';
import 'package:dsh_mobile_app/media_preview.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final pixel = base64Decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvXYwAAAABJRU5ErkJggg==',
  );
  test('Markdown 图片只通过当前会话读取，处理 Windows 路径且不会请求外部地址', () async {
    final calls = <http.Request>[];
    final api =
        Api(
            client: MockClient((req) async {
              calls.add(req);
              return http.Response.bytes(pixel, 200);
            }),
          )
          ..baseUrl = 'https://host.test'
          ..token = 'secret';
    final load = documentImages(api, 'test', r'C:\work\docs\index.md');
    await load('assets/img%202.png');
    await load('assets/img%202.png');
    for (final path in [
      '//outside.test/secret',
      'https://external/img.png',
      '/root/secret',
      'file:///etc/passwd',
      r'\\host\share',
      '%2Fdoc.png',
    ]) {
      await expectLater(load(path), throwsFormatException);
    }
    expect(calls, hasLength(1));
    expect(calls.single.url.queryParameters, {
      'sessionId': 'test',
      'path': 'C:/work/docs/assets/img 2.png',
    });
    expect(calls.single.headers['x-mobile-token'], 'secret');
    api.invalidateConnection();
    await expectLater(load('assets/img%202.png'), throwsFormatException);
    expect(calls, hasLength(1));
  });

  testWidgets('PDF 按需翻页，平台无法解析时回到文件信息卡', (tester) async {
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    final pages = <int>[];
    messenger.setMockMethodCallHandler(filePreviewChannel, (call) async {
      expect(call.method, 'pdfPage');
      final index = call.arguments['page'] as int;
      pages.add(index);
      if (index == 2) return null;
      return {'count': 3, 'png': pixel};
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(filePreviewChannel, null),
    );
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PdfPreview(
            bytes: Uint8List.fromList(utf8.encode('%PDF-1.7')),
            fallback: const Text('download'),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('1 / 3'), findsOneWidget);
    await tester.tap(find.byIcon(Icons.chevron_right));
    await tester.pumpAndSettle();
    expect(find.text('2 / 3'), findsOneWidget);
    await tester.tap(find.byIcon(Icons.chevron_right));
    await tester.pumpAndSettle();
    expect(find.text('download'), findsOneWidget);
    expect(pages, [0, 1, 2]);
  });
}
