// 手机端“用量与额度”详情页。
// 余额与配额按来源独立展示；配额窗口不相加，凭据永不下发到 App。
import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../l10n.dart';
import '../models.dart';
import '../store.dart';
import '../theme.dart';

class UsageScreen extends StatefulWidget {
  final AppStore store;
  final UsageSnapshot? initial;

  /// 测试可注入受控 Api；生产页面缺省使用全局 [api]。
  final Api? apiClient;

  const UsageScreen({
    super.key,
    required this.store,
    this.initial,
    this.apiClient,
  });

  @override
  State<UsageScreen> createState() => _UsageScreenState();
}

class _UsageScreenState extends State<UsageScreen> {
  UsageSnapshot? _snapshot;
  String? _errorCode; // partial | outdated | failed
  bool _loading = false;
  Timer? _clock;
  DateTime _now = DateTime.now();
  // GitHub #113：多账号来源的查看选择与内联面板仅为页面内临时状态（不持久化、不写宿主）。
  final Map<String, String> _selectedAccountBySource = {};
  String? _openAccountSourceId;

  @override
  void initState() {
    super.initState();
    _snapshot = widget.initial;
    _reconcileAccountSelections();
    widget.store.addListener(_onStoreChanged);
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() => _now = DateTime.now());
    });
    unawaited(_refresh());
  }

  @override
  void dispose() {
    _clock?.cancel();
    widget.store.removeListener(_onStoreChanged);
    super.dispose();
  }

  void _onStoreChanged() {
    if (mounted) setState(() {});
  }

  String? get _errorText => switch (_errorCode) {
        'partial' => L10n.t(
            '部分额度来源刷新失败，已隐藏不可用来源',
            'Some usage sources failed to refresh and were hidden',
          ),
        'outdated' => L10n.t(
            '电脑端插件版本过旧，请升级 dsh-mobile-remote 后重启桌面端',
            'The desktop plugin is outdated. Upgrade dsh-mobile-remote and restart the desktop app',
          ),
        'failed' => L10n.t('额度查询失败，请稍后重试', 'Usage query failed. Try again later'),
        _ => null,
      };

  Future<void> _refresh() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _errorCode = null;
    });
    try {
      final snapshot = await (widget.apiClient ?? api).accountUsage(refresh: true);
      if (!mounted) return;
      setState(() {
        _snapshot = snapshot;
        _errorCode = snapshot.failedCount > 0 ? 'partial' : null;
        _reconcileAccountSelections();
      });
    } catch (e) {
      if (!mounted) return;
      final oldPlugin = e is ApiException && e.code == 'not-found';
      setState(() {
        // 保留已有快照，避免短暂网络失败导致页面闪成空状态。
        _snapshot ??= const UsageSnapshot(failedCount: 1);
        _errorCode = oldPlugin ? 'outdated' : 'failed';
      });
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  /// 刷新后协调每个多账号来源的选中项：
  /// 选中仍存在则保留（即使宿主活动账号变化）；选中消失则按
  /// 「活动账号 → 首个无 failure 账号 → 首个账号」回退并收起该来源面板。
  /// 来源从快照消失时连同选择一起丢弃；重新出现时重新默认选活动账号。
  void _reconcileAccountSelections() {
    final snapshot = _snapshot;
    if (snapshot == null) {
      _selectedAccountBySource.clear();
      _openAccountSourceId = null;
      return;
    }
    final present = <String>{};
    for (final source in snapshot.sources) {
      if (source.kind == 'balance' || source.accounts.isEmpty) continue;
      present.add(source.id);
      final accounts = source.accounts;
      final currentId = _selectedAccountBySource[source.id];
      final exists =
          currentId != null && accounts.any((account) => account.id == currentId);
      if (!exists) {
        final fallback = _defaultAccount(accounts);
        if (fallback != null) {
          _selectedAccountBySource[source.id] = fallback.id;
        } else {
          _selectedAccountBySource.remove(source.id);
        }
        if (_openAccountSourceId == source.id) _openAccountSourceId = null;
      }
      if (accounts.length <= 1 && _openAccountSourceId == source.id) {
        _openAccountSourceId = null;
      }
    }
    _selectedAccountBySource.removeWhere((id, _) => !present.contains(id));
    if (_openAccountSourceId != null &&
        !present.contains(_openAccountSourceId)) {
      _openAccountSourceId = null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final snapshot = _snapshot;
    return Scaffold(
      appBar: AppBar(
        leading: IconButton(
          icon: const Icon(Icons.arrow_back, size: 20),
          onPressed: () => Navigator.of(context).pop(),
        ),
        title: Text(
          L10n.t('用量与额度', 'Usage & Allowance'),
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
        ),
        actions: [
          IconButton(
            tooltip: L10n.t('刷新全部', 'Refresh all'),
            onPressed: _loading ? null : _refresh,
            icon: _loading
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.refresh, size: 20),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: _refresh,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 28),
          children: [
            Text(
              L10n.t(
                '各提供方独立显示余额或配额；不同窗口与来源不会相加。',
                'Balances and quota windows are shown independently; windows and sources are never added together.',
              ),
              style: TextStyle(
                fontSize: 12,
                height: 1.5,
                color: DshColors.ink3(context),
              ),
            ),
            if (_errorText != null) ...[
              const SizedBox(height: 10),
              _notice(_errorText!, Icons.info_outline, DshColors.warn(context)),
            ],
            const SizedBox(height: 12),
            if (snapshot == null && _loading)
              const Padding(
                padding: EdgeInsets.only(top: 90),
                child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
              )
            else if (snapshot == null || snapshot.sources.isEmpty)
              _emptyState(snapshot)
            else ...[
              for (final source in snapshot.sources) _sourceCard(source),
              if (snapshot.fetchedAt != null) ...[
                const SizedBox(height: 4),
                Center(
                  child: Text(
                    '${L10n.t('最近更新：', 'Last updated: ')}${_formatDate(snapshot.fetchedAt!)}',
                    style: TextStyle(
                      fontSize: 11,
                      color: DshColors.ink3(context),
                    ),
                  ),
                ),
              ],
            ],
          ],
        ),
      ),
    );
  }

  Widget _emptyState(UsageSnapshot? snapshot) {
    final hasFailure = (snapshot?.failedCount ?? 0) > 0;
    return Container(
      margin: const EdgeInsets.only(top: 36),
      padding: const EdgeInsets.fromLTRB(22, 28, 22, 26),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        boxShadow: Theme.of(context).brightness == Brightness.dark
            ? DshTheme.shadowDark
            : DshTheme.shadow,
      ),
      child: Column(
        children: [
          Icon(
            hasFailure
                ? Icons.cloud_off_outlined
                : Icons.account_balance_wallet_outlined,
            size: 34,
            color: DshColors.ink3(context),
          ),
          const SizedBox(height: 12),
          Text(
            hasFailure
                ? L10n.t('当前没有可用额度来源', 'No usage source is currently available')
                : L10n.t('暂无可用额度来源', 'No usage source is configured'),
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
            textAlign: TextAlign.center,
          ),
          const SizedBox(height: 8),
          Text(
            L10n.t(
              '请在电脑端「设置 → 模型」配置提供方；Codex 需要安装并登录 dsh-codex-connect。',
              'Configure providers in desktop Settings → Models. Codex requires dsh-codex-connect to be installed and signed in.',
            ),
            style: TextStyle(
              fontSize: 12.5,
              height: 1.6,
              color: DshColors.ink3(context),
            ),
            textAlign: TextAlign.center,
          ),
          const SizedBox(height: 16),
          OutlinedButton.icon(
            onPressed: _loading ? null : _refresh,
            icon: const Icon(Icons.refresh, size: 17),
            label: Text(L10n.t('重新查询', 'Try again')),
          ),
        ],
      ),
    );
  }

  Widget _sourceCard(UsageSource source) {
    final icon = switch (source.id) {
      'deepseek' => Icons.account_balance_wallet_outlined,
      'codex' => Icons.auto_awesome_outlined,
      'opencode-go' => Icons.code_outlined,
      _ => Icons.data_usage_outlined,
    };
    // GitHub #113：仅多账号配额来源（accounts.length > 1）显示账号选择器；
    // 单账号 / 旧插件（无 accounts[]）/ DeepSeek 保持现有卡片与账号行。
    final accounts = source.kind == 'balance'
        ? const <UsageSourceAccount>[]
        : source.accounts;
    final multiSelector = accounts.length > 1;
    final selected = accounts.isEmpty ? null : _selectedAccountOf(source);
    final active = accounts.isEmpty ? null : _activeAccountOf(source);
    final isOpen = multiSelector && _openAccountSourceId == source.id;
    // GitHub #113：停用账号优先于「不可用」等状态；单账号停用不显示选择器，改显示非交互身份行。
    final allAccountsDisabled = accounts.isNotEmpty && accounts.every((account) => account.disabled);
    final viewingNonActive = multiSelector &&
        selected != null &&
        active != null &&
        selected.id != active.id;
    return Container(
      margin: const EdgeInsets.only(bottom: 12),
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
      decoration: BoxDecoration(
        color: DshColors.surface(context),
        borderRadius: BorderRadius.circular(DshTheme.radiusMd),
        boxShadow: Theme.of(context).brightness == Brightness.dark
            ? DshTheme.shadowDark
            : DshTheme.shadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(icon, size: 20, color: DshColors.brand(context)),
              const SizedBox(width: 9),
              Expanded(
                child: Text(
                  source.title,
                  style: const TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              if (!source.available && !allAccountsDisabled)
                _statusChip(
                  L10n.t('不可用', 'Unavailable'),
                  DshColors.warn(context),
                ),
            ],
          ),
          if (multiSelector && selected != null) ...[
            const SizedBox(height: 10),
            _accountTrigger(
              source,
              selected,
              isOpen: isOpen,
              isActive: active != null && selected.id == active.id,
            ),
            if (isOpen) ...[
              const SizedBox(height: 8),
              _accountPanel(source, selected, active),
            ],
            if (!isOpen && viewingNonActive) ...[
              const SizedBox(height: 6),
              _readonlyHint(source, _accountLabel(source, active)),
            ],
            const SizedBox(height: 14),
            _accountBody(source, selected),
          ] else ...[
            if (!multiSelector && selected != null && selected.disabled && source.kind != 'balance') ...[
              const SizedBox(height: 10),
              _singleDisabledIdentity(source, selected),
            ] else if (source.account != null) ...[
              const SizedBox(height: 5),
              Text(
                [source.account!.displayName, source.account!.maskedEmail]
                    .whereType<String>()
                    .where((v) => v.trim().isNotEmpty)
                    .join(' · '),
                style: TextStyle(fontSize: 11.5, color: DshColors.ink3(context)),
              ),
            ],
            const SizedBox(height: 14),
            if (source.kind == 'balance')
              _balanceBody(source)
            else if (selected != null)
              _accountBody(source, selected)
            else
              _quotaBody(source),
          ],
        ],
      ),
    );
  }

  /// 单一停用账号（无下拉选择器）：标题下非交互身份行，label + 中性「已停用」徽标。
  Widget _singleDisabledIdentity(UsageSource source, UsageSourceAccount account) {
    final ink = DshColors.ink(context);
    final ink2 = DshColors.ink2(context);
    final rawLabel = account.label.trim();
    final label = rawLabel.isEmpty ? '—' : rawLabel;
    return Semantics(
      key: ValueKey('usage-account-identity-${source.id}'),
      container: true,
      label: L10n.lang == 'en' ? '$label, disabled' : '$label，已停用',
      excludeSemantics: true,
      child: Row(
        children: [
          Expanded(
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              softWrap: false,
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: FontWeight.w600,
                color: ink,
                height: 1.25,
              ),
            ),
          ),
          const SizedBox(width: 8),
          _statusChip(L10n.t('已停用', 'Disabled'), ink2, alpha: 0.10),
        ],
      ),
    );
  }

  // ── GitHub #113：多账号选择器（内联展开列表；仅页面内状态，不写宿主/不持久化） ──

  UsageSourceAccount? _defaultAccount(List<UsageSourceAccount> accounts) {
    if (accounts.isEmpty) return null;
    for (final account in accounts) {
      if (!account.disabled && account.active) return account;
    }
    for (final account in accounts) {
      if (!account.disabled && account.failure == null && account.available) {
        return account;
      }
    }
    return accounts.first;
  }

  UsageSourceAccount? _selectedAccountOf(UsageSource source) {
    final accounts = source.accounts;
    if (accounts.isEmpty) return null;
    final selectedId = _selectedAccountBySource[source.id];
    if (selectedId != null) {
      for (final account in accounts) {
        if (account.id == selectedId) return account;
      }
    }
    return _defaultAccount(accounts);
  }

  UsageSourceAccount? _activeAccountOf(UsageSource source) {
    for (final account in source.accounts) {
      // 停用账号永远不作为当前账号（优先于矛盾数据 active:true）。
      if (!account.disabled && account.active) return account;
    }
    return null;
  }

  String _accountLabel(UsageSource source, UsageSourceAccount account) {
    final trimmed = account.label.trim();
    if (trimmed.isNotEmpty) return trimmed;
    // 契约要求 label 非空；防御性回退，避免空标签。
    final index = source.accounts.indexOf(account);
    final n = index >= 0 ? index + 1 : 1;
    return L10n.t('账号 $n', 'Account $n');
  }

  String? _accountEmail(UsageSourceAccount account) {
    final email = account.maskedEmail?.trim();
    return email == null || email.isEmpty ? null : email;
  }

  bool _accountFailed(UsageSourceAccount account) =>
      !account.disabled && (account.failure != null || !account.available);

  void _toggleAccountPanel(String sourceId) {
    setState(() {
      _openAccountSourceId = _openAccountSourceId == sourceId ? null : sourceId;
    });
  }

  void _selectAccount(String sourceId, String accountId) {
    // 已知边界：选中后不强制把键盘焦点移回选择字段（移动端优先，读屏由 liveRegion 播报）。
    setState(() {
      _selectedAccountBySource[sourceId] = accountId;
      _openAccountSourceId = null;
    });
  }

  String _triggerSemantics(
    UsageSource source,
    String label,
    String? email,
    bool isActive,
    bool disabled,
  ) {
    if (L10n.lang == 'en') {
      return '${source.title} account selector, viewing $label'
          '${email != null ? ', $email' : ''}'
          '${disabled ? ', disabled' : (isActive ? ', current account' : '')}. '
          'Double-tap to expand/collapse the account list.';
    }
    return '${source.title} 账号选择器，正在查看 $label'
        '${email != null ? '，$email' : ''}'
        '${disabled ? '，已停用' : (isActive ? '，当前账号' : '')}。双击展开/收起账号列表。';
  }

  String _optionSemantics(
    String label,
    String? email,
    bool isActive,
    bool disabled,
    String? failure,
    bool available,
  ) {
    if (disabled) {
      if (L10n.lang == 'en') {
        return '$label${email != null ? ', $email' : ''}, disabled';
      }
      return '$label${email != null ? '，$email' : ''}，已停用';
    }
    final unsupported = failure == 'unsupported-multi-account';
    final failed = failure != null || !available;
    if (L10n.lang == 'en') {
      return '$label'
          '${email != null ? ', $email' : ''}'
          '${isActive ? ', current account' : ''}'
          '${unsupported ? ', not viewable yet' : (failed ? ', query failed' : '')}';
    }
    return '$label'
        '${email != null ? '，$email' : ''}'
        '${isActive ? '，当前账号' : ''}'
        '${unsupported ? '，暂不可查看' : (failed ? '，查询失败' : '')}';
  }

  Widget _accountTrigger(
    UsageSource source,
    UsageSourceAccount account, {
    required bool isOpen,
    required bool isActive,
  }) {
    final ink = DshColors.ink(context);
    final ink2 = DshColors.ink2(context);
    final line = DshColors.line(context);
    final brand = DshColors.brand(context);
    final bg = Theme.of(context).scaffoldBackgroundColor;
    final label = _accountLabel(source, account);
    final email = _accountEmail(account);
    final disabled = account.disabled;
    final showActive = !disabled && isActive;
    void toggle() => _toggleAccountPanel(source.id);
    return Semantics(
      key: ValueKey('usage-account-trigger-${source.id}'),
      container: true,
      button: true,
      expanded: isOpen,
      label: _triggerSemantics(source, label, email, showActive, disabled),
      onTap: toggle,
      excludeSemantics: true,
      child: Container(
        width: double.infinity,
        constraints: const BoxConstraints(minHeight: 48),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: isOpen ? brand : line, width: isOpen ? 1.5 : 1),
        ),
        child: InkWell(
          borderRadius: BorderRadius.circular(10),
          onTap: toggle,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 8, 8, 8),
            child: Row(
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        softWrap: false,
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: ink,
                          height: 1.25,
                        ),
                      ),
                      if (email != null) ...[
                        const SizedBox(height: 2),
                        Text(
                          email,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          softWrap: false,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: ink2,
                            height: 1.25,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (disabled) ...[
                  const SizedBox(width: 6),
                  _statusChip(
                    L10n.t('已停用', 'Disabled'),
                    ink2,
                    alpha: 0.10,
                  ),
                ] else if (showActive) ...[
                  const SizedBox(width: 6),
                  _statusChip(L10n.t('当前', 'Current'), DshColors.ok(context)),
                ],
                const SizedBox(width: 4),
                ExcludeSemantics(
                  child: Icon(
                    isOpen ? Icons.expand_less : Icons.expand_more,
                    size: 20,
                    color: ink2,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _readonlyHint(UsageSource source, String activeLabel) {
    final ink2 = DshColors.ink2(context);
    return Row(
      key: ValueKey('usage-account-readonly-${source.id}'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 1),
          child: ExcludeSemantics(
            child: Icon(Icons.info_outline, size: 14, color: ink2),
          ),
        ),
        const SizedBox(width: 5),
        Expanded(
          child: Text(
            L10n.t(
              '仅查看此账号，电脑端的当前账号仍为 $activeLabel。',
              'Viewing this account only; the active account on your computer is still $activeLabel.',
            ),
            style: TextStyle(fontSize: 11.5, height: 1.35, color: ink2),
          ),
        ),
      ],
    );
  }

  Widget _accountPanel(
    UsageSource source,
    UsageSourceAccount selected,
    UsageSourceAccount? active,
  ) {
    final surface = DshColors.surface(context);
    final line = DshColors.line(context);
    final dark = Theme.of(context).brightness == Brightness.dark;
    final viewingNonActive = active != null && selected.id != active.id;
    final items = source.accounts;
    Widget list = Column(
      children: [
        for (final account in items)
          _accountOption(
            source,
            account,
            selected: account.id == selected.id,
            active: active,
          ),
      ],
    );
    if (items.length > 5) {
      list = ConstrainedBox(
        constraints: const BoxConstraints(maxHeight: 5 * 48.0),
        child: SingleChildScrollView(child: list),
      );
    }
    return Container(
      key: ValueKey('usage-account-panel-${source.id}'),
      width: double.infinity,
      decoration: BoxDecoration(
        color: surface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: line),
        // 复用现有卡片阴影 token，避免其它皮肤不一致。
        boxShadow: dark ? DshTheme.shadowDark : DshTheme.shadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(padding: const EdgeInsets.all(4), child: list),
          if (viewingNonActive) ...[
            Container(height: 1, color: line),
            Padding(
              padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
              child: _readonlyHint(source, _accountLabel(source, active)),
            ),
          ],
        ],
      ),
    );
  }

  Widget _accountOption(
    UsageSource source,
    UsageSourceAccount account, {
    required bool selected,
    required UsageSourceAccount? active,
  }) {
    final ink = DshColors.ink(context);
    final ink2 = DshColors.ink2(context);
    final brand = DshColors.brand(context);
    final brandSoft = DshColors.brandSoft(context);
    final label = _accountLabel(source, account);
    final email = _accountEmail(account);
    final disabled = account.disabled;
    final isActive = !disabled && active != null && account.id == active.id;
    final failure = account.failure;
    final isUnsupported = failure == 'unsupported-multi-account';
    final failed = _accountFailed(account);
    final chips = <Widget>[
      if (disabled)
        _statusChip(L10n.t('已停用', 'Disabled'), ink2, alpha: 0.10),
      if (!disabled && isActive)
        _statusChip(L10n.t('当前', 'Current'), DshColors.ok(context)),
      if (!disabled && failed)
        isUnsupported
            ? _statusChip(
                L10n.t('暂不可查看', 'Not viewable yet'),
                ink2,
                alpha: 0.10,
              )
            : _statusChip(
                L10n.t('查询失败', 'Query failed'),
                DshColors.warn(context),
              ),
    ];
    final largeText = MediaQuery.textScalerOf(context).scale(1.0) >= 1.3;
    final inlineChips = !largeText;
    void onTap() => _selectAccount(source.id, account.id);
    return Semantics(
      key: ValueKey('usage-account-option-${source.id}-${account.id}'),
      container: true,
      button: true,
      selected: selected,
      label: _optionSemantics(label, email, isActive, disabled, failure, account.available),
      onTap: onTap,
      excludeSemantics: true,
      child: Container(
        constraints: const BoxConstraints(minHeight: 48),
        decoration: BoxDecoration(
          color: selected ? brandSoft : Colors.transparent,
          borderRadius: BorderRadius.circular(8),
        ),
        child: InkWell(
          borderRadius: BorderRadius.circular(8),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                SizedBox(
                  width: 22,
                  child: selected
                      ? ExcludeSemantics(
                          child: Icon(Icons.check, size: 18, color: brand),
                        )
                      : null,
                ),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        label,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          color: ink,
                          height: 1.25,
                        ),
                      ),
                      if (email != null) ...[
                        const SizedBox(height: 1),
                        Text(
                          email,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11.5,
                            color: ink2,
                            height: 1.3,
                          ),
                        ),
                      ],
                      if (!inlineChips && chips.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(top: 5),
                          child: Wrap(
                            spacing: 4,
                            runSpacing: 4,
                            children: chips,
                          ),
                        ),
                    ],
                  ),
                ),
                if (inlineChips && chips.isNotEmpty) ...[
                  const SizedBox(width: 8),
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      for (var i = 0; i < chips.length; i++)
                        Padding(
                          padding: EdgeInsets.only(left: i == 0 ? 0 : 4),
                          child: chips[i],
                        ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  String _failureCopy(String code) => switch (code) {
    'needs-relogin' => L10n.t(
        '此账号登录已失效，请在电脑端重新登录后刷新。',
        "This account's sign-in has expired. Sign in again on your computer, then refresh.",
      ),
    'missing-credential' => L10n.t(
        '此账号缺少可用凭据，无法查询额度。请在电脑端重新配置后刷新。',
        "This account has no usable credentials, so its quota can't be read. Reconfigure it on your computer, then refresh.",
      ),
    'timeout' => L10n.t(
        '查询此账号超时，请稍后刷新重试。',
        'Querying this account timed out. Refresh and try again later.',
      ),
    'provider-unavailable' => L10n.t(
        '此账号的提供方暂时不可用，请稍后刷新重试。',
        "This account's provider is temporarily unavailable. Refresh and try again later.",
      ),
    'unsupported-multi-account' => L10n.t(
        '暂不可查看此账号的用量。Codex 目前仅支持查看当前账号的额度，其它账号将在电脑端插件支持后可用。',
        "Usage for this account isn't viewable yet. Codex quota is only available for the active account for now; other accounts will work once the desktop plugin supports them.",
      ),
    _ => L10n.t(
        '此账号的额度暂时无法查询，请稍后刷新重试。',
        "Usage for this account can't be queried right now. Refresh and try again later.",
      ),
  };

  Widget _accountBody(UsageSource source, UsageSourceAccount account) {
    // GitHub #113：停用优先于 failure/不可用/配额字段；显示固定中性文案，无进度条/额度/窗口。
    if (account.disabled) return _disabledBlock();
    final failure = account.failure;
    final effectiveFailure = failure ?? (!account.available ? '' : null);
    if (effectiveFailure != null) {
      return effectiveFailure == 'unsupported-multi-account'
          ? _unsupportedBlock()
          : _failureBlock(effectiveFailure);
    }
    final hasWindows = account.windows.isNotEmpty;
    final hasCredits = account.credits != null;
    final hasLimit = account.individualLimit != null;
    if (!hasWindows && !hasCredits && !hasLimit) {
      return Text(
        L10n.t('此账号暂无额度数据', 'No quota data for this account'),
        style: TextStyle(fontSize: 12.5, color: DshColors.ink2(context)),
      );
    }
    return _quotaSections(
      windows: account.windows,
      credits: account.credits,
      individualLimit: account.individualLimit,
    );
  }

  Widget _neutralAccountBlock({required Key key, required String text}) {
    final ink2 = DshColors.ink2(context);
    final line = DshColors.line(context);
    final bg = Theme.of(context).scaffoldBackgroundColor;
    return Semantics(
      key: key,
      container: true,
      liveRegion: true,
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: line),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 1),
              child: ExcludeSemantics(
                child: Icon(Icons.info_outline, size: 18, color: ink2),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                text,
                style: TextStyle(fontSize: 12.5, height: 1.4, color: ink2),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _unsupportedBlock() => _neutralAccountBlock(
        key: const ValueKey('usage-account-unsupported'),
        text: _failureCopy('unsupported-multi-account'),
      );

  Widget _disabledBlock() => _neutralAccountBlock(
        key: const ValueKey('usage-account-disabled-body'),
        text: L10n.t(
          '此账号已在电脑端停用，不查询额度。',
          'This account is disabled on your computer; its quota is not queried.',
        ),
      );

  Widget _failureBlock(String code) {
    final ink = DshColors.ink(context);
    final warn = DshColors.warn(context);
    return Semantics(
      key: ValueKey('usage-account-failure-$code'),
      container: true,
      liveRegion: true,
      child: Container(
        width: double.infinity,
        padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
        decoration: BoxDecoration(
          color: warn.withValues(alpha: 0.10),
          borderRadius: BorderRadius.circular(10),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 1),
              child: ExcludeSemantics(
                child: Icon(Icons.error_outline, size: 17, color: warn),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                _failureCopy(code),
                style: TextStyle(fontSize: 12.5, height: 1.4, color: ink),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _balanceBody(UsageSource source) {
    final currency = source.currency == 'CNY'
        ? '¥'
        : (source.currency == null || source.currency!.isEmpty
              ? ''
              : '${source.currency} ');
    final amount = source.amountNumber;
    final amountColor = source.available ? DshColors.brand(context) : DshColors.ink3(context);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        Text(
          currency,
          style: TextStyle(
            fontSize: 16,
            fontWeight: FontWeight.w600,
            color: amountColor,
          ),
        ),
        Text(
          amount == null ? (source.amount ?? '—') : amount.toStringAsFixed(2),
          style: TextStyle(
            fontSize: 28,
            fontWeight: FontWeight.w700,
            color: amountColor,
          ),
        ),
        const SizedBox(width: 8),
        Padding(
          padding: const EdgeInsets.only(bottom: 4),
          child: Text(
            source.available
                ? L10n.t('可用余额', 'available balance')
                : L10n.t('余额不可用', 'balance unavailable'),
            style: TextStyle(fontSize: 12, color: DshColors.ink3(context)),
          ),
        ),
      ],
    );
  }

  Widget _quotaBody(UsageSource source) {
    return _quotaSections(
      windows: source.windows,
      credits: source.credits,
      individualLimit: source.individualLimit,
    );
  }

  Widget _quotaSections({
    required List<UsageWindow> windows,
    UsageCredits? credits,
    UsageIndividualLimit? individualLimit,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (final window in windows) _windowRow(window),
        if (credits != null) ...[
          if (windows.isNotEmpty) const SizedBox(height: 12),
          _detailRow(L10n.t('Credits', 'Credits'), _creditsText(credits)),
        ],
        if (individualLimit != null) ...[
          if (windows.isNotEmpty || credits != null) const SizedBox(height: 8),
          _detailRow(
            L10n.t('个人消费上限', 'Individual limit'),
            '${individualLimit.remaining} / ${individualLimit.limit}',
            sub: L10n.t('已用 ', 'Used ') + individualLimit.used,
          ),
        ],
      ],
    );
  }

  Widget _windowRow(UsageWindow window) {
    final remaining = window.remainingPercent.clamp(0, 100).toDouble();
    final color = _quotaColor(remaining);
    return Padding(
      padding: const EdgeInsets.only(bottom: 13),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Row(
                  children: [
                    Flexible(
                      child: Text(
                        _windowName(window.window),
                        style: const TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    if (window.limited) ...[
                      const SizedBox(width: 6),
                      _statusChip(
                        L10n.t('已限流', 'Rate limited'),
                        DshColors.danger(context),
                      ),
                    ],
                  ],
                ),
              ),
              Text(
                '${_percentText(remaining)}${L10n.t(' 剩余', ' left')}',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w700,
                  color: color,
                ),
              ),
            ],
          ),
          const SizedBox(height: 7),
          ClipRRect(
            borderRadius: BorderRadius.circular(99),
            child: LinearProgressIndicator(
              value: remaining / 100,
              minHeight: 7,
              backgroundColor: color.withValues(alpha: 0.14),
              valueColor: AlwaysStoppedAnimation<Color>(color),
            ),
          ),
          if (window.resetAt != null) ...[
            const SizedBox(height: 5),
            Text(
              _resetText(window.resetAt!),
              style: TextStyle(fontSize: 11, color: DshColors.ink3(context)),
            ),
          ],
        ],
      ),
    );
  }

  String _creditsText(UsageCredits credits) {
    if (credits.unlimited) return L10n.t('无限', 'Unlimited');
    final value = credits.balance ?? '—';
    if (value == '—' || value.startsWith('\$')) return value;
    return '\$$value';
  }

  Widget _detailRow(String label, String value, {String? sub}) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                label,
                style: TextStyle(
                  fontSize: 12.5,
                  color: DshColors.ink2(context),
                ),
              ),
              if (sub != null)
                Text(
                  sub,
                  style: TextStyle(
                    fontSize: 11,
                    color: DshColors.ink3(context),
                  ),
                ),
            ],
          ),
        ),
        Text(
          value,
          style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
        ),
      ],
    );
  }

  Widget _notice(String text, IconData icon, Color color) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Row(
        children: [
          Icon(icon, size: 17, color: color),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              style: TextStyle(fontSize: 12, color: color, height: 1.35),
            ),
          ),
        ],
      ),
    );
  }

  Widget _statusChip(String text, Color color, {double alpha = 0.12}) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: color.withValues(alpha: alpha),
        borderRadius: BorderRadius.circular(99),
      ),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 10.5,
          color: color,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }

  Color _quotaColor(double percent) {
    if (percent < 20) return DshColors.danger(context);
    if (percent < 50) return DshColors.warn(context);
    return DshColors.ok(context);
  }

  String _windowName(String id) => switch (id) {
    '5h' => L10n.t('5 小时滚动窗口', '5-hour rolling window'),
    'weekly' => L10n.t('每周窗口', 'Weekly window'),
    'monthly' => L10n.t('每月窗口', 'Monthly window'),
    'credits' => L10n.t('Credits', 'Credits'),
    _ => id,
  };

  String _percentText(double value) => value == value.roundToDouble()
      ? '${value.round()}%'
      : '${value.toStringAsFixed(1)}%';

  String _resetText(DateTime resetAt) {
    final local = resetAt.toLocal();
    final delta = resetAt.difference(_now);
    if (delta.isNegative) {
      return L10n.t(
        '已到重置时间 · ${_formatDate(resetAt)}',
        'Reset due · ${_formatDate(resetAt)}',
      );
    }
    final totalSeconds = delta.inSeconds;
    final totalMinutes = delta.inMinutes;
    final relative = totalSeconds < 60
        ? L10n.t('$totalSeconds 秒后', 'in ${totalSeconds}s')
        : totalMinutes < 60
        ? L10n.t('$totalMinutes 分钟后', 'in ${totalMinutes}m')
        : totalMinutes < 24 * 60
        ? L10n.t('${delta.inHours} 小时后', 'in ${delta.inHours}h')
        : L10n.t('${delta.inDays} 天后', 'in ${delta.inDays}d');
    return '${L10n.t('重置 ', 'Resets ')}${_formatDate(local)} · $relative';
  }

  String _formatDate(DateTime date) {
    final local = date.toLocal();
    final hh = local.hour.toString().padLeft(2, '0');
    final mm = local.minute.toString().padLeft(2, '0');
    return '${local.month}/${local.day} $hh:$mm';
  }
}
