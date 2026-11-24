/* ============================================================
   账号密码箱测试：落盘无明文、增删改查、搜索复制、导入导出往返

   这一组用例最要紧的一条：
   **账号密码的明文，绝不能出现在 state / localStorage / 备份 JSON 里。**
   ============================================================ */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createEnv, createSeededEnv, rawLS } = require('./harness');

const SECRET = 'Str0ng-P@ssw0rd!';
const USER = 'ops_admin';

const RECORD = {
  title: '堡垒机 · 运维账号',
  username: USER,
  password: SECRET,
  url: 'https://bastion.example.com',
  category: '堡垒机 / VPN',
  note: '生产跳板机',
  star: true,
};

/** 建一个已经放了一条记录的密码箱 */
async function vaultWithOneRecord() {
  const env = await createSeededEnv();
  try {
    await env.Vault.addRecord(Object.assign({}, RECORD));
  } catch (e) {
    // 失败也必须清理：jsdom 窗口与定时器残留会让 node --test 进程退不出去
    env.cleanup();
    throw e;
  }
  return env;
}

/* ---------------- 基本形态 ---------------- */

test('密码箱：初始就是空的，不需要任何建箱步骤', async () => {
  const env = await createSeededEnv();
  try {
    await env.Vault.ready();
    assert.equal(env.Vault.count(), 0, '初始应为空箱');
    assert.equal(env.Vault.query().length, 0);
  } finally {
    env.cleanup();
  }
});

test('密码箱：第一次用直接加记录就能存下来', async () => {
  const env = await createSeededEnv();
  try {
    await env.Vault.addRecord(Object.assign({}, RECORD));
    assert.equal(env.Vault.count(), 1);
    assert.ok(env.Store.state.vault && env.Store.state.vault.enc, '应写入密文块');
  } finally {
    env.cleanup();
  }
});

test('密码箱：state 里只有密文块，没有明文', async () => {
  const env = await vaultWithOneRecord();
  try {
    const blob = env.Store.state.vault;
    assert.ok(blob && blob.enc, '应写入密文块');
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

/* ---------------- 读取 ---------------- */

test('密码箱：重新打开页面能从密文里读回记录', async () => {
  const env = await vaultWithOneRecord();
  try {
    // 模拟重启：换一份 state，重新读
    await env.Vault.reload();
    assert.equal(env.Vault.count(), 1, '重读后应有 1 条');
    assert.equal(env.Vault.query()[0].password, SECRET, '密码应能正确解开');
  } finally {
    env.cleanup();
  }
});

test('密码箱：密文被篡改后读不出来，且不会覆盖原数据', async () => {
  const env = await vaultWithOneRecord();
  try {
    const before = env.Store.state.vault.enc;
    const raw = Buffer.from(before, 'base64');
    raw[0] = raw[0] ^ 0xff; // 改掉密文第一个字节
    env.Store.mutate(function (s) {
      s.vault = Object.assign({}, env.Store.state.vault, { enc: raw.toString('base64') });
    }, 'test:corrupt');

    await env.Vault.reload();
    assert.equal(env.Vault.count(), 0, '解不开就当没有记录');

    // 关键：不能拿空箱把原密文覆盖掉
    await assert.rejects(
      () => env.Vault.addRecord({ title: 'x', username: '', password: '', url: '', category: '', note: '', star: false }),
      '解不开时必须拒绝保存'
    );
    assert.equal(env.Store.state.vault.enc, raw.toString('base64'), '原密文不该被覆盖');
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
    assert.equal(env.Vault.count(), 1, '记录数不应变化');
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
    const norm2 = env.Seed.normalize({ vault: { enc: 'AAA', iv: 'CCC', count: 3 } });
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

test('密码箱：导出再导入，密文块跟着走且仍能读出记录', async () => {
  const env = await vaultWithOneRecord();
  try {
    // 模拟导出：整份 state 序列化
    const exported = JSON.parse(JSON.stringify(env.Store.state));
    assert.ok(!JSON.stringify(exported).includes(SECRET), '导出内容里不能有明文密码');

    // 模拟覆盖导入：换一份全新的环境，把导出的状态写进去再启动
    const env2 = createEnv();
    try {
      const at = Date.now();
      env2.window.localStorage.setItem('opsdesk:state:v1', JSON.stringify(exported));
      env2.window.localStorage.setItem('opsdesk:meta:v1', JSON.stringify({ updatedAt: at }));
      env2.OpsDesk.App.boot();
      await env2.OpsDesk.App.ready;
      await env2.Vault.ready();

      assert.equal(env2.Vault.count(), 1, '导入后应能读出记录');
      assert.equal(env2.Vault.query()[0].password, SECRET, '密码应能正确解开');
    } finally {
      env2.cleanup();
    }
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

test('密码箱：导入后内存里的记录会跟着刷新', async () => {
  const env = await vaultWithOneRecord();
  try {
    assert.equal(env.Vault.count(), 1);
    // 模拟覆盖导入：换掉整份数据
    const other = env.Seed.normalize(env.Store.state);
    other.vault.enc = 'SOMETHINGELSE';
    env.Store.replaceWith(other);
    await new Promise((r) => setTimeout(r, 50));
    await env.Vault.ready();
    // 换不出内容就当空箱，但绝不能还留着旧的记录
    assert.equal(env.Vault.count(), 0, '导入后不应再显示旧记录');
  } finally {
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

test('密码箱：进去就是列表，没有建箱也没有解锁这一步', async () => {
  const env = await createSeededEnv();
  try {
    await env.Vault.ready();
    env.OpsDesk.App.go('vault');
    const root = env.document.getElementById('view-root');
    const t = root.textContent;
    assert.ok(t.indexOf('创建账号密码箱') < 0, '不该再有建箱步骤');
    assert.ok(t.indexOf('主密码') < 0, '不该再要主密码');
    assert.ok(t.indexOf('解锁') < 0, '不该再要解锁');
    assert.ok(t.indexOf('新增账号') >= 0, '应直接是列表页');
  } finally {
    env.cleanup();
  }
});

test('密码箱：右栏显示的条数与实际条数一致', async () => {
  const env = await vaultWithOneRecord();
  try {
    env.OpsDesk.App.go('vault');
    const out = env.document.getElementById('right-output');
    assert.ok(out, '右栏输出区应存在');
    assert.ok(
      out.textContent.indexOf('1') >= 0 && out.textContent.indexOf('已收录') >= 0,
      '右栏应显示已收录条数'
    );
    assert.ok(out.textContent.indexOf('0 条账号') < 0, '右栏条数不该是 0');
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
