import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import semver from 'semver';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const peerLock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
  .packages[''].peerDependencies;
const hostedRc = '0.2.2-rc.1';
const supportedReleases = [
  '0.1.0-rc.6',
  '0.2.0-rc.1',
  '0.2.1-rc.5',
  '0.2.2-alpha.3',
  hostedRc,
  '0.2.2',
  // 0.2.3 起宿主把模型目录端点改名（session/modelCatalog → models/catalog），本插件用能力
  // 探测而不是版本门禁处理该变化；peer 范围仍需接受 0.2.3 的预发布与稳定版，否则安装期就被拒。
  '0.2.2-rc.5',
  '0.2.3-alpha.3',
  '0.2.3-alpha.4',
  '0.2.3-rc.1',
  '0.2.3',
];

// 宿主 `dsh-app-boot` 的 evaluatePluginCompatibility() 用
// `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` 判定
// （0.3.0-rc.1 `lib/index.js:7987-7988` 实证）。因此 peer 范围必须在**两种模式**下
// 都给出同一组接受/拒绝结论：只测 npm 默认模式会漏掉 0.4.0-rc.1 这类预发布。
const MODES = [
  ['npm-default', undefined],
  ['host-includePrerelease', { includePrerelease: true }],
];

test('declared DSH peer range and lock agree with supported host releases', () => {
  for (const name of [
    '@deepseek-ai/dsh-credentials',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-sandbox-policy',
    '@deepseek-ai/dsh-scope',
  ]) {
    const range = manifest.peerDependencies[name];
    assert.equal(range, peerLock[name], `${name} package.json and package-lock.json differ`);
    for (const [mode, options] of MODES) {
      const satisfies = (version) => semver.satisfies(version, range, options);
      for (const version of supportedReleases) {
        assert.equal(satisfies(version), true, `${name}@${version} must be installable (${mode})`);
      }
      assert.equal(satisfies('0.1.0-rc.5'), false, `${name} must keep its lower bound (${mode})`);
      assert.equal(satisfies('0.1.0-rc.10'), true, `${name} should accept later 0.1.0 release candidates (${mode})`);
      // 0.2.x 行为不变（0.2.4 stable 在旧 `<0.3.0` 上界下本就被接受）。
      for (const version of ['0.2.3', '0.2.4']) {
        assert.equal(satisfies(version), true, `${name}@${version} must stay installable (${mode})`);
      }
      // DSH 0.3.0：stable 由第一条分支 `<=0.3.0` 纳入；预发布由显式
      // `>=0.3.0-0 <0.3.0` 分支纳入（npm 默认 semver 不会用裸 stable 上界匹配预发布，
      // 但宿主 includePrerelease 模式会）。两种模式都必须接受全部 0.3.0 形态。
      for (const version of ['0.3.0-0', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.4', '0.3.0']) {
        assert.equal(satisfies(version), true, `${name}@${version} must be installable (${mode})`);
      }
      // DSH 0.4.0：裸上界 `<=0.4.0` 收纳 0.4.0 稳定版与 0.3.x 稳定版；
      // 0.4.0 预发布由显式 `>=0.4.0-0 <0.4.0` 分支收纳（npm 默认语义不会用裸
      // stable 上界匹配预发布，但宿主 includePrerelease 模式会）。
      for (const version of ['0.4.0-0', '0.4.0-alpha.1', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0', '0.3.1']) {
        assert.equal(satisfies(version), true, `${name}@${version} must be installable (${mode})`);
      }
      // 上界保护：0.4.1 与 0.5.0（含预发布）在两种模式下都必须拒绝。
      for (const version of ['0.4.1-rc.1', '0.4.1', '0.5.0-rc.1', '0.5.0']) {
        assert.equal(satisfies(version), false, `${name} must reject ${version} (${mode})`);
      }
      // 裸上界 `<=0.4.0` 的副作用：npm 默认模式仍拒 0.3.1 预发布；
      // 宿主 includePrerelease 模式会放行（与 0.2.4 预发布同理），见 docs/09-compatibility.md。
      assert.equal(satisfies('0.3.1-rc.1'), options?.includePrerelease === true, `${name} 0.3.1-rc.1 (${mode})`);
    }
  }
  assert.equal(semver.satisfies('3.19.0', manifest.peerDependencies['@deepseek-ai/schemastery']), true);
});

// 0.2.3-alpha.3 起宿主把 schemastery 提到 `~3.20.0-alpha.N`（预发布），而 `>=3.18.1`
// 按 npm 默认语义**不接受任何 3.20.0 预发布**——npm 装包会 ERESOLVE，pnpm（本仓库
// 文档化路径）只告警但仍是不满足。修法与上面的 `dsh-*` peer 相同：加显式预发布分支。
test('schemastery peer range accepts 3.20.0 prereleases while keeping the 3.18.1 lower bound', () => {
  const range = manifest.peerDependencies['@deepseek-ai/schemastery'];
  assert.equal(range, peerLock['@deepseek-ai/schemastery'], 'package.json and package-lock.json differ');
  // 旧宿主仍可装
  for (const version of ['3.18.1', '3.18.9', '3.19.0', '3.19.1']) {
    assert.equal(semver.satisfies(version, range), true, `schemastery@${version} must stay installable`);
  }
  // 0.2.3-alpha.3（~3.20.0-alpha.2）/ alpha.4（~3.20.0-alpha.3）以及后续 rc/stable
  for (const version of ['3.20.0-alpha.0', '3.20.0-alpha.2', '3.20.0-alpha.3', '3.20.0-rc.1', '3.20.0']) {
    assert.equal(semver.satisfies(version, range), true, `schemastery@${version} must be accepted`);
  }
  // 下界仍守住：3.17.x 不可声明为满足
  assert.equal(semver.satisfies('3.17.9', range), false, 'must keep the 3.18.1 lower bound');
});
