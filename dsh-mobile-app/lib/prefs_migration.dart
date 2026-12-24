// 一次性偏好迁移的公共小工具。
//
// 背景：`SharedPreferences.setString` / `setBool` 返回 `Future<bool>`，`false` 表示
// 本次写入**未持久化**（磁盘满、IO 错误等）。 / #203 的迁移先写值、再无条件落
// 迁移标记：值写失败但标记写成功时，迁移被永久标记完成，旧值却仍在，后续不再重试。
//
// 本文件统一「先写值 → 校验返回值 → 成功后才落 flag」：
// - 值写入返回 false → 不写 flag，返回「未迁移」，下次启动重试；
// - 值写入成功但 flag 写入返回 false → 返回「未迁移」，下次重写同值（幂等）后重试；
// - flag 已存在 → no-op（用户迁移后的手动选择不被覆盖）。
//
// 持久层抽象为 [PrefsStore]，测试可注入替身模拟 `setString=false` / `setBool=false`。
import 'package:shared_preferences/shared_preferences.dart';

/// 迁移所需的最小持久层接口（读 flag / 读旧值 / 写值 / 写 flag）。
abstract class PrefsStore {
  bool? getBool(String key);

  String? getString(String key);

  Future<bool> setBool(String key, bool value);

  Future<bool> setString(String key, String value);
}

/// [PrefsStore] 的 SharedPreferences 生产实现。
class SharedPreferencesStore implements PrefsStore {
  const SharedPreferencesStore(this._prefs);

  final SharedPreferences _prefs;

  static Future<SharedPreferencesStore> open() async =>
      SharedPreferencesStore(await SharedPreferences.getInstance());

  @override
  bool? getBool(String key) => _prefs.getBool(key);

  @override
  String? getString(String key) => _prefs.getString(key);

  @override
  Future<bool> setBool(String key, bool value) => _prefs.setBool(key, value);

  @override
  Future<bool> setString(String key, String value) =>
      _prefs.setString(key, value);
}

/// 一次性迁移：**先写值 → 校验返回值 → 成功后才落 flag**。
///
/// 返回 `true` 仅表示「本次确实完成了迁移」。返回 `false` 表示以下之一：
/// - [flagKey] 已为 true（已迁移过，no-op）；
/// - 值写入返回 false（未持久化，flag 未落，下次重试）；
/// - 值已写入但 flag 写入返回 false（flag 未落，下次重写同值后重试，幂等）。
Future<bool> writeValueThenFlag({
  required PrefsStore store,
  required String valueKey,
  required String value,
  required String flagKey,
}) async {
  if (store.getBool(flagKey) == true) return false;
  final wroteValue = await store.setString(valueKey, value);
  if (!wroteValue) return false;
  return store.setBool(flagKey, true);
}
