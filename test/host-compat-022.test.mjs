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
  '0.2.3-alpha.3',
  '0.2.3-rc.1',
  '0.2.3',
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
    for (const version of supportedReleases) {
      assert.equal(semver.satisfies(version, range), true, `${name}@${version} must be installable`);
    }
    assert.equal(semver.satisfies('0.1.0-rc.5', range), false, `${name} must keep its lower bound`);
    assert.equal(semver.satisfies('0.1.0-rc.10', range), true, `${name} should accept later 0.1.0 release candidates`);
    // 0.2.3 稳定版由 `<0.3.0` 覆盖，预发布由 `>=0.2.3-0 <0.2.3` 分支覆盖（默认 semver
    // 语义不会把裸区间上界认作覆盖预发布版本）。下一批次版本边界仍由下面这条断言守住。
    assert.equal(semver.satisfies('0.3.0-rc.1', range), false, `${name} must keep the next-major boundary`);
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
