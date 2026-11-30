// issue #97（Phase 1）：预览页「下载」的保存链路单测。
//
// 用真实文件 IO（普通 test，不受 testWidgets 假时钟影响）+ MockClient 假服务端
// + `dsh/files` MockChannel，覆盖两条来源：轮末记录坐标（/turn-file）与
// 会话文件浏览的绝对路径（/files）；以及失败时临时文件仍被清理。

import 'dart:io';

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/turn_file_actions.dart';
import 'package:dsh_mobile_app/turn_tail.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _filesChannel = MethodChannel('dsh/files');

const _coordinate = TurnFileCoordinate(
  sessionId: 's1',
  kind: TurnFileKind.presented,
  seq: 2,
  index: 1,
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  late List<MethodCall> calls;
  late String? savedUri;
  late Object? saveError;
  late Uint8List? savedFileBytes;
  late String? savedFilePath;

  setUp(() {
    calls = [];
    savedUri = 'content://media/external/downloads/97';
    saveError = null;
    savedFileBytes = null;
    savedFilePath = null;
    messenger.setMockMethodCallHandler(_filesChannel, (call) async {
      calls.add(call);
      if (call.method != 'saveFileFromPath') return null;
      final args = Map<String, dynamic>.from(call.arguments as Map);
      final path = args['path'] as String;
      savedFilePath = path;
      // 断言写入的就是下载到的原始字节（原生侧按路径再读一遍）。
      savedFileBytes = File(path).readAsBytesSync();
      final error = saveError;
      if (error != null) throw error;
      return savedUri;
    });
  });

  tearDown(() => messenger.setMockMethodCallHandler(_filesChannel, null));

  Future<Directory> tempDir() async {
    final dir = await Directory.systemTemp.createTemp('dsh-issue97-');
    addTearDown(() async {
      if (await dir.exists()) await dir.delete(recursive: true);
    });
    return dir;
  }

  Api api() => Api()
    ..baseUrl = 'http://download.test'
    ..path = '/m'
    ..token = '';

  http.Client clientWith(
    List<int> bytes, {
    required List<http.Request> requests,
  }) => MockClient((request) async {
    requests.add(request);
    return http.Response.bytes(
      bytes,
      200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': '${bytes.length}',
      },
    );
  });

  test('按轮末坐标下载：/turn-file 取字节 → 临时文件 → saveFileFromPath', () async {
    final dir = await tempDir();
    final requests = <http.Request>[];
    final client = clientWith([0x41, 0x42, 0x43], requests: requests);

    final saved = await downloadPreviewFileToPhone(
      api(),
      coordinate: _coordinate,
      name: 'app.bin',
      tempDir: dir,
      downloadClient: client,
    );

    expect(saved, 'content://media/external/downloads/97');
    final request = requests.single;
    expect(request.url.path, '/m/api/turn-file');
    expect(request.url.queryParameters['sessionId'], 's1');
    expect(request.url.queryParameters['kind'], 'presented');
    expect(request.url.queryParameters['seq'], '2');
    expect(request.url.queryParameters['index'], '1');

    expect(calls, hasLength(1));
    expect(calls.single.method, 'saveFileFromPath');
    final args = Map<String, dynamic>.from(calls.single.arguments as Map);
    expect(args['name'], 'app.bin');
    expect(savedFileBytes, [0x41, 0x42, 0x43]);
    // 临时文件用后即删（不把预览下载残留在应用目录）。
    expect(File(savedFilePath!).existsSync(), isFalse);
  });

  test('按绝对路径下载：/files?path= 取字节并保存', () async {
    final dir = await tempDir();
    final requests = <http.Request>[];
    final client = clientWith([0x25, 0x50, 0x44, 0x46], requests: requests);

    final saved = await downloadPreviewFileToPhone(
      api(),
      absolutePath: '/work/report.pdf',
      name: 'report.pdf',
      tempDir: dir,
      downloadClient: client,
    );

    expect(saved, 'content://media/external/downloads/97');
    expect(requests.single.url.path, '/m/api/files');
    expect(requests.single.url.queryParameters['path'], '/work/report.pdf');
    final args = Map<String, dynamic>.from(calls.single.arguments as Map);
    expect(args['name'], 'report.pdf');
    expect(savedFileBytes, [0x25, 0x50, 0x44, 0x46]);
  });

  test('原生保存失败时抛出（不静默），且临时文件仍被清理', () async {
    final dir = await tempDir();
    final requests = <http.Request>[];
    final client = clientWith([1, 2, 3], requests: requests);
    saveError = PlatformException(code: 'save-failed', message: 'no space');

    await expectLater(
      downloadPreviewFileToPhone(
        api(),
        coordinate: _coordinate,
        name: 'app.bin',
        tempDir: dir,
        downloadClient: client,
      ),
      throwsA(isA<PlatformException>()),
    );

    expect(File(savedFilePath!).existsSync(), isFalse);
  });

  test('原生返回 null（旧系统无 content://）时原样返回 null', () async {
    final dir = await tempDir();
    final requests = <http.Request>[];
    final client = clientWith([1], requests: requests);
    savedUri = null;

    final saved = await downloadPreviewFileToPhone(
      api(),
      coordinate: _coordinate,
      name: 'app.bin',
      tempDir: dir,
      downloadClient: client,
    );
    expect(saved, isNull);
  });

  test('名称为空时回退为 file，避免临时文件名只剩前缀', () async {
    final dir = await tempDir();
    final requests = <http.Request>[];
    final client = clientWith([1], requests: requests);

    await downloadPreviewFileToPhone(
      api(),
      coordinate: _coordinate,
      name: '',
      tempDir: dir,
      downloadClient: client,
    );

    final args = Map<String, dynamic>.from(calls.single.arguments as Map);
    expect(args['name'], 'file');
  });
}
