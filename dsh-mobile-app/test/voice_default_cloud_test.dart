// 默认语音识别方式改为 DeepSeek 云端 ASR + 一次性幂等迁移。
//
// 覆盖：默认值、缺失/未知偏好回落、迁移只执行一次、迁移后用户选择不被覆盖、
// 并发调用幂等、设置页展示顺序与「推荐 · 默认」标记的纯函数依据。
import 'package:dsh_mobile_app/voice_input.dart';
import 'package:dsh_mobile_app/voice_prefs.dart';
import 'package:dsh_mobile_app/voice_settings.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('默认方式', () {
    test('默认 key 与强类型默认值都是 deepseek-cloud', () {
      expect(VoicePreference.defaultKey, 'deepseek-cloud');
      expect(VoicePreference.defaultMethod, VoiceMethod.deepSeekCloud);
    });

    test('无偏好 → loadMethod 返回云端（不再回系统识别）', () async {
      const prefs = VoicePrefs();
      expect(await prefs.loadMethod(), VoiceMethod.deepSeekCloud);
    });

    test('未知偏好值 → 回默认云端', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'bogus'});
      expect(await const VoicePrefs().loadMethod(), VoiceMethod.deepSeekCloud);
    });
  });

  group('一次性迁移', () {
    test('老用户已保存系统识别：迁移后重置为云端，且只执行一次', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'system'});
      const prefs = VoicePrefs();

      expect(await prefs.loadMethod(), VoiceMethod.system);
      expect(await prefs.ensureDefaultMethodMigration(), true);

      final store = await SharedPreferences.getInstance();
      expect(store.getString(VoicePrefs.methodKey), 'deepseek-cloud');
      expect(store.getBool(VoicePrefs.methodMigrationKey), true);
      expect(await prefs.loadMethod(), VoiceMethod.deepSeekCloud);

      // 幂等：第二次迁移不写、不报错。
      expect(await prefs.ensureDefaultMethodMigration(), false);
      expect(store.getString(VoicePrefs.methodKey), 'deepseek-cloud');
    });

    test('迁移后再手动改回系统识别：再次启动仍保持系统识别（不被覆盖）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'host-local'});
      final prefs = VoicePrefs();
      expect(await prefs.ensureDefaultMethodMigration(), true);

      // 迁移之后用户主动选择：必须被记住。
      await prefs.saveMethod(VoiceMethod.system);
      expect(await prefs.loadMethod(), VoiceMethod.system);

      // 模拟重启 App：迁移入口会再被调用一次（main()），但标记已在 → no-op。
      expect(await prefs.ensureDefaultMethodMigration(), false);
      expect(await prefs.loadMethod(), VoiceMethod.system);

      // 新的 VoicePrefs 实例（另一个页面/新进程视角）也读回系统识别。
      expect(await const VoicePrefs().loadMethod(), VoiceMethod.system);
      final store = await SharedPreferences.getInstance();
      expect(store.getString(VoicePrefs.methodKey), 'system');
      expect(store.getBool(VoicePrefs.methodMigrationKey), true);
    });

    test('并发调用迁移：只执行一次（串行 + flag 检查）', () async {
      SharedPreferences.setMockInitialValues({'voice_method': 'system'});
      final prefs = VoicePrefs();
      final results = await Future.wait([
        prefs.ensureDefaultMethodMigration(),
        prefs.ensureDefaultMethodMigration(),
        prefs.ensureDefaultMethodMigration(),
      ]);
      expect(results.where((ran) => ran).length, 1);
      final store = await SharedPreferences.getInstance();
      expect(store.getString(VoicePrefs.methodKey), 'deepseek-cloud');
      expect(store.getBool(VoicePrefs.methodMigrationKey), true);
    });

    test('全新安装：迁移同样建立云端偏好与标记', () async {
      const prefs = VoicePrefs();
      expect(await prefs.ensureDefaultMethodMigration(), true);
      final store = await SharedPreferences.getInstance();
      expect(store.getString(VoicePrefs.methodKey), 'deepseek-cloud');
      expect(store.getBool(VoicePrefs.methodMigrationKey), true);
      expect(await prefs.loadMethod(), VoiceMethod.deepSeekCloud);
    });
  });

  group('设置页展示规则', () {
    test('云端置顶，其后系统识别、电脑端本地识别', () {
      expect(voiceMethodDisplayOrder, [
        VoiceMethod.deepSeekCloud,
        VoiceMethod.system,
        VoiceMethod.hostLocal,
      ]);
    });

    test('只有云端是默认方式（推荐 · 默认标记只标云端）', () {
      expect(isDefaultVoiceMethod(VoiceMethod.deepSeekCloud), true);
      expect(isDefaultVoiceMethod(VoiceMethod.system), false);
      expect(isDefaultVoiceMethod(VoiceMethod.hostLocal), false);
      expect(voiceMethodDefaultBadge(VoiceMethod.deepSeekCloud), isNotEmpty);
      expect(voiceMethodDefaultBadge(VoiceMethod.system), isEmpty);
    });

    test('每种方式都有固定说明（系统识别写明机型风险、本地识别写明前置条件）', () {
      expect(
        voiceMethodNote(VoiceMethod.system),
        contains('取决于系统识别服务，部分机型可能不可用'),
      );
      expect(voiceMethodNote(VoiceMethod.hostLocal), contains('前置条件'));
      expect(
        voiceMethodNote(VoiceMethod.deepSeekCloud),
        contains('DEEPSEEK_API_KEY'),
      );
    });
  });
}
