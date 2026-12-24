// 语音输入的本机偏好（只存「方式 key」与「云端一次性同意」布尔）。
//
// （2026-12-03 用户裁决）：默认方式由「系统识别」改为「DeepSeek 云端」，
// 并对所有已保存偏好做**一次性、幂等**迁移；系统识别降为可选方式。
//
// 契约§7.3/§5.4：
// - `voice_method` = storageKey（system / host-local / deepseek-cloud），缺失/未知值回
//   默认 `deepseek-cloud`（ 前回 system）；
// - `voice_method_default_cloud_migrated_v1` = 一次性迁移标记；标记存在后
//   绝不再改 `voice_method`，用户迁移之后的手动选择必须保留；
// - `voice_cloud_consent_v1` = 是否已同意「音频发送到 DeepSeek 云端并按秒计费」；
// - 绝不存音频、转写文字、Key、宿主地址或任何凭据。
import 'package:flutter/foundation.dart';

import 'prefs_migration.dart';
import 'voice_input.dart';

class VoicePrefs {
  static const String methodKey = 'voice_method';
  static const String cloudConsentKey = 'voice_cloud_consent_v1';

  ///  一次性迁移标记：独立 key，与方式偏好分开。
  ///
  /// 语义：`true` = 「默认值改为云端」的迁移已执行过；此后 [ensureDefaultMethodMigration]
  /// 永远 no-op，因此用户在迁移后手动改回系统识别/电脑端本地识别不会被再次覆盖。
  static const String methodMigrationKey =
      'voice_method_default_cloud_migrated_v1';

  /// 方式偏好的跨页变更通知（）。
  ///
  /// shared_preferences 没有变更订阅：设置页写入后，仍然存活的 ChatScreen 的
  /// VoiceFlow 必须能立刻看到新方式，否则会出现「设置说电脑端、面板还在系统」。
  /// 只递增一个代数，不携带任何用户数据；监听方在 idle 时重新读偏好。
  static final ValueNotifier<int> methodRevision = ValueNotifier<int>(0);

  /// 迁移串行队列（）：同一进程内多个 `VoicePrefs` 实例（会话页 + 设置页）
  /// 并发调用迁移时按序执行；flag 在真正写入前检查，保证只写一次。
  /// 某一轮失败不影响后续调用（下一轮仍会重新判断 flag）。
  static Future<void> _migrationQueue = Future<void>.value();

  /// [store] 仅供测试注入持久层替身（模拟写入失败）；生产代码用默认值。
  const VoicePrefs({PrefsStore? store})
    // ignore: prefer_initializing_formals —— 公开参数名 store 与私有字段 _store 不能同名
    : _store = store;

  final PrefsStore? _store;

  Future<PrefsStore> _openStore() async =>
      _store ?? await SharedPreferencesStore.open();

  /// 读取记住的方式；缺失/未知值 → [VoicePreference.defaultMethod]（云端，不猜）。
  Future<VoiceMethod> loadMethod() async {
    final store = await _openStore();
    return VoicePreference.parseStored(store.getString(methodKey)) ??
        VoicePreference.defaultMethod;
  }

  Future<void> saveMethod(VoiceMethod method) async {
    final store = await _openStore();
    await store.setString(methodKey, VoicePreference.serialize(method));
    methodRevision.value++;
  }

  /// **一次性、幂等**地把已保存的语音识别方式重置为云端默认。
  ///
  /// 由 App 启动入口（`main()`）在 `runApp` 前调用一次；返回 `true` 表示本次确实
  /// 执行了迁移（供启动日志与测试断言）。迁移只写一次，之后用户再手动切换方式
  /// 由 [saveMethod] 持久化，不会被迁移覆盖。
  Future<bool> ensureDefaultMethodMigration() {
    final run = _migrationQueue.then((_) => _runDefaultMethodMigration());
    _migrationQueue = run.then<void>(
      (_) {},
      onError: (Object error, StackTrace stack) {},
    );
    return run;
  }

  Future<bool> _runDefaultMethodMigration() async {
    final store = await _openStore();
    // 先改方式、校验写入结果、成功后才落标记：值写失败时不落 flag，下次启动重试
    // （；写入成功但崩溃时同样重跑，结果仍是云端，幂等）。
    final migrated = await writeValueThenFlag(
      store: store,
      valueKey: methodKey,
      value: VoicePreference.serialize(VoicePreference.defaultMethod),
      flagKey: methodMigrationKey,
    );
    if (migrated) methodRevision.value++;
    return migrated;
  }

  /// 云端首次启用告知是否已被接受（只存布尔）。
  Future<bool> cloudConsentGiven() async {
    final store = await _openStore();
    return store.getBool(cloudConsentKey) ?? false;
  }

  Future<void> setCloudConsent(bool given) async {
    final store = await _openStore();
    await store.setBool(cloudConsentKey, given);
  }
}
