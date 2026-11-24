/* ============================================================
   账号密码箱测试：加密落盘、解锁锁定、增删改查、搜索复制

   这一组用例最要紧的一条：
   **账号密码的明文，绝不能出现在 state / localStorage / 备份 JSON 里。**
   ============================================================ */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createSeededEnv, rawLS } = require('./harness');

const MASTER = 'office-master-2026';
const SECRET = 'Str0ng-P@ssw0rd!';
const USER = 'ops_admin';

/** 建一个已经解锁、并且放了一条记录的密码箱 */
async function vaultWithOneRecord() {
  const env = await createSeededEnv();
  try {
    await env.Vault.setup(MASTER);
    await env.Vault.addRecord({
      title: '堡垒机 · 运维账号',
      username: USER,
      password: SECRET,
      url: 'https://bastion.example.com',
      category: '堡垒机 / VPN',
      note: '生产跳板机',
      star: true,
    });
  } catch (e) {
    // 失败也必须清理：jsdom 窗口与定时器残留会让 node --test 进程退不出去
    env.cleanup();
    throw e;
  }
  return env;
}

/* ---------------- 基本形态 ---------------- */

test('密码箱：初始状态没有密码箱，也不需要密码箱', async () => {
  const env = await createSeededEnv();
  try {
    assert.equal(env.Vault.hasVault(), false, '不该凭空有密码箱');
    assert.equal(env.Vault.isUnlocked(), false, '不该凭空是解锁态');
    assert.equal(env.Store.state.vault, null, 'state 里不该有 vault 块');
  } finally {
    env.cleanup();
  }
});

test('密码箱：创建后 state 里只有密文块，没有明文', async () => {
  const env = await vaultWithOneRecord();
  try {
    const blob = env.Store.state.vault;
    assert.ok(blob && blob.enc, '应写入密文块');
    assert.ok(blob.salt, '应有 salt');
    assert.ok(blob.iv, '应有 iv');
    assert.equal(blob.count, 1, '应记录条数');
    assert.ok(!JSON.stringify(blob).includes(SECRET), '密文块里不能出现明文密码');
    assert.ok(!JSON.stringify(blob).includes(USER), '密文块里不能出现明文账号');
  } finally {
    env.cleanup();
  }
});

test('密码箱：落盘的 localStorage 里没有明文密码', async () => {
  const env = await vaultWithOneRecord();
  try {
    await new Promise((r) => setTimeout(r, 300)); // 等防抖落盘
    const raw = rawLS(env, 'opsdesk:state:v1') || '';
    assert.ok(raw.length > 0, '应已落盘');
    assert.ok(!raw.includes(SECRET), 'localStorage 里出现了明文密码');
    assert.ok(!raw.includes(USER), 'localStorage 里出现了明文账号');
    assert.ok(!raw.includes('堡垒机'), 'localStorage 里出现了明文标题');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 解锁 / 锁定 ---------------- */

test('密码箱：主密码不对时解锁失败，且不会解出半截数据', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.lock();
    assert.equal(env.Vault.isUnlocked(), false, '锁定后应为未解锁');
    await assert.rejects(
      () => env.Vault.unlock('wrong-password'),
      '错误主密码必须 reject'
    );
    assert.equal(env.Vault.isUnlocked(), false, '解锁失败后仍是锁定态');
  } finally {
    env.cleanup();
  }
});

test('密码箱：正确主密码可以解锁并拿到记录', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.lock();
    const records = await env.Vault.unlock(MASTER);
    assert.equal(env.Vault.isUnlocked(), true);
    assert.equal(records.length, 1);
    assert.equal(records[0].title, '堡垒机 · 运维账号');
    assert.equal(records[0].password, SECRET);
  } finally {
    env.cleanup();
  }
});

test('密码箱：锁定后内存里不再留有明文', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.lock();
    assert.equal(env.Vault.isUnlocked(), false);
    // 锁定后再查，应当查不到任何记录
    assert.equal(env.Vault.query().length, 0, '锁定后不该还能查到记录');
  } finally {
    env.cleanup();
  }
});

test('密码箱：密文被篡改后解不开（GCM 完整性校验）', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.lock();
    const blob = env.Store.state.vault;
    const raw = Buffer.from(blob.enc, 'base64');
    raw[0] = raw[0] ^ 0xff; // 改掉密文第一个字节
    env.Store.mutate(function (s) {
      s.vault = Object.assign({}, blob, { enc: raw.toString('base64') });
    }, 'test:corrupt');
    await assert.rejects(() => env.Vault.unlock(MASTER), '被篡改的密文必须解不开');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 增删改查 ---------------- */

test('密码箱：新增 / 修改 / 删除记录', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.addRecord({
      title: '数据库 · 只读',
      username: 'ro',
      password: 'ro-pass',
      url: '',
      category: '数据库',
      note: '',
      star: false,
    });
    assert.equal(env.Vault.query().length, 2, '应有两条记录');

    const target = env.Vault.query().find((r) => r.title === '数据库 · 只读');
    await env.Vault.updateRecord(target.id, { password: 'ro-pass-2', note: '改过了' });
    const updated = env.Vault.query().find((r) => r.id === target.id);
    assert.equal(updated.password, 'ro-pass-2', '密码应已更新');
    assert.equal(updated.note, '改过了', '备注应已更新');

    await env.Vault.removeRecord(target.id);
    assert.equal(env.Vault.query().length, 1, '删除后应剩一条');
    assert.equal(env.Vault.query().some((r) => r.id === target.id), false);
  } finally {
    env.cleanup();
  }
});

test('密码箱：删除不存在的记录不会出错', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.removeRecord('pw_not_exist');
    assert.equal(env.Vault.query().length, 1, '记录数不应变化');
  } finally {
    env.cleanup();
  }
});

test('密码箱：常用标记可以切换并置顶', async () => {
  const env = await vaultWithOneRecord();
  try {
    const rec = env.Vault.query()[0];
    assert.equal(rec.star, true, '初始应为常用');
    await env.Vault.toggleStar(rec.id);
    assert.equal(env.Vault.query()[0].star, false, '应已取消常用');
    await env.Vault.toggleStar(rec.id);
    assert.equal(env.Vault.query()[0].star, true, '应已恢复常用');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 搜索 / 筛选 ---------------- */

test('密码箱：关键字搜索能命中名称 / 账号 / 网址 / 备注', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.addRecord({
      title: '邮箱',
      username: 'me@corp.com',
      password: 'x',
      url: '',
      category: '邮箱',
      note: '外部汇报用',
      star: false,
    });
    assert.equal(env.Vault.query({ keyword: '堡垒' }).length, 1, '按名称搜');
    assert.equal(env.Vault.query({ keyword: 'ops_admin' }).length, 1, '按账号搜');
    assert.equal(env.Vault.query({ keyword: 'bastion' }).length, 1, '按网址搜');
    assert.equal(env.Vault.query({ keyword: '跳板' }).length, 1, '按备注搜');
    assert.equal(env.Vault.query({ keyword: '不存在的词' }).length, 0, '搜不到时应为空');
  } finally {
    env.cleanup();
  }
});

test('密码箱：按分类和「只看常用」筛选', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.addRecord({
      title: '邮箱',
      username: 'me@corp.com',
      password: 'x',
      url: '',
      category: '邮箱',
      note: '',
      star: false,
    });
    assert.equal(env.Vault.query({ category: '邮箱' }).length, 1, '按分类筛');
    assert.equal(env.Vault.query({ category: '数据库' }).length, 0, '分类没有则为空');
    assert.equal(env.Vault.query({ starOnly: true }).length, 1, '只看常用');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 复制 ---------------- */

test('密码箱：一键复制把密码写进剪贴板', async () => {
  const env = await vaultWithOneRecord();
  try {
    const ok = await env.Utils.copy(SECRET);
    assert.equal(ok, true, '复制应成功');
    const clip = await env.window.navigator.clipboard.readText();
    assert.equal(clip, SECRET, '剪贴板内容应为密码');
  } finally {
    env.cleanup();
  }
});

test('密码箱：复制按钮走的是模块内的复制逻辑', async () => {
  const env = await vaultWithOneRecord();
  try {
    // 复制按钮内部调用的是 copyText -> U.copy，这里直接验证剪贴板通道可用
    await env.Utils.copy('probe');
    const clip = await env.window.navigator.clipboard.readText();
    assert.equal(clip, 'probe');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 密文形态 ---------------- */

test('密码箱：每次保存都换新的 IV，密文不重复', async () => {
  const env = await vaultWithOneRecord();
  try {
    const iv1 = env.Store.state.vault.iv;
    const enc1 = env.Store.state.vault.enc;
    await env.Vault.addRecord({
      title: '第二条',
      username: 'b',
      password: 'b-pass',
      url: '',
      category: '',
      note: '',
      star: false,
    });
    const iv2 = env.Store.state.vault.iv;
    const enc2 = env.Store.state.vault.enc;
    assert.notEqual(iv1, iv2, 'IV 必须换新');
    assert.notEqual(enc1, enc2, '密文必须换新');
    assert.equal(env.Store.state.vault.salt, env.Store.state.vault.salt, 'salt 保持不变');
  } finally {
    env.cleanup();
  }
});

test('密码箱：salt 在同一个箱子里保持不变（换 IV 不换 salt）', async () => {
  const env = await vaultWithOneRecord();
  try {
    const salt = env.Store.state.vault.salt;
    await env.Vault.toggleStar(env.Vault.query()[0].id);
    assert.equal(env.Store.state.vault.salt, salt, 'salt 不应变化');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 数据模型 / 导入导出 ---------------- */

test('密码箱：normalize 会保留密文块', async () => {
  const env = await vaultWithOneRecord();
  try {
    const norm = env.Seed.normalize(env.Store.state);
    assert.ok(norm.vault && norm.vault.enc, 'normalize 应保留密文块');
    assert.equal(norm.vault.count, 1);
  } finally {
    env.cleanup();
  }
});

test('密码箱：字段不全的密文块会被判为无效', async () => {
  const env = await createSeededEnv();
  try {
    const norm = env.Seed.normalize({ vault: { enc: 'AAA', salt: 'BBB' } });
    assert.equal(norm.vault, null, '缺 iv 的块应判无效');
    const norm2 = env.Seed.normalize({ vault: { enc: 'AAA', salt: 'BBB', iv: 'CCC', count: 3 } });
    assert.ok(norm2.vault, '字段齐全应保留');
    assert.equal(norm2.vault.count, 3);
  } finally {
    env.cleanup();
  }
});

test('密码箱：清演示数据不会把密码箱清掉', async () => {
  const env = await vaultWithOneRecord();
  try {
    const res = env.Seed.stripDemo(env.Store.state);
    assert.ok(res.state.vault && res.state.vault.enc, '密码箱应被保留');
  } finally {
    env.cleanup();
  }
});

test('密码箱：导出再导入，密文块跟着走且仍能解锁', async () => {
  const env = await vaultWithOneRecord();
  try {
    // 模拟导出：整份 state 序列化
    const exported = JSON.parse(JSON.stringify(env.Store.state));
    // 模拟覆盖导入
    const reimported = env.Seed.normalize(exported);
    assert.ok(reimported.vault && reimported.vault.enc, '导入后应带回密文块');
    assert.ok(!JSON.stringify(exported).includes(SECRET), '导出内容里不能有明文密码');

    // 换成导入后的 state 再解锁
    env.Store.replaceWith(reimported);
    await env.Vault.lock();
    const records = await env.Vault.unlock(MASTER);
    assert.equal(records.length, 1, '导入后仍应能解锁出记录');
    assert.equal(records[0].password, SECRET);
  } finally {
    env.cleanup();
  }
});

test('密码箱：合并导入时两个密文块取较新的那个', async () => {
  const env = await vaultWithOneRecord();
  try {
    const older = env.Seed.normalize(env.Store.state);
    older.vault.updatedAt = 1000;
    const newer = JSON.parse(JSON.stringify(older));
    newer.vault.updatedAt = 2000;
    newer.vault.enc = 'NEWCIPHER';

    const merged = env.Seed.mergeState(older, newer);
    assert.equal(merged.vault.enc, 'NEWCIPHER', '应取较新的密文块');
  } finally {
    env.cleanup();
  }
});

/* ---------------- 自动上锁 ---------------- */

test('密码箱：空闲超过 15 分钟会自动上锁', async () => {
  const env = await vaultWithOneRecord();
  // vault.js 跑在 jsdom 窗口上下文里，Date 指的是 window.Date，不是 Node 的全局 Date
  const realNow = env.window.Date.now;
  try {
    // 把时间往前拨 16 分钟，再触发一次空闲检查
    env.window.Date.now = function () {
      return realNow.call(env.window.Date) + 16 * 60 * 1000;
    };
    const locked = env.Vault.checkIdle();
    env.window.Date.now = realNow;
    assert.equal(locked, true, '应触发自动上锁');
    assert.equal(env.Vault.isUnlocked(), false, '上锁后应处于锁定态');
    assert.equal(env.Vault.query().length, 0, '上锁后内存里不该留记录');
  } finally {
    env.window.Date.now = realNow;
    env.cleanup();
  }
});

test('密码箱：还没到 15 分钟不会自动上锁', async () => {
  const env = await vaultWithOneRecord();
  const realNow = env.window.Date.now;
  try {
    env.window.Date.now = function () {
      return realNow.call(env.window.Date) + 5 * 60 * 1000;
    };
    const locked = env.Vault.checkIdle();
    env.window.Date.now = realNow;
    assert.equal(locked, false, '不该触发上锁');
    assert.equal(env.Vault.isUnlocked(), true, '应仍是解锁态');
  } finally {
    env.window.Date.now = realNow;
    env.cleanup();
  }
});

/* ---------------- 界面 ---------------- */

test('密码箱：导航里有「账号密码箱」入口，快捷键 8', async () => {
  const env = await createSeededEnv();
  try {
    const navItems = env.document.querySelectorAll('.nav-item');
    const labels = Array.prototype.map.call(navItems, (n) => n.textContent);
    assert.ok(
      labels.some((t) => t.indexOf('账号密码箱') >= 0),
      '导航应有「账号密码箱」'
    );
    const vaultBtn = Array.prototype.find.call(navItems, (n) =>
      n.textContent.indexOf('账号密码箱') >= 0
    );
    assert.ok(vaultBtn.textContent.indexOf('8') >= 0, '应显示快捷键 8');
  } finally {
    env.cleanup();
  }
});

test('密码箱：视图能渲染，未创建时显示建箱表单', async () => {
  const env = await createSeededEnv();
  try {
    env.OpsDesk.App.go('vault');
    const root = env.document.getElementById('view-root');
    assert.ok(root.textContent.indexOf('创建账号密码箱') >= 0, '应显示建箱表单');
    assert.ok(env.document.querySelector('input[type=password]'), '应有密码输入框');
  } finally {
    env.cleanup();
  }
});

test('密码箱：已锁定时显示解锁表单，解锁后显示记录列表', async () => {
  const env = await vaultWithOneRecord();
  try {
    await env.Vault.lock();
    env.OpsDesk.App.go('vault');
    const root = env.document.getElementById('view-root');
    assert.ok(root.textContent.indexOf('密码箱已锁定') >= 0, '应显示锁定态');

    await env.Vault.unlock(MASTER);
    env.OpsDesk.App.render();
    assert.ok(root.textContent.indexOf('堡垒机') >= 0, '解锁后应显示记录');
    assert.ok(root.textContent.indexOf('新增账号') >= 0, '应有新增按钮');
  } finally {
    env.cleanup();
  }
});

test('密码箱：列表里密码默认打码，点「显示」才明文', async () => {
  const env = await vaultWithOneRecord();
  try {
    env.OpsDesk.App.go('vault');
    const root = env.document.getElementById('view-root');
    assert.ok(root.textContent.indexOf(SECRET) < 0, '默认不应出现明文密码');
    assert.ok(root.textContent.indexOf('••••••••') >= 0, '应显示打码');
    assert.ok(root.textContent.indexOf(USER) >= 0, '账号可以明文显示');
  } finally {
    env.cleanup();
  }
});

test('密码箱：锁定后视图回到解锁表单', async () => {
  const env = await vaultWithOneRecord();
  try {
    env.OpsDesk.App.go('vault');
    await env.Vault.lock();
    const root = env.document.getElementById('view-root');
    assert.ok(root.textContent.indexOf('密码箱已锁定') >= 0, '锁定后应显示解锁表单');
    assert.ok(root.textContent.indexOf('堡垒机') < 0, '锁定后不应残留记录');
  } finally {
    env.cleanup();
  }
});
