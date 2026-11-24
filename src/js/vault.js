/* ============================================================
   vault.js — 账号密码箱
   常用办公账号密码的集中管理：一键复制、搜索、增删改查。

   设计口径（自己用的工具，要小而美）：
     · 不设主密码、不用解锁 —— 打开就能用，不给日常加任何一步
     · 落盘仍是密文：备份文件被顺手扫到一眼，不会直接看到明文密码
     · 密钥内置在程序里（不向用户要任何口令），
       换机器、重新打包后照样能解开自己的箱子
     · 明文只在内存里，不进 state / 备份 / 导出 JSON
     · 密码默认打码，但「复制」按钮直接复制明文 —— 复制仍然是一键
   ============================================================ */
(function (global) {
  'use strict';

  var U = global.OpsDesk.Utils;
  var Store = global.OpsDesk.Store;
  var UI = global.OpsDesk.UI;

  /* 内存里的记录：null = 还没读出来 */
  var records = null;
  var broken = false;   // 解密失败：停下来，绝不覆盖原数据

  var sessionKey = null; // CryptoKey（本次会话用一次）
  var revealed = {};     // 记录 id → 是否以明文显示密码

  var filter = { keyword: '', category: '', starOnly: false };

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

  /* ---------------- 加密核心 ----------------
     密钥内置在程序里，不问用户任何口令。
     目的只是「备份文件里不出现明文」，不是防专业攻击 ——
     密钥就在源码里，懂技术的人当然能解开。 */

  var KEY_MATERIAL = 'opsdesk-vault-key-v1';

  /** AES-256 要求密钥正好 32 字节，这里按固定长度铺开 */
  function keyBytes() {
    var raw = new global.TextEncoder().encode(KEY_MATERIAL);
    var out = new Uint8Array(32);
    for (var i = 0; i < out.length; i++) out[i] = raw[i % raw.length];
    return out;
  }

  function getKey() {
    if (sessionKey) return Promise.resolve(sessionKey);
    if (!cryptoAvailable()) {
      return Promise.reject(new Error('当前打开方式不支持加密'));
    }
    return global.crypto.subtle
      .importKey('raw', keyBytes(), 'AES-GCM', false, ['encrypt', 'decrypt'])
      .then(function (k) {
        sessionKey = k;
        return k;
      });
  }

  /** 把整箱加密（每次都换新的 IV） */
  function seal(list, key) {
    var iv = randomBytes(12);
    var plain = new global.TextEncoder().encode(JSON.stringify(list));
    return global.crypto.subtle
      .encrypt({ name: 'AES-GCM', iv: iv }, key, plain)
      .then(function (cipher) {
        return {
          enc: b64(cipher),
          iv: b64(iv),
          count: list.length,
          updatedAt: Date.now(),
        };
      });
  }

  /** 解开整箱 */
  function unseal(blob, key) {
    return global.crypto.subtle
      .decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, key, unb64(blob.enc))
      .then(function (plain) {
        return JSON.parse(new global.TextDecoder().decode(plain));
      });
  }

  /* ---------------- 读取 / 保存 ---------------- */

  /** 从落盘的密文块读出记录（只读一次，之后走内存） */
  var loadPromise = null;

  function ensureLoaded() {
    if (records) return Promise.resolve(records);
    if (loadPromise) return loadPromise;

    var blob = Store.state.vault;
    if (!blob || !blob.enc) {
      records = [];
      return Promise.resolve(records);
    }
    loadPromise = getKey()
      .then(function (key) {
        return unseal(blob, key);
      })
      .then(function (list) {
        records = Array.isArray(list) ? list : [];
        broken = false;
      })
      .catch(function () {
        /* 解不开：多半是密文损坏。宁可显示报错，也不能拿空箱去覆盖它 */
        records = [];
        broken = true;
      })
      .then(function () {
        loadPromise = null;
        return records;
      });
    return loadPromise;
  }

  /** 强制重新读一次落盘密文（导入备份 / 撤销导入后必须调，否则内存里是旧记录） */
  function reload() {
    records = null;
    loadPromise = null;
    broken = false;
    return ensureLoaded();
  }

  /** 重新加密并落盘 */
  function persist() {
    if (broken) {
      return Promise.reject(new Error('密码箱数据无法解密，已暂停保存以免覆盖原数据'));
    }
    return getKey().then(function (key) {
      return seal(records || [], key).then(function (blob) {
        Store.mutate(function (s) {
          s.vault = blob;
        }, 'vault:save');
        return true;
      });
    });
  }

  /* ---------------- 记录增删改 ---------------- */

  function addRecord(data) {
    return ensureLoaded().then(function () {
      records.push(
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
    });
  }

  function updateRecord(id, data) {
    return ensureLoaded().then(function () {
      records.forEach(function (r) {
        if (r.id === id) Object.assign(r, data, { updatedAt: Date.now() });
      });
      return persist();
    });
  }

  function removeRecord(id) {
    return ensureLoaded().then(function () {
      records = records.filter(function (r) {
        return r.id !== id;
      });
      delete revealed[id];
      return persist();
    });
  }

  function toggleStar(id) {
    return ensureLoaded().then(function () {
      var target = null;
      records.forEach(function (r) {
        if (r.id === id) target = r;
      });
      if (!target) return false;
      target.star = !target.star;
      return persist();
    });
  }

  /** 已收录多少条 */
  function count() {
    return (records || []).length;
  }

  /* ---------------- 查询 ---------------- */

  function allCategories() {
    var set = {};
    (records || []).forEach(function (r) {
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
    return (records || [])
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

  /* ---------------- 渲染：不可用 / 读取失败 ---------------- */

  function renderUnavailable(root) {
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
  }

  function renderBroken(root) {
    root.appendChild(
      U.el('div', { class: 'mx-auto max-w-lg' }, [
        U.el('div', { class: 'panel' }, [
          U.el('div', { class: 'panel-head' }, [
            U.el('div', { class: 'panel-title', text: '⚠ 密码箱数据读不出来' }),
          ]),
          U.el('div', { class: 'space-y-2 px-4 py-3' }, [
            U.el('div', {
              class: 'text-[12px] leading-relaxed text-danger',
              text: '保存的密文解不开（数据可能已损坏）。为避免把原来的记录覆盖掉，密码箱已暂停保存。',
            }),
            U.el('div', {
              class: 'text-[12px] leading-relaxed text-dim',
              text: '可以用左栏「⇩ 导出备份」把当前数据导出来核对；确认旧数据没用之后，用「⇧ 导入备份」导入一份没有密码箱的备份即可重来。',
            }),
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
            text: count()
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
        ]),
        U.el('div', {
          class: 'text-[11px] text-mute',
          text: '共 ' + count() + ' 条 · 落盘为密文，备份文件里看不到明文 · 不用记任何口令，打开即用',
        }),
        listHost,
      ])
    );
  }

  /* ---------------- 视图入口 ---------------- */

  function render(root) {
    if (!root) return;
    root.innerHTML = '';

    if (!cryptoAvailable()) {
      renderUnavailable(root);
      return;
    }
    if (records === null) {
      root.appendChild(
        U.el('div', { class: 'px-3 py-6 text-center text-[12px] text-mute', text: '正在读取密码箱…' })
      );
      ensureLoaded().then(function () {
        /* 密文是异步解开的：读完要重画一次，
           否则右栏的条数还是 0，界面上自相矛盾 */
        if (!root.isConnected) return;
        if (global.OpsDesk.App && global.OpsDesk.App.render) {
          global.OpsDesk.App.render();
        } else {
          render(root);
        }
      });
      return;
    }
    if (broken) {
      renderBroken(root);
      return;
    }
    renderMain(root);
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
    query: query,
    count: count,
    allCategories: allCategories,
    addRecord: addRecord,
    updateRecord: updateRecord,
    removeRecord: removeRecord,
    toggleStar: toggleStar,
    cryptoAvailable: cryptoAvailable,
    /** 供测试与外部调用：等密文读完 */
    ready: ensureLoaded,
    reload: reload,
  };

  /* 导入 / 撤销导入会换掉整份数据，内存里的记录必须跟着重读，
     否则界面还显示旧记录，下一次保存就会把导入的密码箱覆盖掉 */
  Store.subscribe(function (state, reason) {
    if (reason && reason.indexOf('import:') === 0) {
      reload();
    }
  });
})(window);
