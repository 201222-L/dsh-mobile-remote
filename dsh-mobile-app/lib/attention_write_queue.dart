// GitLab #152：通知账本单写者队列（按捕获的 profile scope 丢弃旧任务）。
//
// 所有 restore/handle/cancel/save 都串到同一 tail；任务执行前与保存前都校验当前
// scope 未变化，避免切换宿主后旧任务把 A 账本写进 B。
//
// GitLab #207：scope 只覆盖「换 profile/host」。同 host 重连（connectionEpoch 递增）
// 时 scope 不变，旧连接的完成帧仍会执行并弹幽灵通知；因此增加可选的连接代复核
// [isCurrent]，同样在执行 action 前与 save 前各校验一次（队列暂停期间重连也能丢弃）。
import 'dart:async';

typedef ScopeReader = String Function();
typedef CurrentCheck = bool Function();

class AttentionWriteQueue {
  Future<void> _tail = Future<void>.value();

  /// 返回该任务的完成 Future；旧 scope 或旧连接代任务会被跳过（不执行 action/save）。
  ///
  /// [isCurrent] 为可选的连接代判据（如 `captured.matches(currentSource)`）；
  /// 每次评估都要读取**当下**的连接身份，不能缓存入队时的值。
  Future<void> enqueue({
    required String scope,
    required ScopeReader currentScope,
    CurrentCheck? isCurrent,
    required Future<void> Function() action,
    required Future<void> Function(String scope) save,
  }) {
    bool stillCurrent() =>
        currentScope() == scope && (isCurrent?.call() ?? true);
    final task = _tail.then((_) async {
      if (!stillCurrent()) return;
      await action();
      if (!stillCurrent()) return;
      await save(scope);
    });
    // 失败不能卡死后续队列；错误由调用方日志处理。
    _tail = task.catchError((Object _) {});
    return task;
  }
}
