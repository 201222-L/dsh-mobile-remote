import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import semver from 'semver';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const peerLock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))
  .packages[''].peerDependencies;
const hostedRc = '0.2.2-rc.1';
const supportedReleases = ['0.1.0-rc.6', '0.2.0-rc.1', '0.2.1-rc.5', '0.2.2-alpha.3', hostedRc, '0.2.2'];

// 宿主 `dsh-app-boot` 的 evaluatePluginCompatibility() 用
// `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` 判定
// （0.3.0-rc.1 `lib/index.js:7987-7988` 实证）。因此 peer 范围必须在**两种模式**下
// 都给出同一组接受/拒绝结论：只测 npm 默认模式会漏掉 0.4.0-rc.1 这类预发布。
const MODES = [
  ['npm-default', undefined],
  ['host-includePrerelease', { includePrerelease: true }],
];

test('declared DSH peer range and lock agree with latest 0.2.2-rc.1 prerelease dependencies', () => {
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
      for (const version of ['0.3.0-0', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0']) {
        assert.equal(satisfies(version), true, `${name}@${version} must be installable (${mode})`);
      }
      // 边界必须在两种模式下都拒绝：宿主用 includePrerelease 判定，若只写 `<0.4.0`
      // 会放行 0.4.0-rc.1 / 0.4.0-0；`<=0.3.0` 才能同时挡住 prerelease 与 stable。
      for (const version of ['0.3.1-rc.1', '0.3.1', '0.4.0-0', '0.4.0-rc.1', '0.4.0']) {
        assert.equal(satisfies(version), false, `${name} must reject ${version} (${mode})`);
      }
    }
  }
  assert.equal(semver.satisfies('3.19.0', manifest.peerDependencies['@deepseek-ai/schemastery']), true);
});
