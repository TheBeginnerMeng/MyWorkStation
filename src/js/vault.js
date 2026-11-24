/* ============================================================
   vault.js — 账号密码箱
   常用办公账号密码的集中管理：一键复制、搜索、增删改查。

   安全模型（这里存的是密码，口径必须先定死）：
     · 整个密码箱用一个「主密码」加密后才落盘
     · 密钥派生：PBKDF2-SHA256，15 万次迭代
     · 加密算法：AES-256-GCM（自带完整性校验，密文被改过会解不开）
     · 主密码永不保存、不进备份，忘记 = 数据无法找回（没有后门）
     · 解锁后明文只存在内存里，锁定 / 关页面即消失
     · 落盘、目录备份、导出的 JSON 里只有密文，账号密码不泄露
     · 每次保存都换新 IV，避免同一密钥下复用
   ============================================================ */
(function (global) {
  'use strict';

  var U = global.OpsDesk.Utils;
  var Store = global.OpsDesk.Store;
  var UI = global.OpsDesk.UI;

  /* 内存态：解锁后才有值，锁定即清空 */
  var unlocked = null;   // Array<record>
  var sessionKey = null; // CryptoKey（本次会话派生出来的，锁定即丢弃）
  var lastActivity = 0;
  var idleTimer = null;

  var AUTO_LOCK_MS = 15 * 60 * 1000; // 15 分钟无操作自动上锁
  var PBKDF2_ITER = 150000;

  var filter = { keyword: '', category: '', starOnly: false };
  var revealed = {}; // 记录 id → 是否以明文显示密码

  var CATEGORIES = [
    '办公系统', '服务器', '数据库', '网络设备',
    '堡垒机 / VPN', '邮箱', '云平台', '其他',
  ];

  /* ---------------- 编码 / 随机数 ---------------- */

  function b64(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return global.btoa(bin);
  }

  function unb64(s) {
    var bin = global.atob(String(s || ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function randomBytes(n) {
    var b = new Uint8Array(n);
    global.crypto.getRandomValues(b);
    return b;
  }

  /** 当前打开方式是否支持加密（非安全上下文下 crypto.subtle 不可用） */
  function cryptoAvailable() {
    return !!(global.crypto && global.crypto.subtle && global.crypto.getRandomValues);
  }

  /* ---------------- 加密核心 ---------------- */

  /** 由主密码派生 AES-256 密钥 */
  function deriveKey(password, salt) {
    var enc = new global.TextEncoder();
    return global.crypto.subtle
      .importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey'])
      .then(function (km) {
        return global.crypto.subtle.deriveKey(
          { name: 'PBKDF2', salt: salt, iterations: PBKDF2_ITER, hash: 'SHA-256' },
          km,
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt', 'decrypt']
        );
      });
  }

  /** 用会话密钥把整箱加密（每次都换新的 IV） */
  function seal(records, key, salt) {
    var iv = randomBytes(12);
    var plain = new global.TextEncoder().encode(JSON.stringify(records));
    return global.crypto.subtle
      .encrypt({ name: 'AES-GCM', iv: iv }, key, plain)
      .then(function (cipher) {
        return {
          enc: b64(cipher),
          salt: b64(salt),
          iv: b64(iv),
          count: records.length,
          updatedAt: Date.now(),
        };
      });
  }

  /** 解开整箱；主密码不对或数据被破坏都会抛错 */
  function unseal(blob, password) {
    return deriveKey(password, unb64(blob.salt)).then(function (key) {
      return global.crypto.subtle
        .decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, key, unb64(blob.enc))
        .then(function (plain) {
          var records = JSON.parse(new global.TextDecoder().decode(plain));
          return { key: key, records: records };
        });
    });
  }

  /* ---------------- 生命周期：创建 / 解锁 / 锁定 ---------------- */

  /** 密码箱是否已创建（只看有没有密文块） */
  function hasVault() {
    return !!(Store.state.vault && Store.state.vault.enc);
  }

  /** 是否处于解锁状态 */
  function isUnlocked() {
    return !!unlocked;
  }

  /** 创建密码箱：生成盐、派生密钥、空箱落盘 */
  function setup(password) {
    if (!cryptoAvailable()) {
      return Promise.reject(new Error('当前打开方式不支持加密'));
    }
    var salt = randomBytes(16);
    return deriveKey(password, salt).then(function (key) {
      return seal([], key, salt).then(function (blob) {
        Store.mutate(function (s) {
          s.vault = blob;
        }, 'vault:setup');
        unlocked = [];
        sessionKey = key;
        touch();
        return blob;
      });
    });
  }

  /** 解锁：主密码对不上会 reject */
  function unlock(password) {
    var blob = Store.state.vault;
    if (!blob) return Promise.reject(new Error('还没有创建密码箱'));
    if (!cryptoAvailable()) {
      return Promise.reject(new Error('当前打开方式不支持加密'));
    }
    return unseal(blob, password).then(function (res) {
      unlocked = res.records;
      sessionKey = res.key;
      touch();
      return unlocked;
    });
  }

  /** 锁定：清掉内存里的明文与密钥 */
  function lock(silent) {
    unlocked = null;
    sessionKey = null;
    revealed = {};
    if (!silent) {
      U.toast('密码箱已锁定', 'info', 2000);
    }
    if (global.OpsDesk.App) global.OpsDesk.App.render();
  }

  /** 重新加密并落盘 */
  function persist() {
    if (!sessionKey || !unlocked) return Promise.resolve(false);
    var blob = Store.state.vault || {};
    var salt = unb64(blob.salt);
    return seal(unlocked, sessionKey, salt).then(function (next) {
      Store.mutate(function (s) {
        s.vault = next;
      }, 'vault:save');
      return true;
    });
  }

  /* ---------------- 记录增删改 ---------------- */

  function addRecord(data) {
    unlocked.push(
      Object.assign(
        {
          id: U.uid('pw'),
          star: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        data
      )
    );
    return persist();
  }

  function updateRecord(id, data) {
    unlocked.forEach(function (r) {
      if (r.id === id) Object.assign(r, data, { updatedAt: Date.now() });
    });
    return persist();
  }

  function removeRecord(id) {
    unlocked = unlocked.filter(function (r) {
      return r.id !== id;
    });
    delete revealed[id];
    return persist();
  }

  function toggleStar(id) {
    var target = null;
    unlocked.forEach(function (r) {
      if (r.id === id) target = r;
    });
    if (!target) return Promise.resolve(false);
    target.star = !target.star;
    return persist();
  }

  /* ---------------- 自动上锁 ---------------- */

  function touch() {
    lastActivity = Date.now();
  }

  /**
   * 检查是否已经空闲超时。
   * 抽成独立函数是为了能直接测它 —— 定时器本身要等 30 秒才回调，
   * 测试里没法真的等 15 分钟。
   * @return {boolean} true 表示这次真的自动上锁了
   */
  function checkIdle() {
    if (!unlocked) return false;
    if (Date.now() - lastActivity <= AUTO_LOCK_MS) return false;
    lock(true);
    U.toast('长时间未操作，密码箱已自动锁定', 'warn', 3000);
    return true;
  }

  function startIdleWatch() {
    if (idleTimer) return;
    idleTimer = global.setInterval(checkIdle, 30000);
  }

  /* ---------------- 查询 ---------------- */

  function allCategories() {
    var set = {};
    (unlocked || []).forEach(function (r) {
      if (r.category) set[r.category] = true;
    });
    return Object.keys(set).sort();
  }

  /**
   * 按关键字 / 分类 / 常用筛选。
   * 传入 over 时用传入的条件（外部调用 / 测试），否则用界面上的筛选状态。
   */
  function query(over) {
    var f = over || filter;
    var kw = String(f.keyword || '').trim().toLowerCase();
    var cat = f.category || '';
    return (unlocked || [])
      .filter(function (r) {
        if (f.starOnly && !r.star) return false;
        if (cat && r.category !== cat) return false;
        if (!kw) return true;
        var hay = [r.title, r.username, r.url, r.note, r.category]
          .join(' ')
          .toLowerCase();
        return hay.indexOf(kw) >= 0;
      })
      .sort(function (a, b) {
        if (!!a.star !== !!b.star) return a.star ? -1 : 1;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
  }

  /* ---------------- 复制 ---------------- */

  function copyText(text, label) {
    if (!text) {
      U.toast('这一项没有内容', 'warn', 2000);
      return;
    }
    U.copy(text).then(function (ok) {
      U.toast(
        ok ? label + '已复制到剪贴板' : '复制失败，请手动选中后复制',
        ok ? 'success' : 'error'
      );
    });
  }

  /* ---------------- 渲染：入口 ---------------- */

  /**
   * 视图入口。三种状态：
   *   未创建 -> 建箱表单
   *   已创建但锁定 -> 解锁表单
   *   已解锁 -> 主界面
   */
  function render(root) {
    if (!root) return;
    root.innerHTML = '';
    if (!cryptoAvailable()) {
      root.appendChild(
        U.el('div', { class: 'mx-auto max-w-lg' }, [
          U.el('div', { class: 'panel' }, [
            U.el('div', { class: 'panel-head' }, [
              U.el('div', { class: 'panel-title', text: '🔐 账号密码箱不可用' }),
            ]),
            U.el('div', { class: 'space-y-2 px-4 py-3' }, [
              U.el('div', {
                class: 'text-[12px] leading-relaxed text-dim',
                text: '当前打开方式下浏览器不提供加密接口（crypto.subtle 不可用），密码箱无法工作。',
              }),
              U.el('div', {
                class: 'text-[12px] leading-relaxed text-dim',
                text: '请改用以下任一方式打开：',
              }),
              U.el('ul', { class: 'list-disc space-y-1 pl-5 text-[12px] leading-relaxed text-dim' }, [
                U.el('li', { text: '本地服务方式：http://localhost 端口打开' }),
                U.el('li', { text: '直接双击 index.html 以 file:// 方式打开' }),
              ]),
              U.el('div', {
                class: 'text-[11.5px] leading-relaxed text-mute',
                text: '普通 http:// 局域网地址属于不安全上下文，浏览器会禁用加密接口；此时密码箱不会保存任何数据。',
              }),
            ]),
          ]),
        ])
      );
      return;
    }
    if (!hasVault()) {
      renderSetup(root);
      return;
    }
    if (!isUnlocked()) {
      renderUnlock(root);
      return;
    }
    renderMain(root);
  }

  /* ---------------- 渲染：未创建 ---------------- */

  function renderSetup(root) {
    var fPass = U.el('input', {
      class: 'input',
      type: 'password',
      placeholder: '至少 6 位，建议用一串你能记住的词',
      autocomplete: 'new-password',
    });
    var fConfirm = U.el('input', {
      class: 'input',
      type: 'password',
      placeholder: '再输一遍',
      autocomplete: 'new-password',
    });
    var err = U.el('div', { class: 'hint text-danger' });

    function submit() {
      var p = fPass.value;
      if (!p || p.length < 6) {
        err.textContent = '主密码至少 6 位';
        return;
      }
      if (p !== fConfirm.value) {
        err.textContent = '两次输入的主密码不一致';
        return;
      }
      err.textContent = '';
      setup(p).then(function () {
        U.toast('密码箱已创建，现在可以添加账号了', 'success');
        global.OpsDesk.App.render();
      }).catch(function (e) {
        err.textContent = '创建失败：' + e.message;
      });
    }

    [fPass, fConfirm].forEach(function (inp) {
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') submit();
      });
    });

    var body = U.el('div', { class: 'space-y-3' }, [
      U.el('div', { class: 'text-[12px] leading-relaxed text-dim' }, [
        '密码箱会用「主密码」整箱加密后保存（PBKDF2 + AES-256-GCM），',
        U.el('br'),
        U.el('span', { class: 'text-danger', text: '主密码不会被保存，也无法找回' }),
        '。忘了主密码，里面的账号就再也解不开了。',
      ]),
      U.el('div', { class: 'label', text: '设置主密码 *' }),
      fPass,
      U.el('div', { class: 'label', text: '确认主密码 *' }),
      fConfirm,
      err,
    ]);

    root.appendChild(
      U.el('div', { class: 'mx-auto max-w-lg' }, [
        U.el('div', { class: 'panel' }, [
          U.el('div', { class: 'panel-head' }, [
            U.el('div', { class: 'panel-title', text: '🔐 创建账号密码箱' }),
          ]),
          U.el('div', { class: 'space-y-2 px-4 py-3' }, [
            body,
            U.el('button', {
              class: 'btn btn-primary btn-lg w-full',
              onclick: submit,
            }, ['创建密码箱']),
          ]),
        ]),
      ])
    );
  }

  /* ---------------- 渲染：已锁定 ---------------- */

  function renderUnlock(root) {
    var fPass = U.el('input', {
      class: 'input',
      type: 'password',
      placeholder: '输入主密码',
      autocomplete: 'current-password',
    });
    var err = U.el('div', { class: 'hint text-danger' });

    function submit() {
      var p = fPass.value;
      if (!p) {
        err.textContent = '请输入主密码';
        return;
      }
      err.textContent = '';
      unlock(p).then(function () {
        fPass.value = '';
        U.toast('密码箱已解锁', 'success', 2000);
        global.OpsDesk.App.render();
      }).catch(function () {
        err.textContent = '主密码不对，或密码箱数据已损坏';
      });
    }

    fPass.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') submit();
    });

    root.appendChild(
      U.el('div', { class: 'mx-auto max-w-lg' }, [
        U.el('div', { class: 'panel' }, [
          U.el('div', { class: 'panel-head' }, [
            U.el('div', { class: 'panel-title', text: '🔒 密码箱已锁定' }),
            U.el('span', { class: 'text-[10.5px] text-mute', text: Store.state.vault.count + ' 条记录' }),
          ]),
          U.el('div', { class: 'space-y-2 px-4 py-3' }, [
            U.el('div', {
              class: 'text-[12px] leading-relaxed text-dim',
              text: '输入主密码解锁。解锁后的明文只存在于内存，锁定或关掉页面即消失。',
            }),
            U.el('div', { class: 'label', text: '主密码' }),
            fPass,
            err,
            U.el('button', {
              class: 'btn btn-primary btn-lg w-full',
              onclick: submit,
            }, ['解锁']),
          ]),
        ]),
      ])
    );
  }

  /* ---------------- 渲染：一条记录 ---------------- */

  function recordCard(r) {
    var showPwd = !!revealed[r.id];

    /** 复制按钮 */
    function copyBtn(text, label, cls) {
      return U.el('button', {
        class: cls || 'btn btn-sm',
        title: '复制' + label,
        onclick: function () {
          copyText(text, label);
        },
      }, ['复制']);
    }

    /** 一行「字段名 + 值 + 操作」 */
    function row(label, value, actions) {
      if (!value) return null;
      return U.el('div', { class: 'flex items-center gap-2 py-0.5' }, [
        U.el('span', { class: 'w-10 shrink-0 text-[11px] text-mute', text: label }),
        U.el('span', {
          class: 'num min-w-0 flex-1 truncate text-[12.5px] text-ink',
          title: value,
          text: value,
        }),
        U.el('div', { class: 'flex shrink-0 items-center gap-1' }, actions || []),
      ]);
    }

    var pwdValue = showPwd ? (r.password || '') : '••••••••';
    var pwdActions = [
      copyBtn(r.password, '密码'),
      U.el('button', {
        class: 'btn btn-sm',
        title: showPwd ? '隐藏密码' : '显示密码',
        onclick: function () {
          revealed[r.id] = !showPwd;
          global.OpsDesk.App.render();
        },
      }, [showPwd ? '隐藏' : '显示']),
    ];

    return U.el('div', { class: 'rounded-lg border border-line/60 bg-raised/40 px-3 py-2.5' }, [
      U.el('div', { class: 'flex items-start gap-2' }, [
        U.el('button', {
          class: 'btn btn-icon h-6 w-6 shrink-0 text-[12px]',
          title: r.star ? '取消常用标记' : '标为常用',
          onclick: function () {
            toggleStar(r.id).then(function () {
              global.OpsDesk.App.render();
            });
          },
        }, [r.star ? '★' : '☆']),
        U.el('div', { class: 'min-w-0 flex-1' }, [
          U.el('div', { class: 'flex items-center gap-2' }, [
            U.el('span', { class: 'truncate text-[13px] font-semibold text-ink', text: r.title || '(未命名)' }),
            r.category
              ? U.el('span', {
                  class: 'badge shrink-0',
                  style: { background: 'rgb(var(--c-brand)/0.14)', color: 'var(--c-brand)' },
                  text: r.category,
                })
              : null,
          ]),
          row('账号', r.username, [copyBtn(r.username, '账号')]),
          row('密码', pwdValue, pwdActions),
          row('网址', r.url),
          r.note ? U.el('div', { class: 'py-0.5 text-[11.5px] leading-relaxed text-dim', text: r.note }) : null,
        ]),
        U.el('div', { class: 'flex shrink-0 flex-col gap-1' }, [
          U.el('button', {
            class: 'btn btn-sm',
            onclick: function () {
              openEditor(r);
            },
          }, ['编辑']),
          U.el('button', {
            class: 'btn btn-sm btn-ghost text-danger',
            onclick: function () {
              UI.confirm(
                '删除账号',
                '确定删除「' + (r.title || '未命名') + '」？删除后无法恢复。',
                function () {
                  removeRecord(r.id).then(function () {
                    U.toast('已删除', 'success', 2000);
                    global.OpsDesk.App.render();
                  });
                },
                true,
                '确认删除'
              );
            },
          }, ['删除']),
        ]),
      ]),
    ]);
  }

  /* ---------------- 渲染：主界面 ---------------- */

  function renderMain(root) {
    var fSearch = U.el('input', {
      class: 'input',
      type: 'search',
      placeholder: '搜索名称 / 账号 / 网址 / 备注…',
      value: filter.keyword,
    });
    fSearch.addEventListener('input', function () {
      filter.keyword = fSearch.value;
      renderList();
    });

    var fCat = U.el('select', { class: 'input' });
    fCat.appendChild(U.el('option', { value: '', text: '全部分类' }));
    allCategories().forEach(function (c) {
      fCat.appendChild(U.el('option', { value: c, text: c, selected: c === filter.category }));
    });
    fCat.addEventListener('change', function () {
      filter.category = fCat.value;
      renderList();
    });

    var fStar = U.el('button', {
      class: 'chip ' + (filter.starOnly ? 'chip-active' : ''),
      title: '只看标为常用的账号',
      onclick: function () {
        filter.starOnly = !filter.starOnly;
        global.OpsDesk.App.render();
      },
    }, ['★ 只看常用']);

    var listHost = U.el('div', { class: 'space-y-2' });

    function renderList() {
      var list = query();
      listHost.innerHTML = '';
      if (!list.length) {
        listHost.appendChild(
          U.el('div', {
            class: 'rounded-lg border border-line/50 bg-raised/30 px-3 py-6 text-center text-[12px] text-mute',
            text: (unlocked || []).length
              ? '没有匹配的账号，换个关键字试试'
              : '还没有账号，点右上角「+ 新增账号」开始记录',
          })
        );
        return;
      }
      list.forEach(function (r) {
        listHost.appendChild(recordCard(r));
      });
    }

    renderList();

    root.appendChild(
      U.el('div', { class: 'space-y-3' }, [
        U.el('div', { class: 'flex flex-wrap items-center gap-2' }, [
          U.el('div', { class: 'min-w-[200px] flex-1' }, [fSearch]),
          U.el('div', { class: 'w-[140px]' }, [fCat]),
          fStar,
          U.el('button', {
            class: 'btn btn-primary',
            onclick: function () {
              openEditor(null);
            },
          }, ['+ 新增账号']),
          U.el('button', {
            class: 'btn',
            title: '立即锁定，内存里的明文立刻清掉',
            onclick: function () {
              lock(false);
            },
          }, ['🔒 锁定']),
        ]),
        U.el('div', {
          class: 'text-[11px] text-mute',
          text: '共 ' + (unlocked || []).length + ' 条 · 密文落盘，主密码不保存 · 15 分钟无操作自动锁定',
        }),
        listHost,
      ])
    );
  }

  /* ---------------- 编辑弹窗 ---------------- */

  function openEditor(record) {
    var isEdit = !!record;
    var r = record
      ? U.clone(record)
      : { title: '', username: '', password: '', url: '', category: '', note: '', star: false };

    var fTitle = U.el('input', { class: 'input', type: 'text', value: r.title, placeholder: '例如：堡垒机 · 运维账号' });
    var fUser = U.el('input', { class: 'input', type: 'text', value: r.username, placeholder: '登录账号' });
    var fPwd = U.el('input', { class: 'input', type: 'password', value: r.password, placeholder: '登录密码', autocomplete: 'off' });
    var fUrl = U.el('input', { class: 'input', type: 'text', value: r.url, placeholder: '系统地址或备注关键词' });
    var fCat = U.el('input', { class: 'input', type: 'text', value: r.category, placeholder: '分类', list: 'vault-categories' });
    var fNote = U.el('textarea', { class: 'input', placeholder: '备注：用途、责任人、注意事项…' });
    fNote.value = r.note || '';
    var fStar = U.el('input', { class: 'h-4 w-4 accent-brand', type: 'checkbox' });
    fStar.checked = !!r.star;

    var dl = U.el('datalist', { id: 'vault-categories' });
    CATEGORIES.forEach(function (c) {
      dl.appendChild(U.el('option', { value: c }));
    });

    var err = U.el('div', { class: 'hint text-danger' });

    function field(label, control) {
      var wrap = U.el('div', {});
      wrap.appendChild(U.el('label', { class: 'label', text: label }));
      wrap.appendChild(control);
      return wrap;
    }

    var body = U.el('div', { class: 'space-y-4' }, [
      dl,
      field('名称 *', fTitle),
      U.el('div', { class: 'grid grid-cols-1 gap-4 sm:grid-cols-2' }, [
        field('账号', fUser),
        field('密码', fPwd),
      ]),
      U.el('div', { class: 'grid grid-cols-1 gap-4 sm:grid-cols-2' }, [
        field('网址 / 地址', fUrl),
        field('分类', fCat),
      ]),
      field('备注', fNote),
      U.el('label', {
        class: 'flex cursor-pointer items-center gap-2.5 rounded-lg border border-line/60 bg-raised/40 px-3 py-2.5',
      }, [
        fStar,
        U.el('span', { class: 'text-[12px] text-dim', text: '标为常用（置顶显示）' }),
      ]),
      err,
    ]);

    var saveBtn = U.el('button', {
      class: 'btn btn-primary btn-lg',
      onclick: function () {
        var title = fTitle.value.trim();
        if (!title) {
          err.textContent = '名称必填';
          return;
        }
        err.textContent = '';
        var payload = {
          title: title,
          username: fUser.value.trim(),
          password: fPwd.value,
          url: fUrl.value.trim(),
          category: fCat.value.trim(),
          note: fNote.value.trim(),
          star: fStar.checked,
        };
        var p = isEdit ? updateRecord(r.id, payload) : addRecord(payload);
        p.then(function () {
          U.toast(isEdit ? '账号已更新' : '账号已添加', 'success', 2000);
          m.close();
          global.OpsDesk.App.render();
        }).catch(function (e) {
          err.textContent = '保存失败：' + e.message;
        });
      },
    }, [isEdit ? '保存修改' : '添加']);

    var m = UI.modal({
      title: isEdit ? '编辑账号' : '新增账号',
      subtitle: '保存后整箱重新加密落盘',
      width: 'max-w-xl',
      body: body,
      footer: [
        U.el('button', {
          class: 'btn btn-lg',
          onclick: function () {
            m.close();
          },
        }, ['取消']),
        saveBtn,
      ],
    });

    m.overlay.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        saveBtn.click();
      }
    });
    return m;
  }

  /* ---------------- 模块出口 ---------------- */

  global.OpsDesk = global.OpsDesk || {};
  global.OpsDesk.Vault = {
    render: render,
    openEditor: openEditor,
    setup: setup,
    unlock: unlock,
    lock: lock,
    isUnlocked: isUnlocked,
    hasVault: hasVault,
    query: query,
    allCategories: allCategories,
    addRecord: addRecord,
    updateRecord: updateRecord,
    removeRecord: removeRecord,
    toggleStar: toggleStar,
    cryptoAvailable: cryptoAvailable,
    AUTO_LOCK_MS: AUTO_LOCK_MS,
    checkIdle: checkIdle,
  };

  /* 活动探测：用于自动上锁 */
  ['click', 'keydown', 'mousemove'].forEach(function (evt) {
    document.addEventListener(evt, touch, true);
  });
  startIdleWatch();
})(window);
