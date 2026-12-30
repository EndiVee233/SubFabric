/* 安装/卸载数据边界（Electron + NSIS）：
   ① 覆盖安装沿用已有安装目录，不先清空它；
   ② 只删程序文件，数据目录（asr/models、projects、videos、.profile …）一个字节都不碰；
   ③ 卸载默认**全部保留**，要连数据一起清空必须显式 /DELETE-DATA；
   ④ 静默卸载不弹窗，也一律按保留处理。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const nsh = fs.readFileSync(path.join(root, 'desktop/installer.nsh'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'desktop/package.json'), 'utf8'));

/* ── Electron 侧（NSIS） ──────────────────────────────────── */
assert.match(nsh, /!macro customInit/, 'Electron 侧安装前要处理已有目录');
assert.match(nsh, /!macro customRemoveFiles/, 'Electron 侧自己决定删哪些文件');
for (const name of ['SfKeepAsr', 'SfKeepProjects', 'SfKeepConfig']) {
  assert.match(nsh, new RegExp('StrCpy \\$' + name + ' "1"'), '默认保留：' + name);
}
assert.match(nsh, /GetOptions[\s\S]{0,80}\/DELETE-DATA/, '卸载支持显式删除数据');
assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false, 'Electron 默认不删 AppData');
assert.equal(pkg.build.nsis.include, 'installer.nsh', 'Electron 卸载自定义脚本已接入');

console.log('installer-data: Electron NSIS 默认保留数据、只删程序文件、/DELETE-DATA 才清空');
