// 旧宿主仅运行时降级 Git 分支图上限（不写回全局偏好）。
//
// 覆盖：
// - 真旧宿主（graphTipsMax == null、无 POST/graphAll）：运行时上限降为 5，
//   全局偏好（store 与 SharedPreferences）保持原值（不限），提示「暂按最多 5 个勾选分支显示」；
// - 偏好 10：运行时降为 5，偏好仍为 10；
// - 旧宿主降级后切回支持 graphAll 的新宿主（新 sheet/新 controller 冷路径）：
//   偏好仍为不限，自动进入 all 模式并隐藏筛选按钮。

import 'package:dsh_mobile_app/api.dart';
import 'package:dsh_mobile_app/git_browser_controller.dart';
import 'package:dsh_mobile_app/git_models.dart';
import 'package:dsh_mobile_app/l10n.dart';
import 'package:dsh_mobile_app/screens/git_browser_sheet.dart';
import 'package:dsh_mobile_app/store.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _branchCount = 12;

GitBranch _branch(int i) => GitBranch(
  name: 'refs/heads/b$i',
  displayName: 'b$i',
  oid: 'oid-$i',
  kind: 'local',
  current: i == 0,
);

const _repo = GitRepository(
  repositoryId: 'repo',
  name: 'repo',
  headOid: 'oid-0',
  currentBranch: 'refs/heads/b0',
);

/// 真旧宿主：只有 graph 能力，无 graphTips/POST、无 graphAll。
const _trueLegacyCaps = GitReadCapabilities(
  available: true,
  features: {'graph': true},
);

const _graphAllCaps = GitReadCapabilities(
  available: true,
  features: {'graph': true, 'refsDetail': true},
  graphTipsMax: 128,
  graphTipsGetMax: 32,
  graphAllPageSize: 16,
  graphAllMaxRefs: 4096,
  graphAllMaxScan: 5000,
);

GitGraphPage _page(List<GitGraphTip> tips) => GitGraphPage(
  snapshotId: 'snapshot',
  commits: const [GitCommitSummary(oid: 'c1', subject: 'commit 1')],
  tips: tips,
);

/// 真旧宿主 fake：只实现 [GitReadApi]，不实现 POST/all 接口。
class _LegacyGraphApi implements GitReadApi {
  int graphCalls = 0;

  @override
  Future<GitReadCapabilities> capabilities(String sessionId) async =>
      _trueLegacyCaps;

  @override
  Future<GitRepository> repository(String sessionId) async => _repo;

  @override
  Future<List<GitBranch>> branches(
    String sessionId,
    String repositoryId,
  ) async => [for (var i = 0; i < _branchCount; i++) _branch(i)];

  @override
  Future<GitGraphPage> graph(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async {
    graphCalls += 1;
    return _page(tips);
  }

  @override
  Future<GitCommitDetails> commitDetails(
    String sessionId,
    String repositoryId,
    String oid, {
    String? filesCursor,
    int filesLimit = 100,
  }) async => GitCommitDetails(oid: oid);

  @override
  Future<GitWorktreeSnapshot> worktree(
    String sessionId,
    String repositoryId,
  ) async => const GitWorktreeSnapshot(repositoryId: 'repo', snapshotId: 'wt');

  @override
  Future<GitFilePreview> preview(
    String sessionId,
    String repositoryId, {
    required String kind,
    required String path,
    String? snapshotId,
    String? oid,
  }) async => GitFilePreview(repositoryId: repositoryId, kind: kind, path: path);

  @override
  Future<GitFileList> files(
    String sessionId,
    String repositoryId, {
    String? q,
    int limit = 200,
  }) async => const GitFileList();

  @override
  Future<GitFileHistoryPage> fileHistory(
    String sessionId,
    String repositoryId, {
    required String path,
    String? cursor,
    int limit = 20,
  }) async => const GitFileHistoryPage();
}

/// 支持 graphAll 与 POST 的新宿主 fake。
class _GraphAllApi implements GitReadApi, GitGraphPostApi, GitGraphAllApi {
  int allCalls = 0;
  int graphCalls = 0;

  @override
  Future<GitReadCapabilities> capabilities(String sessionId) async =>
      _graphAllCaps;

  @override
  Future<GitRepository> repository(String sessionId) async => _repo;

  @override
  Future<List<GitBranch>> branches(
    String sessionId,
    String repositoryId,
  ) async => [for (var i = 0; i < _branchCount; i++) _branch(i)];

  @override
  Future<GitGraphPage> graph(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async {
    graphCalls += 1;
    return _page(tips);
  }

  @override
  Future<GitGraphPage> graphPost(
    String sessionId,
    String repositoryId,
    List<GitGraphTip> tips, {
    String? snapshotId,
    String? cursor,
    int limit = 100,
    Duration timeout = const Duration(seconds: 15),
  }) async {
    graphCalls += 1;
    return _page(tips);
  }

  @override
  Future<GitGraphPage> graphAll(
    String sessionId,
    String repositoryId, {
    required bool all,
    String? focus,
    String? snapshotId,
    String? cursor,
    int limit = 16,
    Duration timeout = const Duration(seconds: 35),
  }) async {
    allCalls += 1;
    return const GitGraphPage(
      commits: [GitCommitSummary(oid: 'all-1', subject: 'all commit')],
      snapshotId: 'all-snapshot',
      all: true,
      pageSize: 16,
      pageStart: 0,
      focusOid: 'all-1',
    );
  }

  @override
  Future<GitCommitDetails> commitDetails(
    String sessionId,
    String repositoryId,
    String oid, {
    String? filesCursor,
    int filesLimit = 100,
  }) async => GitCommitDetails(oid: oid);

  @override
  Future<GitWorktreeSnapshot> worktree(
    String sessionId,
    String repositoryId,
  ) async => const GitWorktreeSnapshot(repositoryId: 'repo', snapshotId: 'wt');

  @override
  Future<GitFilePreview> preview(
    String sessionId,
    String repositoryId, {
    required String kind,
    required String path,
    String? snapshotId,
    String? oid,
  }) async => GitFilePreview(repositoryId: repositoryId, kind: kind, path: path);

  @override
  Future<GitFileList> files(
    String sessionId,
    String repositoryId, {
    String? q,
    int limit = 200,
  }) async => const GitFileList();

  @override
  Future<GitFileHistoryPage> fileHistory(
    String sessionId,
    String repositoryId, {
    required String path,
    String? cursor,
    int limit = 20,
  }) async => const GitFileHistoryPage();
}

Future<({GitBrowserController controller, AppStore store})> _mountSheet(
  WidgetTester tester, {
  required GitReadApi api,
  required AppStore store,
  Size size = const Size(390, 844),
}) async {
  final controller = GitBrowserController(
    api,
    branchLimit: store.gitGraphBranchLimit,
  );
  final scroll = ScrollController();
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(
    home: Scaffold(
      body: GitBrowserSheet(
        controller: controller,
        scrollController: scroll,
        tabs: const ['graph'],
        store: store,
      ),
    ),
  ));
  await controller.open('session-a');
  await tester.pump(const Duration(milliseconds: 400));
  await tester.pump(const Duration(milliseconds: 200));
  return (controller: controller, store: store);
}

Future<void> _tapBranchFilter(WidgetTester tester, int index) async {
  final target = find.byKey(Key('git-filter-refs/heads/b$index'));
  if (target.evaluate().isEmpty) {
    final scrollable = find.descendant(
      of: find.byKey(const Key('git-graph-branch-list')),
      matching: find.byType(Scrollable),
    );
    await tester.scrollUntilVisible(target, 80, scrollable: scrollable);
  }
  await tester.tap(target);
  await tester.pump(const Duration(milliseconds: 100));
  await tester.pumpAndSettle();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    L10n.lang = 'en';
  });

  testWidgets('真旧宿主（无 graphTips/POST）：不限档仅运行时降级 5，不写回全局偏好', (tester) async {
    SharedPreferences.setMockInitialValues({
      'dsh_mr_git_graph_branch_limit': 'unlimited',
    });
    final store = AppStore();
    await store.loadPrefs();
    L10n.lang = 'en'; // loadPrefs 会按偏好语言重置，测试固定英文文案。
    expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);

    final api = _LegacyGraphApi();
    final mounted = await _mountSheet(tester, api: api, store: store);
    addTearDown(mounted.controller.dispose);
    final controller = mounted.controller;

    // 真旧宿主 fixture 自证：无 graphTips（无 POST）、无 graphAll，且未实现 POST/all 接口。
    expect(controller.state.capabilities?.graphTipsMax, isNull);
    expect(controller.state.capabilities?.supportsGraphPost, isFalse);
    expect(controller.state.capabilities?.graphAll, isFalse);
    expect(api, isNot(isA<GitGraphPostApi>()));
    expect(api, isNot(isA<GitGraphAllApi>()));
    expect(controller.graphAllMode, isFalse);

    // 仅运行时降级为 five；偏好保持 unlimited（store 与 SharedPreferences 都不变）。
    expect(controller.branchLimit, GitGraphBranchLimit.five);
    expect(controller.effectiveSelectionCap, 5);
    expect(controller.state.selectedBranches, hasLength(1));
    expect(controller.state.selectedBranches.length, lessThanOrEqualTo(5));
    expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
    final prefs = await SharedPreferences.getInstance();
    expect(
      prefs.getString('dsh_mr_git_graph_branch_limit'),
      'unlimited',
      reason: '旧宿主不得把全局偏好写回 5',
    );
    expect(find.byKey(const Key('git-graph-filter')), findsOneWidget);
    expect(
      find.text(
        'This desktop does not support all-branch graphs; showing up to 5 selected branches for now',
      ),
      findsOneWidget,
      reason: '按既有提示语义说明暂按最多 5 个勾选分支显示',
    );
    expect(api.graphCalls, greaterThanOrEqualTo(1));
    expect(tester.takeException(), isNull);

    // 选择集上限 5：加到 5 个后第 6 个触发快捷档位；旧宿主 10/不限不可点。
    for (var i = 1; i < 5; i++) {
      await controller.toggleGraphBranch(_branch(i));
    }
    await tester.pump(const Duration(milliseconds: 100));
    expect(controller.state.selectedBranches, hasLength(5));
    await tester.tap(find.byKey(const Key('git-graph-filter')));
    await tester.pump(const Duration(milliseconds: 200));
    await _tapBranchFilter(tester, 5);
    expect(find.byKey(const Key('git-graph-limit-10')), findsOneWidget);
    expect(
      tester.widget<InkWell>(find.byKey(const Key('git-graph-limit-10'))).onTap,
      isNull,
      reason: '旧宿主不得升到 10 档',
    );
    expect(
      tester
          .widget<InkWell>(find.byKey(const Key('git-graph-limit-unlimited')))
          .onTap,
      isNull,
    );
    await tester.tap(find.byKey(const Key('git-graph-limit-cancel')));
    await tester.pumpAndSettle();
    expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
    expect(prefs.getString('dsh_mr_git_graph_branch_limit'), 'unlimited');
  });

  test('真旧宿主 controller：不限档运行时降级 5、effectiveSelectionCap=5，不进入 all 模式', () async {
    final api = _LegacyGraphApi();
    final controller = GitBrowserController(
      api,
      branchLimit: GitGraphBranchLimit.unlimited,
    );
    addTearDown(controller.dispose);
    await controller.open('session-a');
    expect(controller.branchLimit, GitGraphBranchLimit.five);
    expect(controller.effectiveSelectionCap, 5);
    expect(controller.graphAllMode, isFalse);
    expect(api.graphCalls, 0);
    await controller.openBranch(controller.state.selectedBranches.first);
    expect(controller.state.graphAll, isFalse);
    expect(api.graphCalls, 1);
  });

  testWidgets('旧宿主降级后重连支持 graphAll 的新宿主（冷路径）：偏好仍不限并自动进入 all 模式', (tester) async {
    SharedPreferences.setMockInitialValues({
      'dsh_mr_git_graph_branch_limit': 'unlimited',
    });
    final store = AppStore();
    await store.loadPrefs();
    L10n.lang = 'en';

    final legacyApi = _LegacyGraphApi();
    final oldMounted = await _mountSheet(
      tester,
      api: legacyApi,
      store: store,
    );
    expect(oldMounted.controller.branchLimit, GitGraphBranchLimit.five);
    expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('dsh_mr_git_graph_branch_limit'), 'unlimited');
    oldMounted.controller.dispose();

    // 断开旧宿主：卸载旧 sheet；新连接由新 controller/sheet 承载同一全局偏好。
    await tester.pumpWidget(const SizedBox());
    await tester.pumpAndSettle();

    final newApi = _GraphAllApi();
    final mounted = await _mountSheet(tester, api: newApi, store: store);
    addTearDown(mounted.controller.dispose);
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump(const Duration(milliseconds: 300));

    expect(mounted.controller.branchLimit, GitGraphBranchLimit.unlimited);
    expect(mounted.controller.graphAllMode, isTrue);
    expect(newApi.allCalls, greaterThanOrEqualTo(1));
    expect(find.byKey(const Key('git-graph-filter')), findsNothing);
    expect(find.byKey(const Key('git-graph-all-label')), findsOneWidget);
    expect(store.gitGraphBranchLimit, GitGraphBranchLimit.unlimited);
    expect(prefs.getString('dsh_mr_git_graph_branch_limit'), 'unlimited');
    expect(tester.takeException(), isNull);
  });
}
