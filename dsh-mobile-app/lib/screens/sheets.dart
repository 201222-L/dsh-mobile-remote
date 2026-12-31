// 底部弹层组：模型与推理 / 权限预设（含风险确认）/ 新建会话 / 目录选择 / 新建文件夹 / 执行动作
import 'package:flutter/material.dart';
import '../api.dart';
import '../fmt.dart';
import '../git_models.dart';
import '../l10n.dart';
import '../models.dart';
import '../store.dart';
import '../theme.dart';
import '../toast.dart';
import 'providers_screen.dart';

/// 通用底部弹层容器（对齐网页端 sheet：圆角顶、拖拽把手、标题）。
void showSheet(BuildContext context, String title, List<Widget> children) {
  showModalBottomSheet(
    context: context,
    isScrollControlled: true,
    backgroundColor: DshColors.surface(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(DshTheme.radiusLg)),
    ),
    builder: (_) => SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(
                  color: DshColors.line(context),
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
            const SizedBox(height: 12),
            Text(title, textAlign: TextAlign.center, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
            const SizedBox(height: 12),
            // 内容区可滚动：条目多（如大量自定义预设）时不再溢出
            Flexible(
              child: SingleChildScrollView(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: children,
                ),
              ),
            ),
          ],
        ),
      ),
    ),
  );
}

/// issue #86：Git 分支图上限三档弹层（设置页与 Git 筛选面板/超时卡共用同一形态）。
///
/// - 当前项：check + brand 标题 +「当前上限」副标题；
/// - 降档预警：已选数 > 目标上限时副标题追加「将保留前 N 个已选分支」；
/// - 底部固定「取消」行；不含任何持久化暗示（说明为「下次打开分支图时生效」）。
///
/// 返回选中的档位；取消/点外/返回键均为 null。
Future<GitGraphBranchLimit?> showGitGraphLimitSheet(
  BuildContext context, {
  required GitGraphBranchLimit current,
  required int currentSelectedCount,
  String? title,
  String? note,
  bool supportsGraphPost = true,
}) {
  return showModalBottomSheet<GitGraphBranchLimit>(
    context: context,
    isScrollControlled: true,
    backgroundColor: DshColors.surface(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(DshTheme.radiusLg)),
    ),
    builder: (sheetContext) => SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 10, 18, 12),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(
                  color: DshColors.line(sheetContext),
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
            ),
            const SizedBox(height: 12),
            Text(
              title ?? L10n.t('Git 分支图上限', 'Git graph branch limit'),
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 4),
            Text(
              note ??
                  L10n.t(
                    '对所有仓库生效；下次打开分支图时生效',
                    'Applies to all repositories; takes effect the next time the branch graph opens',
                  ),
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 11.5, color: DshColors.ink2(sheetContext)),
            ),
            const SizedBox(height: 8),
            Flexible(
              child: SingleChildScrollView(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (final limit in GitGraphBranchLimit.values)
                      _sheetItem(
                        sheetContext,
                        key: Key('git-graph-limit-${limit.storageValue}'),
                        name: limit == current
                            ? switch (limit) {
                                GitGraphBranchLimit.five =>
                                  L10n.t('5 个分支（默认）', '5 branches (default)'),
                                GitGraphBranchLimit.ten =>
                                  L10n.t('10 个分支', '10 branches'),
                                GitGraphBranchLimit.unlimited =>
                                  L10n.t('不限', 'Unlimited'),
                              }
                            : switch (limit) {
                                GitGraphBranchLimit.five =>
                                  L10n.t('5 个分支', '5 branches'),
                                GitGraphBranchLimit.ten =>
                                  L10n.t('10 个分支', '10 branches'),
                                GitGraphBranchLimit.unlimited =>
                                  L10n.t('不限', 'Unlimited'),
                              },
                        sub: _graphLimitOptionSub(
                          limit,
                          current: current,
                          currentSelectedCount: currentSelectedCount,
                          supportsGraphPost: supportsGraphPost,
                        ),
                        active: limit == current,
                        // 旧宿主（无 graphTips/POST）不得升到 10/不限。
                        onTap: !supportsGraphPost && limit != GitGraphBranchLimit.five
                            ? null
                            : () => Navigator.of(sheetContext).pop(limit),
                      ),
                    const SizedBox(height: 4),
                    InkWell(
                      key: const Key('git-graph-limit-cancel'),
                      onTap: () => Navigator.of(sheetContext).pop(),
                      child: Container(
                        height: 44,
                        alignment: Alignment.center,
                        decoration: BoxDecoration(
                          border: Border(
                            top: BorderSide(color: DshColors.line(sheetContext)),
                          ),
                        ),
                        child: Text(
                          L10n.t('取消', 'Cancel'),
                          style: TextStyle(
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            color: DshColors.ink2(sheetContext),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    ),
  );
}

String _graphLimitOptionSub(
  GitGraphBranchLimit limit, {
  required GitGraphBranchLimit current,
  required int currentSelectedCount,
  bool supportsGraphPost = true,
}) {
  final base = switch (limit) {
    GitGraphBranchLimit.five => L10n.t('最多 5 个；加载更快', 'Up to 5; faster to load'),
    GitGraphBranchLimit.ten => L10n.t(
      '最多 10 个；颜色仍可区分',
      'Up to 10; colors stay distinct',
    ),
    GitGraphBranchLimit.unlimited => L10n.t(
      '不限制数量；大仓库可能 30 秒超时',
      'No cap; large repos may time out after 30s',
    ),
  };
  if (!supportsGraphPost && limit != GitGraphBranchLimit.five) {
    return L10n.t(
      '$base · 电脑端版本过低，不支持',
      '$base · Unsupported by this desktop version',
    );
  }
  if (limit == current) {
    return L10n.t('$base · 当前上限', '$base · Current limit');
  }
  final max = limit.max;
  if (max != null && currentSelectedCount > max) {
    return L10n.t(
      '$base · 将保留前 $max 个已选分支',
      '$base · Keeps the first $max selected branches',
    );
  }
  return base;
}

/// 通用单项选择弹层（用于设置页修改默认 Agent 预设 / 默认权限预设）。
void showChoiceSheet(
  BuildContext context, {
  required String title,
  required List<({String id, String name, String? sub})> items,
  required String? selectedId,
  required void Function(String id) onPick,
  String? footnote,
}) {
  showSheet(context, title, [
    for (final it in items)
      _sheetItem(
        context,
        name: it.name,
        sub: it.sub,
        active: selectedId == it.id,
        onTap: () {
          Navigator.of(context).pop();
          onPick(it.id);
        },
      ),
    if (footnote != null)
      Text(footnote, textAlign: TextAlign.center, style: TextStyle(fontSize: 11, color: DshColors.ink3(context))),
  ]);
}

Widget _sheetItem(BuildContext context, {Key? key, required String name, String? sub, bool active = false, VoidCallback? onTap}) {
  final ink3 = DshColors.ink3(context);
  final brand = DshColors.brand(context);
  return InkWell(
    onTap: onTap,
    child: Padding(
      padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 2),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(name, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600)),
                if (sub != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 1),
                    child: Text(sub, style: TextStyle(fontSize: 11.5, color: ink3)),
                  ),
              ],
            ),
          ),
          if (active)
            Icon(Icons.check, size: 18, color: brand)
          else
            const SizedBox(width: 18),
        ],
      ),
    ),
  );
}

// ── 模型与推理 ──
void showModelSheet(
  BuildContext context,
  AppStore store, {
  NewSessionModelDraft? draft,
  VoidCallback? onDraftChanged,
}) {
  final cat = store.catalog;
  if (cat == null) return;
  var saving = false;
  showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: DshColors.surface(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(
        top: Radius.circular(DshTheme.radiusLg),
      ),
    ),
    builder: (sheetCtx) => StatefulBuilder(
      builder: (sheetCtx, setSheet) {
        final currentCat = store.catalog ?? cat;
        final selected = draft != null
            ? draft.model
            : currentCat.models
                  .where(
                    (m) =>
                        m.provider == store.sessionConfig.provider &&
                        m.id == store.sessionConfig.model,
                  )
                  .firstOrNull;
        final selectedEffort = draft == null
            ? store.sessionConfig.reasoningEffort
            : draft.reasoningEffort;
        // 内核可能把模型默认强度具体化；GET 不能追溯用户当初选择默认还是显式 off。
        // 只有 null 可以确定为未指定；off 始终是独立的可选等级。
        final isDefault = selectedEffort == null && (draft?.needsEffortReselection != true);
        Future<void> pickModel(CatalogModel? model) async {
          if (saving) return;
          if (draft != null) {
            setSheet(() => draft.selectModel(model));
            onDraftChanged?.call();
            return;
          }
          if (model == null) return;
          setSheet(() => saving = true);
          try {
            await store.applySessionConfig({
              'provider': model.provider,
              'model': model.id,
            });
            if (sheetCtx.mounted) setSheet(() {});
          } catch (e) {
            // 目录可能已过期：明确报错并强制绕开服务端 15 秒缓存重拉能力。
            if (e is ApiException && (e.code == 'session/model-unavailable' || e.code == 'model-select-failed')) {
              await store.refreshCatalog(force: true);
            }
            if (sheetCtx.mounted) {
              showToast(sheetCtx, '${L10n.t('切换失败：', 'Switch failed: ')}$e');
            }
          } finally {
            if (sheetCtx.mounted) setSheet(() => saving = false);
          }
        }

        // v3.4：智能体团队（Team）——当前会话即时生效；新建草稿不提供（内核在创建时定默认），
        // 子代理会话不拥有选择（只认 origin：fork 出来的独立会话仍是新的根）。
        final team = draft == null && !store.currentSessionIsSubagent
            ? store.sessionConfig.teamMode
            : null;

        Future<void> pickEffort(String? effort) async {
          if (saving || selected == null) return;
          if (draft != null) {
            setSheet(() => draft.selectEffort(effort));
            onDraftChanged?.call();
            return;
          }
          setSheet(() => saving = true);
          try {
            await store.applySessionConfig(
              effort == null
                  ? {'resetReasoningEffort': true}
                  : {'reasoningEffort': effort},
            );
            if (sheetCtx.mounted) setSheet(() {});
          } catch (e) {
            // 目录可能已过期：明确报错并强制绕开服务端 15 秒缓存重拉能力。
            if (e is ApiException && (e.code == 'session/model-unavailable' || e.code == 'model-select-failed')) {
              await store.refreshCatalog(force: true);
            }
            if (sheetCtx.mounted) {
              showToast(sheetCtx, '${L10n.t('切换失败：', 'Switch failed: ')}$e');
            }
          } finally {
            if (sheetCtx.mounted) setSheet(() => saving = false);
          }
        }

        // v3.4：团队开关与模型/强度同一条写入路径（`POST /m/api/session-config`），
        // 值只认插件回传的投影，不做乐观更新——切换失败时开关保持原状并报错。
        Future<void> pickTeam(bool enabled) async {
          if (saving) return;
          setSheet(() => saving = true);
          try {
            await store.applySessionConfig({'teamEnabled': enabled});
            if (sheetCtx.mounted) setSheet(() {});
          } catch (e) {
            if (sheetCtx.mounted) {
              showToast(sheetCtx, '${L10n.t('切换失败：', 'Switch failed: ')}$e');
            }
          } finally {
            if (sheetCtx.mounted) setSheet(() => saving = false);
          }
        }

        // v2.6：按提供商分组显示（组名来自 catalog.providers，与 PC 端目录同源）
        final providerNames = <String, String>{};
        final dormantIds = <String>{};
        for (final p in currentCat.providers) {
          providerNames[p.id] = p.name;
          if (p.dormant) dormantIds.add(p.id);
        }
        final groups = <String, List<CatalogModel>>{};
        final groupOrder = <String>[];
        for (final m in currentCat.models) {
          final pid = m.provider;
          if (!groups.containsKey(pid)) {
            groups[pid] = [];
            groupOrder.add(pid);
          }
          groups[pid]!.add(m);
        }
        final sheetChildren = <Widget>[
          if (draft != null)
            _sheetItem(
              sheetCtx,
              name: L10n.t('电脑端默认模型', 'Desktop default model'),
              active: selected == null && !draft.needsModelReselection,
              onTap: () => pickModel(null),
            ),
          for (final pid in groupOrder) ...[
            Padding(
              padding: const EdgeInsets.only(top: 12, bottom: 4),
              child: Text(
                providerNames[pid] ?? pid,
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w700,
                  color: DshColors.ink2(context),
                ),
              ),
            ),
            ...groups[pid]!.map(
              (model) => _sheetItem(
                context,
                name: model.name,
                // v3.0.0 图像链路：图片能力标注（PC 端目录同源 inputModalities）
                sub: model.imageSupported
                    ? '${model.id} · 📷 ${L10n.t('支持图片', 'images')}'
                    : model.id,
                active:
                    selected?.provider == model.provider &&
                    selected?.id == model.id,
                onTap: () => pickModel(model),
              ),
            ),
          ],
          // 新建会话不离开草稿弹层；现有会话保留提供商设置入口。
          if (draft == null && dormantIds.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 10),
              child: InkWell(
                onTap: () {
                  Navigator.of(context).pop();
                  // Phase 2：与设置页共用提供商页打开入口
                  openProviders(context, store);
                },
                borderRadius: BorderRadius.circular(8),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        '${L10n.t('还有 ', '')}${dormantIds.length}${L10n.t(' 个提供商未配置', ' more providers not configured')}',
                        style: TextStyle(
                          fontSize: 12.5,
                          color: DshColors.ink3(context),
                        ),
                      ),
                    ),
                    Text(
                      L10n.t('前往设置 ➜', 'Go to Settings ➜'),
                      style: TextStyle(
                        fontSize: 12,
                        color: DshColors.brand(context),
                      ),
                    ),
                  ],
                ),
              ),
            ),
        ];
        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Center(
                  child: Container(
                    width: 36,
                    height: 4,
                    decoration: BoxDecoration(
                      color: DshColors.line(sheetCtx),
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                Text(
                  L10n.t('模型与推理', 'Model & Reasoning'),
                  style: const TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 12),
                Flexible(
                  child: SingleChildScrollView(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        ...sheetChildren,
                        if (draft?.needsEffortReselection == true) ...[
                          const SizedBox(height: 8),
                          Text(L10n.t('原选强度已失效，请重新选择强度或模型', 'Previous effort is unavailable; choose an effort or model'),
                            style: TextStyle(fontSize: 12, color: DshColors.danger(sheetCtx))),
                        ],
                        if (selected?.reasoning != null &&
                            selected!.reasoning!.efforts.isNotEmpty) ...[
                          const SizedBox(height: 12),
                          Text(
                            L10n.t('推理强度', 'Reasoning Effort'),
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          _sheetItem(
                            sheetCtx,
                            name: L10n.t('跟随模型默认', 'Use model default'),
                            sub: selected.reasoning!.defaultEffort == null
                                ? null
                                : '${L10n.t('默认强度', 'Default effort')}: ${selected.reasoning!.defaultEffort}',
                            active: isDefault,
                            onTap: () => pickEffort(null),
                          ),
                          for (final effort in selected.reasoning!.efforts)
                            _sheetItem(
                              sheetCtx,
                              name: effort.name,
                              sub: effort.description,
                              active: !isDefault && selectedEffort == effort.id,
                              onTap: () => pickEffort(effort.id),
                            ),
                        ] else if (selected != null) ...[
                          const SizedBox(height: 12),
                          Text(L10n.t('此模型不提供推理强度选择', 'This model has no reasoning effort options'),
                            style: TextStyle(fontSize: 12, color: DshColors.ink3(sheetCtx))),
                        ] else ...[
                          // 复核补正（PR #27，2026-10-04）：`selected == null` 时上面两个分支都不命中，
                          // 整块强度选择会**静默消失**，用户既看不到控件也看不到原因。
                          // 两种进入路径都会命中：① 新建会话草稿尚未选模型；
                          // ② 会话的 `modelSelection.next` 为 null（内核投影允许），或模型不在目录里
                          //   （目录过期 / 第三方提供商）。
                          const SizedBox(height: 12),
                          Text(
                            L10n.t(
                              '尚未确定当前模型，先在上方选择一个模型，再选择推理强度',
                              'No model selected yet — pick a model above to choose a reasoning effort',
                            ),
                            style: TextStyle(fontSize: 12, color: DshColors.ink3(sheetCtx)),
                          ),
                        ],
                        if (team != null) ...[
                          const SizedBox(height: 14),
                          Divider(height: 1, color: DshColors.line(sheetCtx)),
                          const SizedBox(height: 10),
                          Text(
                            L10n.t('智能体团队', 'Agent Team'),
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          Padding(
                            padding: const EdgeInsets.only(top: 6),
                            child: Row(
                              children: [
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        L10n.t(
                                          '启用智能体团队协作',
                                          'Enable agent team collaboration',
                                        ),
                                        style: const TextStyle(fontSize: 14),
                                      ),
                                      const SizedBox(height: 2),
                                      Text(
                                        team.enabled
                                            ? (team.tasks > 0
                                                  ? L10n.t(
                                                      '共享任务板 · ${team.tasks} 个任务',
                                                      'Shared task board · ${team.tasks} tasks',
                                                    )
                                                  : L10n.t(
                                                      '共享任务板已开启，子代理共同认领任务',
                                                      'Shared task board on — teammates claim tasks',
                                                    ))
                                            : L10n.t(
                                                '开启后子代理共用任务板；只影响当前根会话',
                                                'Teammates share a task board; root session only',
                                              ),
                                        style: TextStyle(
                                          fontSize: 12,
                                          color: DshColors.ink3(sheetCtx),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                                Switch(
                                  value: team.enabled,
                                  onChanged: saving
                                      ? null
                                      : (v) => pickTeam(v),
                                ),
                              ],
                            ),
                          ),
                          if (team.failure != null)
                            Padding(
                              padding: const EdgeInsets.only(top: 4),
                              child: Text(
                                '${L10n.t('任务板状态异常：', 'Task board error: ')}${team.failure}',
                                style: TextStyle(
                                  fontSize: 12,
                                  color: DshColors.danger(sheetCtx),
                                ),
                              ),
                            ),
                        ],
                      ],
                    ),
                  ),
                ),
                if (saving) const LinearProgressIndicator(),
              ],
            ),
          ),
        );
      },
    ),
  );
}

// ── 权限预设（danger 需风险确认） ──
void showPermSheet(BuildContext context, AppStore store) {
  final cat = store.catalog;
  if (cat == null) return;
  showSheet(context, L10n.t('权限预设', 'Permission Presets'), [
    ...cat.permissionPresets.map((p) => _sheetItem(
          context,
          name: p.name,
          sub: p.description,
          active: store.sessionConfig.permissionPreset == p.id,
          onTap: () {
            final msgr = ScaffoldMessenger.of(context);
            Navigator.of(context).pop();
            if (p.id == 'danger-full-access') {
              _showDangerConfirm(context, store);
              return;
            }
            store
                .applySessionConfig({'permissionPreset': p.id})
                .catchError((e) => showToastAt(msgr, '${L10n.t('切换失败：', 'Switch failed: ')}$e'));
          },
        )),
    Text(L10n.t('选择完全访问需确认风险', 'Selecting Full Access requires a risk confirmation'), textAlign: TextAlign.center, style: TextStyle(fontSize: 11, color: DshColors.ink3(context))),
  ]);
}

/// issue #6：风险确认弹层（可复用，返回结果承载确认意图）——确认 true / 取消 false。
Future<bool?> _askDangerConfirm(BuildContext context) {
  return showModalBottomSheet<bool>(
    context: context,
    isScrollControlled: true,
    backgroundColor: DshColors.surface(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(DshTheme.radiusLg)),
    ),
    builder: (ctx) => SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(color: DshColors.line(ctx), borderRadius: BorderRadius.circular(2)),
              ),
            ),
            const SizedBox(height: 12),
            Text(L10n.t('⚠ 风险确认', '⚠ Risk Confirmation'), textAlign: TextAlign.center, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
            const SizedBox(height: 12),
            Padding(
              padding: const EdgeInsets.fromLTRB(8, 0, 8, 14),
              child: Text(
                L10n.t('完全访问将允许 agent 在电脑上执行任何操作，包括修改或删除工作区以外的文件。', 'Full Access lets the agent perform any operation on this computer, including modifying or deleting files outside the workspace.'),
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 14, height: 1.6, color: DshColors.ink2(ctx)),
              ),
            ),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => Navigator.of(ctx).pop(false),
                    child: Text(L10n.t('取消', 'Cancel')),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: FilledButton(
                    style: FilledButton.styleFrom(backgroundColor: DshColors.danger(ctx)),
                    onPressed: () => Navigator.of(ctx).pop(true),
                    child: Text(L10n.t('我理解风险，启用', 'Enable — I understand the risk')),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    ),
  );
}

void _showDangerConfirm(BuildContext context, AppStore store) {
  final msgr = ScaffoldMessenger.of(context);
  _askDangerConfirm(context).then((ok) {
    if (ok != true) {
      // 取消 / 关闭：回到权限预设列表（与旧行为一致）
      if (context.mounted) showPermSheet(context, store);
      return;
    }
    store
        .applySessionConfig({'permissionPreset': 'danger-full-access', 'confirmDanger': true})
        .then((_) => showToastAt(msgr, L10n.t('已启用完全访问', 'Full Access enabled')))
        .catchError((e) => showToastAt(msgr, '${L10n.t('切换失败：', 'Switch failed: ')}$e'));
  });
}

/// issue #6：新建会话弹层的权限预设选择——danger 先过风险确认（与设置页一致），
/// 确认后回调 (id, true)；普通预设直接回调 (id, false)。
void _pickPermForSession(
  BuildContext context,
  Catalog catalog,
  void Function(String id, bool confirmed) onPick, {
  String? current,
}) {
  showSheet(context, L10n.t('权限预设', 'Permission Presets'), [
    ...catalog.permissionPresets.map((p) => _sheetItem(
          context,
          name: p.name,
          sub: p.description,
          active: current == p.id,
          onTap: () {
            Navigator.of(context).pop();
            if (p.id == 'danger-full-access') {
              _askDangerConfirm(context).then((ok) {
                if (ok == true) onPick('danger-full-access', true);
              });
              return;
            }
            onPick(p.id, false);
          },
        )),
    Text(L10n.t('选择完全访问需确认风险', 'Selecting Full Access requires a risk confirmation'), textAlign: TextAlign.center, style: TextStyle(fontSize: 11, color: DshColors.ink3(context))),
  ]);
}

// ── 新建会话 ──
Future<void> showNewSessionSheet(
  BuildContext context,
  AppStore store,
  Future<void> Function(String sessionId) onCreated,
) async {
  String? pendingMode;
  String? pendingDir;
  final modelDraft = NewSessionModelDraft();
  VoidCallback? refreshNewSessionSheet;
  // issue #6：本次会话的权限预设（默认跟随设置页的默认预设）。
  // danger-full-access 必须先过风险确认（permConfirmed），doCreate 才带 confirmDanger: true；
  // 旧版整条链路缺失 → 默认预设设成完全访问后，新建会话必 400 risk-confirmation-required（死锁）。
  String? pendingPerm;
  var permConfirmed = false;
  // 默认工作目录 = 当前选中的工作区（未选时回退第一个已注册工作区）。
  // v3.1.1(issue #5)：条目保留服务端原始路径（规范化只用于匹配比较）——
  // 旧实现把 path 归一成 `\` 形态存入，WSL/Linux 上 `\home\user` 会直接被当作 cwd 发回服务端。
  var ws = store.workspaces;
  if (ws.isEmpty) {
    try {
      ws = await store.api.workspaces();
    } catch (_) {}
  }
  if (ws.isNotEmpty) {
    final selected = store.hasWorkspaceSelection ? store.workspacePath : null;
    Map<String, dynamic>? hit;
    Map<String, dynamic>? firstUsable;
    for (final w in ws) {
      final rawPath = w['path'];
      final path = rawPath is String ? rawPath : '';
      if (path.isEmpty) continue;
      firstUsable ??= w;
      if (selected != null && AppStore.normPath(path) == selected) {
        hit = w;
        break;
      }
    }
    // 缺/空 path 的条目不能作为新建会话默认目录；回退到第一个有效路径。
    final chosen = hit ?? firstUsable;
    final chosenPath = chosen?['path'];
    if (chosenPath is String && chosenPath.isNotEmpty) pendingDir = chosenPath;
  }
  if (!context.mounted) return;

  // v3.0.0：创建中标志——连点「创建会话」会并发建两个会话（无撤销），先到先得
  var creating = false;
  Future<void> doCreate() async {
    if (creating) return;
    creating = true;
    final preset = pendingMode ?? store.catalog?.defaults['agentPreset'] ?? 'standard';
    final name = switch (preset) {
      'standard' => L10n.t('标准模式', 'Standard'),
      'code' => L10n.t('PTC 模式', 'PTC Mode'),
      'minimal' => L10n.t('极简模式', 'Minimal'),
      'cordis' => L10n.t('创造模式', 'Creative'),
      _ => preset,
    };
    try {
      // issue #6：目标预设为完全访问且未经本弹层确认时，先弹风险确认；
      // 确认后显式带 confirmDanger: true（服务端契约，lib/index.js:1753）。
      // 默认预设即完全访问（设置页已确认）也不再默认放行——本会话仍须显式确认。
      final perm = pendingPerm ?? 'workspace-write';
      if (perm == 'danger-full-access' && !permConfirmed) {
        final ok = await _askDangerConfirm(context);
        if (ok != true) return; // finally 会复位 creating
        permConfirmed = true;
      }
      final created = await store.api.createSession({
        'preset': preset,
        'cwd': ?pendingDir,
        ...modelDraft.createFields,
        'permissionPreset': perm,
        if (perm == 'danger-full-access') 'confirmDanger': true,
      });
      if (!context.mounted) return;
      final msgr = ScaffoldMessenger.of(context);
      Navigator.of(context).pop();
      showToastAt(msgr, '${L10n.t('已用「', 'Created session: ')}$name${L10n.t('」新建会话', '')}');
      await onCreated(created['sessionId'] as String);
    } catch (e) {
      if (e is ApiException && e.code == 'session/model-unavailable') {
        final fresh = await store.refreshCatalog(force: true);
        if (fresh != null) {
          modelDraft.reconcile(fresh);
          refreshNewSessionSheet?.call();
        }
      }
      if (context.mounted) showToastAt(ScaffoldMessenger.of(context), '${L10n.t('新建失败：', 'Failed to create: ')}$e');
    } finally {
      creating = false;
    }
  }

  // 弹层内状态用 StatefulBuilder 驱动
  // 目录未加载（启动时 PC 忙/超时常见）：先补拉，而不是静默无反应
  var cat = store.catalog;
  if (cat == null) {
    cat = await store.refreshCatalog();
    if (!context.mounted) return;
  }
  if (cat == null) {
    showToastAt(ScaffoldMessenger.of(context), L10n.t('模型目录加载失败，请检查连接后下拉刷新重试', 'Failed to load the model catalog. Check the connection and pull to refresh.'));
    return;
  }
  final catalog = cat; // 非空最终引用，供弹层闭包使用
  pendingPerm ??= catalog.defaults['permissionPreset'] as String?;
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: DshColors.surface(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(DshTheme.radiusLg)),
    ),
    builder: (sheetCtx) => StatefulBuilder(
      builder: (sheetCtx, setSheet) {
        void refresh() { if (sheetCtx.mounted) setSheet(() {}); }
        refreshNewSessionSheet = refresh;
        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 36,
                    height: 4,
                    decoration: BoxDecoration(color: DshColors.line(context), borderRadius: BorderRadius.circular(2)),
                  ),
                ),
                const SizedBox(height: 12),
                Text(L10n.t('新建会话', 'New Session'), textAlign: TextAlign.center, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
                const SizedBox(height: 6),
                // 预设列表可滚动（预设多时不溢出）；取消/创建按钮固定在底部
                Flexible(
                  child: SingleChildScrollView(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        ...catalog.agentPresets.map((p) => _sheetItem(
                              context,
                              name: p.name,
                              sub: p.description,
                              active: (pendingMode ?? catalog.defaults['agentPreset']) == p.id,
                              onTap: () {
                                pendingMode = p.id;
                                refresh();
                              },
                            )),
                        InkWell(
                          onTap: () => showDirPicker(context, store, (path) {
                            pendingDir = path;
                            refresh();
                          }),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 2),
                            child: Row(
                              children: [
                                Icon(Icons.folder_outlined, size: 15, color: DshColors.ink3(context)),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      Text(L10n.t('工作目录', 'Working Directory'), style: const TextStyle(fontSize: 14)),
                                      Text(
                                        pendingDir ?? L10n.t('默认（当前工作区）', 'Default (current workspace)'),
                                        style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                    ],
                                  ),
                                ),
                                Text(L10n.t('选择 ▸', 'Choose ▸'), style: TextStyle(fontSize: 12, color: DshColors.brand(context))),
                              ],
                            ),
                          ),
                        ),
                        // 模型与推理仅保存在新建草稿，不修改当前会话。
                        InkWell(
                          onTap: () {
                            showModelSheet(sheetCtx, store,
                              draft: modelDraft,
                              onDraftChanged: () {
                                if (sheetCtx.mounted) refresh();
                              });
                          },
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 2),
                            child: Row(
                              children: [
                                Icon(Icons.smart_toy_outlined, size: 15, color: DshColors.ink3(context)),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      Text(L10n.t('模型与推理强度', 'Model & Reasoning Effort'), style: const TextStyle(fontSize: 14)),
                                      Text(
                                        modelDraft.needsModelReselection
                                            ? L10n.t('原选模型已不可用，请重新选择', 'Selected model unavailable; choose again')
                                            : modelDraft.needsEffortReselection
                                                ? L10n.t('原选强度已不可用，请重新选择', 'Selected effort unavailable; choose again')
                                                : modelDraft.model == null
                                                    ? L10n.t('电脑端默认', 'Desktop default')
                                                    : '${modelDraft.model!.name} · ${modelDraft.reasoningEffort ?? L10n.t('模型默认', 'Model default')}',
                                        style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                    ],
                                  ),
                                ),
                                Text(L10n.t('选择 ▸', 'Choose ▸'), style: TextStyle(fontSize: 12, color: DshColors.brand(context))),
                              ],
                            ),
                          ),
                        ),
                        // issue #6：新建会话可单独选择权限预设（danger 走风险确认）；
                        // 未选择时跟随设置页默认预设，doCreate 兜底校验
                        InkWell(
                          onTap: () => _pickPermForSession(
                            context,
                            catalog,
                            (id, confirmed) {
                              pendingPerm = id;
                              permConfirmed = confirmed;
                              refresh();
                            },
                            current: pendingPerm,
                          ),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 2),
                            child: Row(
                              children: [
                                Icon(Icons.shield_outlined, size: 15, color: DshColors.ink3(context)),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      Text(L10n.t('权限预设', 'Permission Preset'), style: const TextStyle(fontSize: 14)),
                                      Text(
                                        '${permNameOf(pendingPerm) ?? L10n.t('默认（工作区写入）', 'Default (Workspace Write)')}'
                                        '${pendingPerm == 'danger-full-access' && !permConfirmed ? L10n.t(' · 需风险确认', ' · confirm required') : ''}',
                                        style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
                                        overflow: TextOverflow.ellipsis,
                                      ),
                                    ],
                                  ),
                                ),
                                Text(L10n.t('选择 ▸', 'Choose ▸'), style: TextStyle(fontSize: 12, color: DshColors.brand(context))),
                              ],
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton(
                        onPressed: () => Navigator.of(sheetCtx).pop(),
                        child: Text(L10n.t('取消', 'Cancel')),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: FilledButton(onPressed: doCreate, child: Text(L10n.t('创建会话', 'Create Session'))),
                    ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    ),
  );
}

// ── 目录选择器（StatefulWidget：initState 即加载，修复旧版无限转圈） ──

/// v3.1.1(issue #5)：按服务端分隔符拼接当前目录与子目录名。
/// WSL/Linux 用 `/`（旧实现写死 `\`，根 `/` 下选 home 会拼成 `/\home` → 读目录报错）。
String joinDirPath(String current, String name, String sep) {
  if (current.isEmpty) return name;
  return current.endsWith(sep) ? current + name : '$current$sep$name';
}

/// v3.1.1(issue #5)：确定路径分隔符——优先服务端返回的 sep；
/// 旧版插件未返回时按根视图推断（POSIX 根为 `/`，Windows 盘符为 `C:\`），
/// 两者都没有时按 Windows 习惯兜底。
String dirSepOf(List<String> roots, String? serverSep) {
  if (serverSep != null && serverSep.isNotEmpty) return serverSep;
  for (final r in roots) {
    if (r.contains('/')) return '/';
  }
  return '\\';
}

Future<void> showDirPicker(
  BuildContext context,
  AppStore store,
  void Function(String path) onPicked, {
  Api? apiClient,
}) async {
  await showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: DshColors.surface(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(DshTheme.radiusLg)),
    ),
    builder: (_) => _DirPickerSheet(onPicked: onPicked, apiClient: apiClient),
  );
}

class _DirPickerSheet extends StatefulWidget {
  final void Function(String path) onPicked;

  /// 测试注入；为 null 时走全局 [api] 单例（生产行为）。
  final Api? apiClient;

  const _DirPickerSheet({required this.onPicked, this.apiClient});

  @override
  State<_DirPickerSheet> createState() => _DirPickerSheetState();
}

/// v3.1.2：文件选择器（与目录选择器独立的专用组件：盘符/目录树导航 + 文件列表点选）。
Future<String?> showFilePicker(BuildContext context) async {
  return await showModalBottomSheet<String>(
    context: context,
    isScrollControlled: true,
    backgroundColor: DshColors.surface(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(DshTheme.radiusLg)),
    ),
    builder: (_) => const _FilePickerSheet(),
  );
}

class _DirPickerSheetState extends State<_DirPickerSheet> {
  Api get _api => widget.apiClient ?? api;
  final dirStack = <String>[];
  String current = '';
  List<String> dirs = [];
  List<Map<String, dynamic>> workspaces = [];
  // v3.1.1(issue #5)：路径分隔符，根视图加载时按服务端返回设置（默认 Windows 习惯）
  String sep = '\\';
  bool loading = true;
  String? error;

  @override
  void initState() {
    super.initState();
    load('');
  }

  Future<void> load(String path) async {
    setState(() {
      current = path;
      loading = true;
      error = null;
      dirs = [];
    });
    try {
      if (path.isEmpty) {
        try {
          workspaces = await _api.workspaces();
        } catch (_) {
          workspaces = [];
        }
        final listing = await _api.directories('');
        dirs = listing.dirs;
        sep = dirSepOf(dirs, listing.sep);
      } else {
        workspaces = [];
        final listing = await _api.directories(path);
        dirs = listing.dirs;
      }
    } catch (e) {
      error = '${L10n.t('读取失败：', 'Failed to read: ')}$e';
    }
    if (mounted) setState(() => loading = false);
  }

  void _goUp() {
    if (dirStack.isEmpty) {
      Navigator.of(context).pop();
      return;
    }
    load(dirStack.removeLast());
  }

  void _openDir(String name) {
    if (current.isEmpty) {
      dirStack.add('');
      load(name);
    } else {
      dirStack.add(current);
      load(joinDirPath(current, name, sep));
    }
  }

  @override
  Widget build(BuildContext context) {
    final brand = DshColors.brand(context);
    final danger = DshColors.danger(context);
    final ink3 = DshColors.ink3(context);
    final ink2 = DshColors.ink2(context);
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(color: DshColors.line(context), borderRadius: BorderRadius.circular(2)),
              ),
            ),
            const SizedBox(height: 12),
            Text(L10n.t('选择工作目录', 'Choose Working Directory'), textAlign: TextAlign.center, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: Text(
                    current.isEmpty
                        ? (sep == '/'
                            ? L10n.t('根目录', 'Root')
                            : L10n.t('根目录（选择盘符）', 'Root (choose a drive)'))
                        : current,
                    style: TextStyle(fontSize: 12.5, color: ink2),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                TextButton(
                  onPressed: _goUp,
                  child: Text(L10n.t('上级 ▸', 'Up ▸'), style: TextStyle(fontSize: 12, color: brand)),
                ),
              ],
            ),
            SizedBox(
              height: 320,
              child: loading
                  ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                  : error != null
                      ? Center(child: Text(error!, style: TextStyle(fontSize: 13, color: danger)))
                      : ListView(
                          children: [
                            if (current.isEmpty && workspaces.isNotEmpty) ...[
                              Padding(
                                padding: const EdgeInsets.symmetric(vertical: 4),
                                child: Text(L10n.t('已注册工作区', 'Registered Workspaces'), style: TextStyle(fontSize: 11, color: ink3)),
                              ),
                              for (final w in workspaces)
                                _registeredWorkspaceRow(context, w, ink3),
                              if (workspaces.isNotEmpty)
                                Padding(
                                  padding: const EdgeInsets.symmetric(vertical: 4),
                                  child: Text(
                                    sep == '/'
                                        ? L10n.t('根目录', 'Root')
                                        : L10n.t('所有盘符', 'All Drives'),
                                    style: TextStyle(fontSize: 11, color: ink3),
                                  ),
                                ),
                            ],
                            if (dirs.isEmpty && !loading && error == null)
                              Padding(
                                padding: const EdgeInsets.symmetric(vertical: 20),
                                child: Center(
                                  child: Text(L10n.t('没有子目录', 'No subdirectories'), style: TextStyle(fontSize: 13, color: ink3)),
                                ),
                              ),
                            for (final name in dirs)
                              InkWell(
                                onTap: () => _openDir(name),
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 2),
                                  child: Row(
                                    children: [
                                      Icon(Icons.folder_outlined, size: 15, color: ink3),
                                      const SizedBox(width: 8),
                                      Expanded(
                                        child: Text(name,
                                            style: const TextStyle(fontSize: 13.5),
                                            overflow: TextOverflow.ellipsis),
                                      ),
                                      Icon(Icons.chevron_right, size: 16, color: ink3),
                                    ],
                                  ),
                                ),
                              ),
                          ],
                        ),
            ),
            const SizedBox(height: 8),
            OutlinedButton(
              onPressed: () => _showNewFolder(context, current, (createdPath) {
                load(createdPath);
              }),
              child: Text(L10n.t('＋ 新建文件夹', '+ New Folder')),
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: Text(L10n.t('取消', 'Cancel')),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: FilledButton(
                    onPressed: () {
                      if (current.isNotEmpty) {
                        widget.onPicked(current);
                      }
                      Navigator.of(context).pop();
                    },
                    child: Text(L10n.t('选这里', 'Select Here')),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  /// 注册工作区快捷项。缺/空 path 仅展示标题且不可选；
  /// 仅非空字符串 path 才回调 onPicked，避免旧宿主 null 强转或发送空 cwd。
  Widget _registeredWorkspaceRow(
    BuildContext context,
    Map<String, dynamic> w,
    Color ink3,
  ) {
    final rawPath = w['path'];
    final path = rawPath is String ? rawPath : '';
    final hasPath = path.isNotEmpty;
    final rawTitle = w['title'];
    final title = rawTitle is String && rawTitle.isNotEmpty
        ? rawTitle
        : (hasPath ? path : L10n.t('工作区', 'Workspace'));
    final subtitle = hasPath && title != path ? path : null;
    return InkWell(
      onTap: hasPath
          ? () {
              widget.onPicked(path);
              Navigator.of(context).pop();
            }
          : null,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 2),
        child: Row(
          children: [
            Icon(Icons.star_border, size: 15, color: ink3),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 13.5, color: hasPath ? null : ink3),
                  ),
                  if (subtitle != null)
                    Text(
                      subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 11, color: ink3),
                    ),
                ],
              ),
            ),
            if (hasPath) Icon(Icons.chevron_right, size: 16, color: ink3),
          ],
        ),
      ),
    );
  }
}

/// v3.1.2：文件选择器（独立组件）。盘符/目录树导航同目录选择器，
/// 但：不展示「已注册工作区」快捷区、无「新建文件夹/选这里」，点文件即返回全路径。
class _FilePickerSheet extends StatefulWidget {
  const _FilePickerSheet();

  @override
  State<_FilePickerSheet> createState() => _FilePickerSheetState();
}

class _FilePickerSheetState extends State<_FilePickerSheet> {
  final dirStack = <String>[];
  String current = '';
  List<String> dirs = [];
  List<String> files = [];
  String sep = '\\';
  bool loading = true;
  String? error;

  @override
  void initState() {
    super.initState();
    load('');
  }

  Future<void> load(String path) async {
    setState(() {
      current = path;
      loading = true;
      error = null;
      dirs = [];
      files = [];
    });
    try {
      final listing = path.isEmpty ? await api.directories('') : await api.directories(path);
      dirs = listing.dirs;
      files = listing.files;
      sep = dirSepOf(dirs, listing.sep);
    } catch (e) {
      error = '${L10n.t('读取失败：', 'Failed to read: ')}$e';
    }
    if (mounted) setState(() => loading = false);
  }

  void _goUp() {
    if (dirStack.isEmpty) {
      Navigator.of(context).pop();
      return;
    }
    load(dirStack.removeLast());
  }

  void _openDir(String name) {
    if (current.isEmpty) {
      dirStack.add('');
      load(name);
    } else {
      dirStack.add(current);
      load(joinDirPath(current, name, sep));
    }
  }

  void _pickFile(String name) {
    final full = current.isEmpty ? name : joinDirPath(current, name, sep);
    Navigator.of(context).pop(full);
  }

  @override
  Widget build(BuildContext context) {
    final brand = DshColors.brand(context);
    final danger = DshColors.danger(context);
    final ink3 = DshColors.ink3(context);
    final ink2 = DshColors.ink2(context);
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 10, 18, 18),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Center(
              child: Container(
                width: 36,
                height: 4,
                decoration: BoxDecoration(color: DshColors.line(context), borderRadius: BorderRadius.circular(2)),
              ),
            ),
            const SizedBox(height: 12),
            Text(L10n.t('选择文件', 'Choose File'), textAlign: TextAlign.center, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: Text(
                    current.isEmpty
                        ? (sep == '/' ? L10n.t('根目录', 'Root') : L10n.t('根目录（选择盘符）', 'Root (choose a drive)'))
                        : current,
                    style: TextStyle(fontSize: 12.5, color: ink2),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                TextButton(
                  onPressed: _goUp,
                  child: Text(L10n.t('上级 ▸', 'Up ▸'), style: TextStyle(fontSize: 12, color: brand)),
                ),
              ],
            ),
            SizedBox(
              height: 320,
              child: loading
                  ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
                  : error != null
                      ? Center(child: Text(error!, style: TextStyle(fontSize: 13, color: danger)))
                      : ListView(
                          children: [
                            if (current.isEmpty)
                              Padding(
                                padding: const EdgeInsets.symmetric(vertical: 4),
                                child: Text(L10n.t('所有盘符', 'All Drives'), style: TextStyle(fontSize: 11, color: ink3)),
                              ),
                            for (final name in dirs)
                              InkWell(
                                onTap: () => _openDir(name),
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 2),
                                  child: Row(
                                    children: [
                                      Icon(Icons.folder_outlined, size: 15, color: ink3),
                                      const SizedBox(width: 8),
                                      Expanded(
                                        child: Text(name,
                                            style: const TextStyle(fontSize: 13.5),
                                            overflow: TextOverflow.ellipsis),
                                      ),
                                      Icon(Icons.chevron_right, size: 16, color: ink3),
                                    ],
                                  ),
                                ),
                              ),
                            if (files.isNotEmpty) ...[
                              Padding(
                                padding: const EdgeInsets.symmetric(vertical: 4),
                                child: Text(L10n.t('文件', 'Files'), style: TextStyle(fontSize: 11, color: ink3)),
                              ),
                              for (final name in files)
                                InkWell(
                                  onTap: () => _pickFile(name),
                                  child: Padding(
                                    padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 2),
                                    child: Row(
                                      children: [
                                        Icon(Icons.insert_drive_file_outlined, size: 15, color: ink3),
                                        const SizedBox(width: 8),
                                        Expanded(
                                          child: Text(name,
                                              style: const TextStyle(fontSize: 13.5),
                                              overflow: TextOverflow.ellipsis),
                                        ),
                                        Icon(Icons.arrow_forward_ios, size: 13, color: ink3),
                                      ],
                                    ),
                                  ),
                                ),
                            ],
                            if (dirs.isEmpty && files.isEmpty && !loading && error == null)
                              Padding(
                                padding: const EdgeInsets.symmetric(vertical: 20),
                                child: Center(
                                  child: Text(L10n.t('该目录为空', 'Empty directory'), style: TextStyle(fontSize: 13, color: ink3)),
                                ),
                              ),
                          ],
                        ),
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: Text(L10n.t('取消', 'Cancel')),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

void _showNewFolder(BuildContext context, String current, void Function(String) onCreated) {
  final ctrl = TextEditingController();
  showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    backgroundColor: DshColors.surface(context),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(DshTheme.radiusLg)),
    ),
    builder: (sheetCtx) => StatefulBuilder(
      builder: (sheetCtx, setFolder) {
        // v3.0.0：busy 锁（防连点双建目录）+ 客户端文件名合法性校验（与服务端一致：拒绝
        // Windows 保留字符与 . / ..，避免一路提交到拒绝/产生重复目录才报错）
        var busy = false;
        Future<void> create() async {
          if (busy) return;
          final name = ctrl.text.trim();
          if (name.isEmpty) return;
          if (name == '.' || name == '..' || RegExp(r'[\\/:*?"<>|]').hasMatch(name)) {
            if (sheetCtx.mounted) {
              showToastAt(ScaffoldMessenger.of(sheetCtx),
                  L10n.t('文件夹名包含非法字符（\\ / : * ? " < > |）', 'Folder name contains invalid characters (\\ / : * ? " < > |)'));
            }
            return;
          }
          busy = true;
          setFolder(() {});
          final parent = current.isEmpty ? null : current;
          try {
            await api.createDirectory(path: parent, name: name);
            if (sheetCtx.mounted) Navigator.of(sheetCtx).pop();
            onCreated(parent ?? name);
          } catch (e) {
            if (sheetCtx.mounted) showToastAt(ScaffoldMessenger.of(sheetCtx), '${L10n.t('创建失败：', 'Failed to create: ')}$e');
          } finally {
            busy = false;
            if (sheetCtx.mounted) setFolder(() {});
          }
        }

        return SafeArea(
          child: Padding(
            padding: EdgeInsets.fromLTRB(18, 10, 18, 18 + MediaQuery.of(sheetCtx).viewInsets.bottom),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Center(
                  child: Container(
                    width: 36,
                    height: 4,
                    decoration: BoxDecoration(color: DshColors.line(context), borderRadius: BorderRadius.circular(2)),
                  ),
                ),
                const SizedBox(height: 12),
                Text(L10n.t('新建文件夹', 'New Folder'), textAlign: TextAlign.center, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
                const SizedBox(height: 12),
                TextField(
                  controller: ctrl,
                  autofocus: true,
                  decoration: InputDecoration(labelText: L10n.t('文件夹名称', 'Folder Name'), hintText: L10n.t('如：my-project', 'e.g. my-project')),
                ),
                const SizedBox(height: 14),
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton(
                        onPressed: busy ? null : () => Navigator.of(sheetCtx).pop(),
                        child: Text(L10n.t('取消', 'Cancel')),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: FilledButton(
                        onPressed: busy ? null : create,
                        child: Text(busy ? L10n.t('创建中…', 'Creating…') : L10n.t('创建', 'Create')),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    ),
  );
}

// ── 执行动作 ──
void showActionSheet(BuildContext context, Map<String, dynamic> action) {
  final fields = (action['fields'] as List? ?? []).map((e) => e as Map<String, dynamic>).toList();
  final ctrls = {for (final f in fields) f['key'] as String: TextEditingController()};
  showSheet(context, action['title'] as String? ?? L10n.t('执行动作', 'Execute Action'), [
    if (fields.isEmpty)
      Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Text(L10n.t('直接执行，无需参数', 'Runs directly, no parameters needed'), textAlign: TextAlign.center, style: TextStyle(fontSize: 13, color: DshColors.ink2(context))),
      ),
    for (final f in fields)
      Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: TextField(
          controller: ctrls[f['key'] as String],
          decoration: InputDecoration(
            labelText: f['label'] as String? ?? f['key'] as String,
            hintText: f['placeholder'] as String? ?? '',
          ),
        ),
      ),
    const SizedBox(height: 4),
    Row(
      children: [
        Expanded(
          child: OutlinedButton(
            onPressed: () => Navigator.of(context).pop(),
            child: Text(L10n.t('取消', 'Cancel')),
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: FilledButton(
            onPressed: () async {
              final msgr = ScaffoldMessenger.of(context);
              final args = {for (final f in fields) f['key'] as String: ctrls[f['key'] as String]!.text};
              Navigator.of(context).pop();
              try {
                await api.invokeAction(action['id'] as String, args);
                showToastAt(msgr, '${L10n.t('已发送给 agent：', 'Sent to agent: ')}${action['title']}');
              } catch (e) {
                showToastAt(msgr, '${L10n.t('执行失败：', 'Execution failed: ')}$e');
              }
            },
            child: Text(L10n.t('执行', 'Execute')),
          ),
        ),
      ],
    ),
  ]);
}
