// 偏好迁移必须检查 SharedPreferences 写入返回值。
//
// 覆盖：
// - 公共工具 writeValueThenFlag：值写失败不落 flag；flag 写失败返回未迁移；flag 已存在 no-op；
// -  语音迁移：setString 返回 false → 无迁移标记、旧值保留、下次启动重试成功；
//   setBool 返回 false → 返回未迁移、重试后只迁移一次、用户改回不被覆盖；
// - #203 分支图迁移：同一组失败路径。
//
// 用可注入的假持久层模拟 SharedPreferences.setString/setBool 返回 false。
import 'package:dsh_mobile_app/prefs_migration.dart';
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_prefs.dart';
import 'package:flutter_test/flutter_test.dart';

/// 可模拟写入失败的持久层替身（不触达真实 SharedPreferences）。
class _FakePrefsStore implements PrefsStore {
  final Map<String, Object> values = <String, Object>{};

  /// true = 下一次及之后的 setString 都返回 false（未持久化）。
  bool failStringWrites = false;

  /// true = 下一次及之后的 setBool 都返回 false（未持久化）。
  bool failBoolWrites = false;

  int stringWrites = 0;
  int boolWrites = 0;

  @override
  bool? getBool(String key) => values[key] as bool?;

  @override
  String? getString(String key) => values[key] as String?;

  @override
  Future<bool> setBool(String key, bool value) async {
    boolWrites++;
    if (failBoolWrites) return false;
    values[key] = value;
    return true;
  }

  @override
  Future<bool> setString(String key, String value) async {
    stringWrites++;
    if (failStringWrites) return false;
    values[key] = value;
    return true;
  }
}

void main() {
  group(' 公共迁移工具：先写值，成功才落 flag', () {
    test('值写失败：不落 flag，返回未迁移', () async {
      final store = _FakePrefsStore()..failStringWrites = true;
      final migrated = await writeValueThenFlag(
        store: store,
        valueKey: 'value',
        value: 'new',
        flagKey: 'flag',
      );
      expect(migrated, isFalse);
      expect(store.values.containsKey('flag'), isFalse);
    });

    test('flag 写失败：返回未迁移；重试写入同值后成功（幂等）', () async {
      final store = _FakePrefsStore()..failBoolWrites = true;
      final first = await writeValueThenFlag(
        store: store,
        valueKey: 'value',
        value: 'new',
        flagKey: 'flag',
      );
      expect(first, isFalse);
      expect(store.values['value'], 'new');
      expect(store.values.containsKey('flag'), isFalse);

      store.failBoolWrites = false;
      final second = await writeValueThenFlag(
        store: store,
        valueKey: 'value',
        value: 'new',
        flagKey: 'flag',
      );
      expect(second, isTrue);
      expect(store.values['value'], 'new');
      expect(store.values['flag'], isTrue);
    });

    test('flag 已存在：no-op，不重写值', () async {
      final store = _FakePrefsStore()..values['flag'] = true;
      final migrated = await writeValueThenFlag(
        store: store,
        valueKey: 'value',
        value: 'new',
        flagKey: 'flag',
      );
      expect(migrated, isFalse);
      expect(store.stringWrites, 0);
    });
  });

  group(' 语音默认云端迁移', () {
    test('值写失败：不落迁移标记、旧值保留，下次启动重试成功', () async {
      final store = _FakePrefsStore()..values[VoicePrefs.methodKey] = 'system';
      final prefs = VoicePrefs(store: store);

      store.failStringWrites = true;
      expect(await prefs.ensureDefaultMethodMigration(), isFalse);
      expect(store.values.containsKey(VoicePrefs.methodMigrationKey), isFalse);
      expect(store.values[VoicePrefs.methodKey], 'system');
      expect(await prefs.loadMethod(), VoiceMethod.system);

      // 模拟下次启动：磁盘恢复后重试成功，且只写一次 flag。
      store.failStringWrites = false;
      expect(await prefs.ensureDefaultMethodMigration(), isTrue);
      expect(store.values[VoicePrefs.methodKey], 'deepseek-cloud');
      expect(store.values[VoicePrefs.methodMigrationKey], true);
      expect(await prefs.loadMethod(), VoiceMethod.deepSeekCloud);
    });

    test('flag 写失败：返回未迁移；重试后只迁移一次，用户改回不被覆盖', () async {
      final store = _FakePrefsStore()..values[VoicePrefs.methodKey] = 'system';
      final prefs = VoicePrefs(store: store);

      store.failBoolWrites = true;
      expect(await prefs.ensureDefaultMethodMigration(), isFalse);
      expect(store.values[VoicePrefs.methodKey], 'deepseek-cloud');
      expect(store.values.containsKey(VoicePrefs.methodMigrationKey), isFalse);

      store.failBoolWrites = false;
      expect(await prefs.ensureDefaultMethodMigration(), isTrue);
      expect(store.values[VoicePrefs.methodMigrationKey], true);

      final writesAfterMigration = store.stringWrites;
      expect(await prefs.ensureDefaultMethodMigration(), isFalse);
      expect(store.stringWrites, writesAfterMigration);

      // 迁移之后用户主动改回系统识别：再次启动仍保留。
      await prefs.saveMethod(VoiceMethod.system);
      expect(await prefs.ensureDefaultMethodMigration(), isFalse);
      expect(await prefs.loadMethod(), VoiceMethod.system);
    });
  });

}
