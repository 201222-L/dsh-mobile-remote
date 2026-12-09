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
