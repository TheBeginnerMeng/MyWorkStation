/* ============================================================
   releases.js — 版本投产台账
   按「版本」归档上线内容，每条投产内容记录：
     内容类型（业务需求 / 技术优化 / 缺陷修复 / 其他变更）
     内容标题
     开发人（必填，便于追溯「谁产出了什么」）
     说明
   ============================================================ */
(function (global) {
  'use strict';

  var U = global.OpsDesk.Utils;
  var Store = global.OpsDesk.Store;
  var UI = global.OpsDesk.UI;

  var filter = {
    status: 'all',
    type: 'all',
    keyword: '',
    /** 版本日期范围（YYYY-MM-DD），空串表示不限 */
    from: '',
    to: '',
  };

  /** 搜索框在整页重绘后需要把光标放回去 */
  var focusKeyword = false;

  /* 视图模式：cards = 逐个版本展开卡片；panorama = 一屏纵览所有版本投产了什么 */
  var viewMode = 'cards';

  /* ---------------- 基础工具 ---------------- */

  function typeOf(key) {
    return Store.dictItem('releaseType', key);
  }

  function statusOf(key) {
    return Store.dictItem('releaseStatus', key);
  }

  function field(label, control, hint) {
    var wrap = U.el('div', {});
    wrap.appendChild(U.el('label', { class: 'label', text: label }));
    wrap.appendChild(control);
    if (hint) wrap.appendChild(U.el('div', { class: 'hint', text: hint }));
    return wrap;
  }

  function allReleases() {
    return Store.state.releases || [];
  }

  /** 版本号里的数字段：v1.10.0 -> [1,10,0] */
  function versionWeight(v) {
    var nums = String(v == null ? '' : v).match(/\d+/g);
    if (!nums) return [0];
    return nums.map(Number);
  }

  /** 版本号倒序比较（新版本在前），无数字段时回退到上线日期 */
  function cmpVersionDesc(a, b) {
    var x = versionWeight(a.version);
    var y = versionWeight(b.version);
    var n = Math.max(x.length, y.length);
    for (var i = 0; i < n; i++) {
      var d = (y[i] || 0) - (x[i] || 0);
      if (d) return d;
    }
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  }

  /** 关键词是否命中版本本身（版本号 / 版本名称 / 负责人） */
  function versionHit(release) {
    if (!filter.keyword) return false;
    var kw = filter.keyword.toLowerCase();
    return (
      String(release.version).toLowerCase().indexOf(kw) >= 0 ||
      String(release.title || '').toLowerCase().indexOf(kw) >= 0 ||
      String(release.owner || '').toLowerCase().indexOf(kw) >= 0
    );
  }

  /** 当前筛选条件下，某个版本下应展示的条目 */
  function visibleItems(release) {
    var items = (release.items || []).slice();
    if (filter.type !== 'all') {
      items = items.filter(function (it) {
        return it.type === filter.type;
      });
    }
    if (filter.keyword && !versionHit(release)) {
      var kw = filter.keyword.toLowerCase();
      items = items.filter(function (it) {
        return (
          String(it.title).toLowerCase().indexOf(kw) >= 0 ||
          String(it.dev || '').toLowerCase().indexOf(kw) >= 0 ||
          String(it.note || '').toLowerCase().indexOf(kw) >= 0
        );
      });
    }
    return items;
  }

  /** 版本日期是否落在筛选区间内（按上线日期，闭区间） */
  function inDateRange(release) {
    var d = release.date || '';
    if (filter.from && (!d || d < filter.from)) return false;
    if (filter.to && (!d || d > filter.to)) return false;
    return true;
  }

  /** 版本里出现过的年份（按上线日期），倒序 */
  function years() {
    var set = {};
    allReleases().forEach(function (r) {
      var d = r.date || '';
      if (/^\d{4}/.test(d)) set[d.slice(0, 4)] = true;
    });
    return Object.keys(set).sort().reverse();
  }

  function matchRelease(release) {
    if (!inDateRange(release)) return false;
    if (filter.status !== 'all' && release.status !== filter.status) return false;
    if (filter.type !== 'all' || filter.keyword) {
      return versionHit(release) || visibleItems(release).length > 0;
    }
    return true;
  }

  function hasFilter() {
    return (
      filter.status !== 'all' ||
      filter.type !== 'all' ||
      !!filter.keyword ||
      !!filter.from ||
      !!filter.to
    );
  }

  function resetFilter() {
    filter.status = 'all';
    filter.type = 'all';
    filter.keyword = '';
    filter.from = '';
    filter.to = '';
  }

  /* ---------------- 投产内容条目编辑 ---------------- */

  /**
   * 打开「投产内容」条目编辑弹窗
   * @param {Object} opts {item, onSave(payload), onDelete(item)}
   */
  function openItemEditor(opts) {
    opts = opts || {};
    var isEdit = !!opts.item;
    var it = opts.item || { type: 'feature', title: '', dev: '', note: '' };

    var fType = U.el('select', { class: 'input' });
    Store.dict('releaseType').forEach(function (d) {
      fType.appendChild(
        U.el('option', { value: d.key, text: d.icon + ' ' + d.label, selected: d.key === it.type })
      );
    });

    var fTitle = U.el('input', {
      class: 'input',
      type: 'text',
      value: it.title || '',
      placeholder: '例如：集群迁移批次管理台账，支持按批次灰度',
    });
    var fDev = U.el('input', {
      class: 'input',
      type: 'text',
      value: it.dev || '',
      placeholder: '例如：张三',
    });
    var fNote = U.el('textarea', { class: 'input', placeholder: '影响范围、验证方式、回归结论…' });
    fNote.value = it.note || '';

    var err = U.el('div', { class: 'hint hint-error hidden' });

    function setErr(msg) {
      if (msg) {
        err.textContent = msg;
        err.classList.remove('hidden');
      } else {
        err.textContent = '';
        err.classList.add('hidden');
      }
    }

    function validate(silent) {
      var title = fTitle.value.trim();
      var dev = fDev.value.trim();
      fTitle.classList.toggle('input-invalid', !title);
      fDev.classList.toggle('input-invalid', !dev);
      if (!title) {
        setErr('请填写投产内容标题');
        if (!silent) fTitle.focus();
        return false;
      }
      if (!dev) {
        setErr('请填写开发人，便于追溯责任归属');
        if (!silent) fDev.focus();
        return false;
      }
      setErr(null);
      return true;
    }

    // 输入时同步刷新校验提示
    fTitle.addEventListener('input', function () {
      validate(true);
    });
    fDev.addEventListener('input', function () {
      validate(true);
    });

    var saveBtn = U.el('button', {
      class: 'btn btn-primary btn-lg',
      onclick: function () {
        if (!validate()) return;
        var payload = {
          id: isEdit ? it.id : U.uid('rit'),
          type: fType.value,
          title: fTitle.value.trim(),
          dev: fDev.value.trim(),
          note: fNote.value.trim(),
        };
        if (opts.onSave) opts.onSave(payload);
        m.close();
      },
    }, [isEdit ? '保存条目' : '添加条目']);

    var footer = [
      U.el('button', {
        class: 'btn btn-lg',
        onclick: function () {
          m.close();
        },
      }, ['取消']),
    ];
    if (isEdit && opts.onDelete) {
      footer.unshift(
        U.el('button', {
          class: 'btn btn-danger btn-lg',
          onclick: function () {
            m.close();
            opts.onDelete(it);
          },
        }, ['删除条目'])
      );
    }
    footer.push(saveBtn);

    var m = UI.modal({
      title: isEdit ? '编辑投产内容' : '添加投产内容',
      subtitle: '内容标题与开发人为必填项',
      width: 'max-w-lg',
      body: U.el('div', { class: 'space-y-4' }, [
        field('内容类型 *', fType),
        field('内容标题 *', fTitle),
        field('开发人 *', fDev, '每条投产内容都需记录对应的开发人'),
        field('说明', fNote),
        err,
      ]),
      footer: footer,
    });

    m.overlay.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        saveBtn.click();
      }
    });
    return m;
  }

  /* ---------------- 已保存版本上的条目增删改 ---------------- */

  function addItemTo(release) {
    openItemEditor({
      item: null,
      onSave: function (payload) {
        Store.mutate(function (s) {
          var r = (s.releases || []).filter(function (x) {
            return x.id === release.id;
          })[0];
          if (!r) return;
          if (!Array.isArray(r.items)) r.items = [];
          r.items.push(payload);
          r.updatedAt = Date.now();
        }, 'release:item:create');
        U.toast('投产内容已添加', 'success');
      },
    });
  }

  function editItemOf(release, item) {
    openItemEditor({
      item: item,
      onSave: function (payload) {
        Store.mutate(function (s) {
          var r = (s.releases || []).filter(function (x) {
            return x.id === release.id;
          })[0];
          if (!r) return;
          var it = (r.items || []).filter(function (x) {
            return x.id === item.id;
          })[0];
          if (it) Object.assign(it, payload);
          r.updatedAt = Date.now();
        }, 'release:item:update');
        U.toast('投产内容已更新', 'success');
      },
      onDelete: function (target) {
        Store.mutate(function (s) {
          var r = (s.releases || []).filter(function (x) {
            return x.id === release.id;
          })[0];
          if (!r) return;
          r.items = (r.items || []).filter(function (x) {
            return x.id !== target.id;
          });
          r.updatedAt = Date.now();
        }, 'release:item:delete');
        U.toast('投产内容已删除', 'success');
      },
    });
  }

  /* ---------------- 版本编辑弹窗 ---------------- */

  /**
   * 打开版本编辑弹窗
   * @param {Object|null} release 传入为编辑，null 为新建
   * @param {Object} opts {asNew:true} 即使传了对象也按新建处理（复制版本用）
   */
  function openEditor(release, opts) {
    opts = opts || {};
    var isEdit = !!release && !opts.asNew;
    var r = release
      ? U.clone(release)
      : {
          version: '',
          title: '',
          date: U.today(),
          status: 'planned',
          owner: '',
          note: '',
          items: [],
        };
    // 草稿条目：弹窗打开期间的增删改先落在内存里，点「保存版本」才落库
    var draftItems = (r.items || []).slice();

    var fVersion = U.el('input', {
      class: 'input',
      type: 'text',
      value: r.version || '',
      placeholder: '例如：v1.4.0',
    });
    var fTitle = U.el('input', {
      class: 'input',
      type: 'text',
      value: r.title || '',
      placeholder: '例如：迁移灰度保障版（可选）',
    });
    var fDate = global.OpsDesk.Picker.dateField({ value: r.date || U.today() });
    var fStatus = U.el('select', { class: 'input' });
    var fOwner = U.el('input', {
      class: 'input',
      type: 'text',
      value: r.owner || '',
      placeholder: '例如：我 / 张三',
    });
    var fNote = U.el('textarea', { class: 'input', placeholder: '上线窗口、回滚预案、影响范围…' });
    fNote.value = r.note || '';

    Store.dict('releaseStatus').forEach(function (d) {
      fStatus.appendChild(
        U.el('option', { value: d.key, text: d.label, selected: d.key === r.status })
      );
    });

    /* ---- 投产内容条目草稿列表 ---- */
    var itemsHost = U.el('div', { class: 'space-y-2' });

    function renderItems() {
      itemsHost.innerHTML = '';
      if (!draftItems.length) {
        itemsHost.appendChild(
          U.el('div', {
            class: 'rounded-lg border border-dashed border-line/60 px-3 py-5 text-center text-[12px] text-mute',
            text: '还没有投产内容，点击下方「＋ 添加投产内容」开始录入',
          })
        );
        return;
      }
      draftItems.forEach(function (it) {
        var t = typeOf(it.type);
        itemsHost.appendChild(
          U.el('div', {
            class: 'flex items-start gap-2.5 rounded-lg border border-line/60 bg-raised/40 px-3 py-2',
          }, [
            U.el('span', { class: 'mt-0.5 text-[12px]', text: t.icon }),
            U.el('div', { class: 'min-w-0 flex-1' }, [
              U.el('div', { class: 'truncate text-[12.5px] text-ink', text: it.title }),
              U.el('div', { class: 'mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px] text-mute' }, [
                U.el('span', {
                  class: 'badge',
                  style: { background: U.alpha(t.color, 0.16), color: t.color },
                  text: t.label,
                }),
                U.el('span', { text: '开发人 ' + (it.dev || '未填写') }),
              ]),
            ]),
            U.el('button', {
              class: 'btn btn-ghost btn-icon h-7 w-7 text-[11px]',
              title: '编辑条目',
              onclick: function () {
                openItemEditor({
                  item: it,
                  onSave: function (payload) {
                    var target = draftItems.filter(function (x) {
                      return x.id === it.id;
                    })[0];
                    if (target) Object.assign(target, payload);
                    renderItems();
                  },
                  onDelete: function (target) {
                    draftItems = draftItems.filter(function (x) {
                      return x.id !== target.id;
                    });
                    renderItems();
                  },
                });
              },
            }, ['✎']),
            U.el('button', {
              class: 'btn btn-ghost btn-icon h-7 w-7 text-[11px] text-danger',
              title: '删除条目',
              onclick: function () {
                draftItems = draftItems.filter(function (x) {
                  return x.id !== it.id;
                });
                renderItems();
              },
            }, ['🗑']),
          ])
        );
      });
    }
    renderItems();

    var err = U.el('div', { class: 'hint hint-error hidden' });

    function setErr(msg) {
      if (msg) {
        err.textContent = msg;
        err.classList.remove('hidden');
      } else {
        err.textContent = '';
        err.classList.add('hidden');
      }
    }

    function validate(silent) {
      var version = fVersion.value.trim();
      fVersion.classList.toggle('input-invalid', !version);
      if (!version) {
        setErr('请填写版本号');
        if (!silent) fVersion.focus();
        return false;
      }
      var dup = allReleases().some(function (x) {
        return x.version === version && (!isEdit || x.id !== release.id);
      });
      if (dup) {
        setErr('已存在版本号「' + version + '」，请换一个');
        if (!silent) fVersion.focus();
        return false;
      }
      setErr(null);
      return true;
    }

    // 输入时同步刷新校验提示，避免上一次的红字一直挂着
    fVersion.addEventListener('input', function () {
      validate(true);
    });

    var saveBtn = U.el('button', {
      class: 'btn btn-primary btn-lg',
      onclick: function () {
        if (!validate()) return;
        var payload = {
          version: fVersion.value.trim(),
          title: fTitle.value.trim(),
          date: fDate.value || U.today(),
          status: fStatus.value,
          owner: fOwner.value.trim(),
          note: fNote.value.trim(),
          items: draftItems.map(function (it) {
            return {
              id: it.id,
              type: it.type,
              title: it.title,
              dev: it.dev,
              note: it.note,
            };
          }),
        };

        if (isEdit) {
          Store.mutate(function (s) {
            var target = (s.releases || []).filter(function (x) {
              return x.id === release.id;
            })[0];
            if (target) Object.assign(target, payload, { updatedAt: Date.now() });
          }, 'release:update');
          U.toast('版本「' + payload.version + '」已更新', 'success');
        } else {
          Store.mutate(function (s) {
            if (!Array.isArray(s.releases)) s.releases = [];
            s.releases.push(
              Object.assign(
                {
                  id: U.uid('rel'),
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                },
                payload
              )
            );
          }, 'release:create');
          U.toast('版本「' + payload.version + '」已创建', 'success');
        }
        m.close();
      },
    }, [isEdit ? '保存版本' : '创建版本']);

    var body = U.el('div', { class: 'space-y-4' }, [
      U.el('div', { class: 'grid grid-cols-1 gap-4 sm:grid-cols-2' }, [
        field('版本号 *', fVersion),
        field('版本名称', fTitle),
      ]),
      U.el('div', { class: 'grid grid-cols-1 gap-4 sm:grid-cols-3' }, [
        field('上线日期 *', fDate.el),
        field('上线状态', fStatus),
        field('发布负责人', fOwner),
      ]),
      field('备注', fNote),
      U.el('div', {}, [
        U.el('label', { class: 'label', text: '投产内容' }),
        itemsHost,
        U.el('button', {
          type: 'button',
          class: 'btn mt-2 w-full',
          onclick: function () {
            openItemEditor({
              item: null,
              onSave: function (payload) {
                draftItems.push(payload);
                renderItems();
              },
            });
          },
        }, ['＋ 添加投产内容']),
      ]),
      err,
    ]);

    var m = UI.modal({
      title: isEdit ? '编辑版本' : '新建版本',
      subtitle: '版本号唯一 · 投产内容需记录开发人',
      width: 'max-w-2xl',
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

  /* ---------------- 版本级操作 ---------------- */

  function copyRelease(release) {
    var draft = U.clone(release);
    draft.id = U.uid('rel');
    draft.version = ''; // 版本号必须重新填，避免与原版本重复
    draft.title = (draft.title || '') + '（副本）';
    draft.date = U.today();
    draft.status = 'planned';
    draft.items = (draft.items || []).map(function (it) {
      return Object.assign({}, it, { id: U.uid('rit') });
    });
    openEditor(draft, { asNew: true });
  }

  function removeRelease(release) {
    var n = (release.items || []).length;
    UI.confirm(
      '删除版本',
      '确认删除版本「' + release.version + '」？其下 ' + n + ' 条投产内容会一并删除，此操作不可撤销。',
      function () {
        Store.mutate(function (s) {
          s.releases = (s.releases || []).filter(function (x) {
            return x.id !== release.id;
          });
        }, 'release:delete');
        U.toast('版本已删除', 'success');
      },
      true
    );
  }

  /* ---------------- 导出（.xlsx） ---------------- */

  /** 版本台账一行一版本 + 投产内容明细一行一条 */
  function buildSheets(list) {
    var itemRows = [];
    list.forEach(function (r) {
      (r.items || []).forEach(function (it) {
        itemRows.push([
          r.version || '',
          r.title || '',
          r.date || '',
          typeOf(it.type).label,
          it.title || '',
          it.dev || '',
          it.note || '',
        ]);
      });
    });

    return [
      {
        name: '版本台账',
        header: ['版本号', '版本名称', '上线日期', '上线状态', '发布负责人', '投产内容数', '备注'],
        widths: [14, 30, 12, 12, 16, 12, 36],
        wrap: [6],
        rows: list.map(function (r) {
          return [
            r.version || '',
            r.title || '',
            r.date || '',
            statusOf(r.status).label,
            r.owner || '',
            (r.items || []).length,
            r.note || '',
          ];
        }),
      },
      {
        name: '投产内容明细',
        header: ['版本号', '版本名称', '上线日期', '内容类型', '内容标题', '开发人', '说明'],
        widths: [14, 28, 12, 12, 40, 14, 36],
        wrap: [4, 6],
        rows: itemRows,
      },
    ];
  }

  function exportReleases(list, label) {
    var ok = global.OpsDesk.Xlsx.download('OpsDesk-投产记录-' + label + '.xlsx', buildSheets(list));
    U.toast(ok ? '已导出 ' + list.length + ' 个版本' : '导出失败，请重试', ok ? 'success' : 'error');
    return ok;
  }

  function openExportDialog() {
    var shown = allReleases().slice().sort(cmpVersionDesc).filter(matchRelease);
    var all = allReleases().slice().sort(cmpVersionDesc);

    var sel = U.el('select', { class: 'input' });
    sel.appendChild(U.el('option', { value: 'shown', text: '当前筛选结果（' + shown.length + ' 个版本）', selected: true }));
    sel.appendChild(U.el('option', { value: 'all', text: '全部版本（' + all.length + ' 个）' }));

    var hint = U.el('div', {
      class: 'hint',
      text: '导出 2 张工作表：版本台账（一行一版本）与投产内容明细（一行一条），表头带筛选器',
    });

    var m = UI.modal({
      title: '导出投产记录',
      subtitle: '生成 .xlsx，Excel / WPS 可直接打开',
      width: 'max-w-md',
      body: U.el('div', { class: 'space-y-3' }, [field('导出范围', sel), hint]),
      footer: [
        U.el('button', {
          class: 'btn btn-lg',
          onclick: function () {
            m.close();
          },
        }, ['取消']),
        U.el('button', {
          class: 'btn btn-primary btn-lg',
          onclick: function () {
            var mode = sel.value;
            m.close();
            if (mode === 'all') exportReleases(all, '全部版本');
            else exportReleases(shown, '筛选结果');
          },
        }, ['导出 Excel']),
      ],
    });
    return m;
  }

  /* ---------------- 视图渲染 ---------------- */

  function itemRow(release, it) {
    var t = typeOf(it.type);
    return U.el('div', {
      class: 'group flex cursor-pointer items-start gap-2.5 rounded-lg border border-line/50 bg-raised/30 px-3 py-2 transition hover:border-brand/40 hover:bg-raised/60',
      title: '点击编辑这条投产内容',
      onclick: function () {
        editItemOf(release, it);
      },
    }, [
      U.el('span', {
        class: 'mt-1.5 h-2 w-2 shrink-0 rounded-full',
        style: { background: t.color, boxShadow: '0 0 8px ' + U.alpha(t.color, 0.55) },
      }),
      U.el('div', { class: 'min-w-0 flex-1' }, [
        U.el('div', { class: 'truncate text-[12.5px] text-ink', text: it.title }),
        it.note
          ? U.el('div', { class: 'mt-0.5 truncate text-[10.5px] text-mute', text: it.note })
          : null,
      ]),
      U.el('span', {
        class: 'badge shrink-0',
        style: { background: U.alpha(t.color, 0.16), color: t.color },
        text: t.label,
      }),
      U.el('span', {
        class: 'badge shrink-0 bg-raised/60 text-mute',
        text: '👤 ' + (it.dev || '未填写'),
      }),
    ]);
  }

  /* ---------------- 投产清单（纯文本，可直接粘到群里） ---------------- */

  /** 某个版本的投产内容清单（纯文本，不带任何格式标记） */
  function releaseText(release) {
    var stt = statusOf(release.status);
    var items = release.items || [];
    var lines = [];
    lines.push(
      '【' + release.version + '】' +
      (release.title ? release.title + ' · ' : '') +
      release.date + ' ' + stt.label + ' · ' + items.length + ' 条内容'
    );
    items.forEach(function (it) {
      var t = typeOf(it.type);
      lines.push('· ' + t.icon + ' ' + it.title + '（' + (it.dev || '未填写') + '）');
    });
    if (release.note) lines.push('说明：' + release.note);
    return lines.join('\n');
  }

  /** 复制单个版本的投产清单 */
  function copyReleaseText(release) {
    U.copy(releaseText(release)).then(function (ok) {
      U.toast(
        ok
          ? '已复制 ' + release.version + ' 的投产清单（' + (release.items || []).length + ' 条）'
          : '复制失败，请手动选择文本',
        ok ? 'success' : 'error'
      );
    });
  }

  /** 复制一批版本的投产清单（每个版本的内容取全量，避免复制出比实际少的内容） */
  function copyAllReleaseText(list) {
    if (!list.length) {
      U.toast('当前没有可复制的版本', 'warn');
      return;
    }
    U.copy(list.map(releaseText).join('\n\n')).then(function (ok) {
      U.toast(
        ok ? '已复制 ' + list.length + ' 个版本的投产清单' : '复制失败，请手动选择文本',
        ok ? 'success' : 'error'
      );
    });
  }

  /* ---------------- 全景视图 ---------------- */

  /** 全景里的单个版本块：标题行 + 紧凑的内容单行列表 */
  function panoramaVersion(release) {
    var stt = statusOf(release.status);
    var items = release.items || [];
    var box = U.el('div', { class: 'px-4 py-3' });

    box.appendChild(
      U.el('div', { class: 'flex flex-wrap items-center gap-2' }, [
        U.el('span', { class: 'num text-[13px] font-bold text-ink', text: release.version }),
        release.title
          ? U.el('span', { class: 'truncate text-[11.5px] text-dim', text: release.title })
          : null,
        U.el('span', {
          class: 'badge shrink-0',
          style: { background: U.alpha(stt.color, 0.16), color: stt.color },
          text: stt.label,
        }),
        U.el('span', { class: 'num text-[11px] text-mute', text: release.date }),
        U.el('span', {
          class: 'num rounded-md bg-line/30 px-1.5 text-[10.5px] text-mute',
          text: items.length + ' 条内容',
        }),
        U.el('div', { class: 'flex-1' }),
        U.el('button', {
          class: 'btn btn-ghost h-7 px-2 text-[11px]',
          title: '复制这个版本的投产内容清单（纯文本）',
          onclick: function () { copyReleaseText(release); },
        }, ['复制清单']),
      ])
    );

    if (!items.length) {
      box.appendChild(
        U.el('div', { class: 'mt-1.5 text-[11.5px] text-mute', text: '这个版本还没有登记投产内容' })
      );
      return box;
    }

    var rows = U.el('div', { class: 'mt-2 space-y-0.5' });
    items.forEach(function (it) {
      var t = typeOf(it.type);
      rows.appendChild(
        U.el('div', {
          class: 'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-[11.5px] row-hover',
          // 备注不单独占列（窄栏会把标题挤没），改为悬停提示
          title: it.note ? it.title + ' — ' + it.note : '点击编辑这条投产内容',
          onclick: function () { editItemOf(release, it); },
        }, [
          U.el('span', { class: 'w-[14px] shrink-0 text-center', text: t.icon }),
          U.el('span', { class: 'truncate text-dim', text: it.title }),
          U.el('div', { class: 'flex-1' }),
          U.el('span', {
            class: 'shrink-0 rounded px-1.5 text-[10px]',
            style: { background: U.alpha(t.color, 0.14), color: t.color },
            text: t.label,
          }),
          U.el('span', {
            class: 'w-[56px] shrink-0 truncate text-right text-[10.5px] text-mute',
            text: it.dev || '未填写',
          }),
        ])
      );
    });
    box.appendChild(rows);
    return box;
  }

  /** 全景视图的内容区：一屏纵览所有版本投了什么内容 */
  function panoramaBody(shown) {
    var body = U.el('div', { class: 'divide-y divide-line/40' });
    if (!shown.length) {
      body.appendChild(
        U.el('div', { class: 'flex flex-col items-center justify-center gap-2 py-10 text-center' }, [
          U.el('div', { class: 'text-2xl opacity-40', text: '🔍' }),
          U.el('div', { class: 'text-[13px] text-mute', text: '当前筛选条件下没有匹配的版本' }),
        ])
      );
    } else {
      shown.forEach(function (r) {
        body.appendChild(panoramaVersion(r));
      });
    }
    return body;
  }

  /** 全景下所有版本内容的总条数 */
  function panoramaItemCount(list) {
    return U.sum(list, function (r) { return (r.items || []).length; });
  }

  function versionCard(release) {
    var stt = statusOf(release.status);
    var items = visibleItems(release);
    var card = U.el('div', { class: 'panel overflow-hidden' });

    card.appendChild(
      U.el('div', {
        class: 'flex flex-wrap items-center gap-2.5 border-b border-line/60 bg-raised/30 px-4 py-3',
      }, [
        U.el('span', { class: 'num text-[15px] font-bold text-ink', text: release.version }),
        release.title
          ? U.el('span', { class: 'text-[12px] text-dim', text: release.title })
          : null,
        U.el('span', {
          class: 'badge',
          style: { background: U.alpha(stt.color, 0.16), color: stt.color },
          text: stt.label,
        }),
        U.el('span', { class: 'num text-[11px] text-mute', text: U.friendlyFull(release.date) }),
        release.owner
          ? U.el('span', { class: 'text-[11px] text-mute', text: '负责人 ' + release.owner })
          : null,
        U.el('span', {
          class: 'num rounded-md bg-line/30 px-1.5 text-[10.5px] text-mute',
          text: items.length + ' 条内容',
        }),
        U.el('div', { class: 'flex-1' }),
        U.el('button', {
          class: 'btn btn-ghost h-7 px-2 text-[11px]',
          title: '复制这个版本的投产内容清单（纯文本，可直接粘到群里）',
          onclick: function () { copyReleaseText(release); },
        }, ['复制清单']),
        U.el('button', {
          class: 'btn btn-ghost btn-icon h-7 w-7 text-[11px]',
          title: '复制为新版本',
          onclick: function () {
            copyRelease(release);
          },
        }, ['⧉']),
        U.el('button', {
          class: 'btn btn-ghost btn-icon h-7 w-7 text-[11px]',
          title: '编辑版本',
          onclick: function () {
            openEditor(release);
          },
        }, ['✎']),
        U.el('button', {
          class: 'btn btn-ghost btn-icon h-7 w-7 text-[11px] text-danger',
          title: '删除版本',
          onclick: function () {
            removeRelease(release);
          },
        }, ['🗑']),
      ])
    );

    var body = U.el('div', { class: 'space-y-3 px-4 py-3' });

    if (release.note) {
      body.appendChild(
        U.el('div', {
          class: 'rounded-lg border border-line/50 bg-raised/25 px-3 py-2 text-[11.5px] leading-relaxed text-dim',
          text: release.note,
        })
      );
    }

    if (!items.length) {
      body.appendChild(
        U.el('div', {
          class: 'py-4 text-center text-[12px] text-mute',
          text: '没有符合当前筛选条件的投产内容',
        })
      );
    } else {
      Store.dict('releaseType').forEach(function (t) {
        var group = items.filter(function (it) {
          return it.type === t.key;
        });
        if (!group.length) return;
        body.appendChild(
          U.el('div', { class: 'flex items-center gap-1.5' }, [
            U.el('span', { class: 'text-[12px]', text: t.icon }),
            U.el('span', { class: 'kicker', text: t.label }),
            U.el('span', {
              class: 'num rounded-md bg-line/30 px-1.5 text-[10px] text-mute',
              text: String(group.length),
            }),
          ])
        );
        group.forEach(function (it) {
          body.appendChild(itemRow(release, it));
        });
      });
    }

    body.appendChild(
      U.el('button', {
        class: 'btn w-full border-dashed text-[11.5px]',
        onclick: function () {
          addItemTo(release);
        },
      }, ['＋ 添加投产内容'])
    );

    card.appendChild(body);
    return card;
  }

  function miniStat(label, value, unit, color) {
    return U.el('div', { class: 'panel px-3.5 py-3' }, [
      U.el('div', { class: 'kicker', text: label }),
      U.el('div', { class: 'mt-1 flex items-baseline gap-1' }, [
        U.el('span', { class: 'num text-[22px] font-bold leading-none text-ink', text: String(value) }),
        unit ? U.el('span', { class: 'text-[11px] text-mute', text: unit }) : null,
      ]),
      U.el('div', { class: 'mt-2 h-0.5 w-full overflow-hidden rounded-full bg-line/40' }, [
        U.el('div', { class: 'h-full rounded-full', style: { width: '100%', background: color, opacity: 0.55 } }),
      ]),
    ]);
  }

  function render(root) {
    var st = Store.releaseStats();
    var list = allReleases().slice().sort(cmpVersionDesc);
    var shown = list.filter(matchRelease);

    /* ---- 工具条 ---- */
    var toolbar = U.el('div', { class: 'flex flex-wrap items-center gap-2' });

    var stSel = U.el('select', {
      class: 'input h-[30px] w-auto py-0 text-[12px]',
      onchange: function (e) {
        filter.status = e.target.value;
        global.OpsDesk.App.render();
      },
    });
    stSel.appendChild(U.el('option', { value: 'all', text: '全部状态', selected: filter.status === 'all' }));
    Store.dict('releaseStatus').forEach(function (d) {
      stSel.appendChild(U.el('option', { value: d.key, text: d.label, selected: filter.status === d.key }));
    });
    toolbar.appendChild(stSel);

    var typeSel = U.el('select', {
      class: 'input h-[30px] w-auto py-0 text-[12px]',
      onchange: function (e) {
        filter.type = e.target.value;
        global.OpsDesk.App.render();
      },
    });
    typeSel.appendChild(U.el('option', { value: 'all', text: '全部类型', selected: filter.type === 'all' }));
    Store.dict('releaseType').forEach(function (d) {
      typeSel.appendChild(
        U.el('option', { value: d.key, text: d.icon + ' ' + d.label, selected: filter.type === d.key })
      );
    });
    toolbar.appendChild(typeSel);

    var kwInput = U.el('input', {
      class: 'input h-[30px] w-[190px] py-0 text-[12px]',
      type: 'search',
      placeholder: '搜索版本号 / 内容 / 开发人…',
      value: filter.keyword,
      oninput: U.debounce(function (e) {
        filter.keyword = e.target.value.trim();
        // 整页重绘会把输入框换掉，渲染完要把光标放回去
        focusKeyword = true;
        global.OpsDesk.App.render();
      }, 220),
    });
    toolbar.appendChild(kwInput);

    /* ---- 版本日期查询：年份快捷 + 起止日期精确区间 ---- */
    var yearSel = U.el('select', {
      class: 'input h-[30px] w-auto py-0 text-[12px]',
      title: '按上线年份筛选',
      onchange: function (e) {
        var y = e.target.value;
        filter.from = y === 'all' ? '' : y + '-01-01';
        filter.to = y === 'all' ? '' : y + '-12-31';
        global.OpsDesk.App.render();
      },
    });
    var curYear = (filter.from || '').slice(0, 4);
    var isWholeYear =
      curYear && filter.from === curYear + '-01-01' && filter.to === curYear + '-12-31';
    yearSel.appendChild(
      U.el('option', { value: 'all', text: '全部年份', selected: !isWholeYear })
    );
    years().forEach(function (y) {
      yearSel.appendChild(
        U.el('option', { value: y, text: y + ' 年', selected: isWholeYear && y === curYear })
      );
    });
    toolbar.appendChild(yearSel);

    function rangePicker(value, placeholder, onChange) {
      var p = global.OpsDesk.Picker.dateField({
        value: value,
        placeholder: placeholder,
        className: 'w-[148px]',
      });
      p.trigger.classList.add('h-[30px]', 'py-0', 'text-[12px]');
      p.addEventListener('change', function () {
        onChange(p.value);
        // 选完就重绘：先把浮层收起，避免它挂在一个已经被换掉的锚点上
        global.OpsDesk.Picker.closeAll();
        global.OpsDesk.App.render();
      });
      return p.el;
    }
    toolbar.appendChild(
      rangePicker(filter.from, '上线日期 ≥', function (v) {
        filter.from = v;
      })
    );
    toolbar.appendChild(
      rangePicker(filter.to, '上线日期 ≤', function (v) {
        filter.to = v;
      })
    );

    toolbar.appendChild(
      U.el('div', { class: 'flex items-center gap-1 rounded-lg border border-line/60 p-0.5' }, [
        U.el('button', {
          class: 'chip ' + (viewMode === 'cards' ? 'chip-active' : ''),
          title: '逐个版本展开卡片',
          onclick: function () {
            viewMode = 'cards';
            global.OpsDesk.App.render();
          },
        }, ['卡片']),
        U.el('button', {
          class: 'chip ' + (viewMode === 'panorama' ? 'chip-active' : ''),
          title: '一屏纵览所有版本投产了什么',
          onclick: function () {
            viewMode = 'panorama';
            global.OpsDesk.App.render();
          },
        }, ['全景']),
      ])
    );

    toolbar.appendChild(U.el('div', { class: 'flex-1' }));
    toolbar.appendChild(
      U.el('button', {
        class: 'btn',
        title: '把版本台账与投产内容导出为 Excel',
        onclick: function () {
          openExportDialog();
        },
      }, ['⇩ 导出'])
    );
    toolbar.appendChild(
      U.el('button', {
        class: 'btn btn-primary',
        onclick: function () {
          openEditor(null);
        },
      }, ['＋ 新建版本'])
    );

    /* ---- 统计条 ---- */
    var statStrip = U.el('div', { class: 'grid grid-cols-2 gap-3 sm:grid-cols-4' }, [
      miniStat('版本总数', st.total, '个', 'var(--c-brand)'),
      miniStat('已上线', st.released, '个', 'var(--c-ok)'),
      miniStat('待上线', st.planned, '个', 'var(--c-warn)'),
      miniStat('投产条目', st.items, '条', 'var(--c-violet)'),
    ]);

    /* ---- 分布面板 ---- */
    var distPanel = U.el('div', { class: 'panel' });
    distPanel.appendChild(
      U.el('div', { class: 'panel-head' }, [
        U.el('div', { class: 'panel-title', text: '投产内容分布' }),
        U.el('div', { class: 'text-[11px] text-mute', text: '按内容类型与开发人统计' }),
      ])
    );
    var distBody = U.el('div', { class: 'space-y-4 px-4 py-3' });
    distBody.appendChild(
      U.el('div', {}, [
        U.el('div', { class: 'kicker mb-2', text: '按内容类型' }),
        UI.bars(
          st.byType.map(function (b) {
            return { label: b.icon + ' ' + b.label, value: b.count, color: b.color };
          }),
          { unit: 'count' }
        ),
      ])
    );
    if (st.byDev.length) {
      distBody.appendChild(
        U.el('div', {}, [
          U.el('div', { class: 'kicker mb-2', text: '按开发人' }),
          U.el('div', { class: 'space-y-1.5' }, st.byDev.slice(0, 8).map(function (d) {
            return U.el('div', {
              class: 'flex items-center justify-between gap-2 rounded-lg border border-line/50 bg-raised/30 px-2.5 py-1.5 text-[11.5px]',
            }, [
              U.el('span', { class: 'truncate text-dim', text: d.name }),
              U.el('span', { class: 'num text-mute', text: d.count + ' 条' }),
            ]);
          })),
        ])
      );
    }
    distPanel.appendChild(distBody);

    /* ---- 版本列表（卡片视图 / 全景视图） ---- */
    var isPanorama = viewMode === 'panorama';

    /** 搜索框被整页重绘换掉了：把光标放回末尾，输入才不会被腰斩 */
    function restoreKeywordFocus() {
      if (!focusKeyword) return;
      focusKeyword = false;
      kwInput.focus();
      try {
        var v = kwInput.value;
        kwInput.setSelectionRange(v.length, v.length);
      } catch (e) {
        /* 部分环境不支持 setSelectionRange，忽略即可 */
      }
    }

    var listPanel = U.el('div', { class: 'panel' });
    listPanel.appendChild(
      U.el('div', { class: 'panel-head' }, [
        U.el('div', { class: 'panel-title', text: isPanorama ? '投产全景' : '版本台账' }),
        U.el('div', { class: 'flex items-center gap-2 text-[11px] text-mute' }, [
          U.el('span', {
            text: isPanorama
              ? shown.length + ' / ' + list.length + ' 个版本 · ' + panoramaItemCount(shown) + ' 条内容'
              : shown.length + ' / ' + list.length + ' 个版本',
          }),
          isPanorama
            ? U.el('button', {
                class: 'chip chip-active',
                title: '把所有版本的投产内容复制为纯文本',
                onclick: function () { copyAllReleaseText(shown); },
              }, ['复制全部'])
            : null,
          hasFilter()
            ? U.el('button', {
                class: 'chip chip-active',
                onclick: function () {
                  resetFilter();
                  global.OpsDesk.App.render();
                },
              }, ['清除筛选'])
            : null,
        ]),
      ])
    );

    if (isPanorama) {
      listPanel.appendChild(panoramaBody(shown));
      root.innerHTML = '';
      root.appendChild(
        U.el('div', { class: 'space-y-4 animate-fade-up' }, [
          U.el('div', { class: 'flex flex-wrap items-center gap-2' }, [
            U.el('div', {}, [
              U.el('h2', { class: 'text-[15px] font-bold text-ink', text: '版本投产' }),
              U.el('div', {
                class: 'mt-0.5 text-[11.5px] text-mute',
                text: '全景视图：一屏看清每个版本投了什么内容，可一键复制整份清单',
              }),
            ]),
          ]),
          statStrip,
          toolbar,
          U.el('div', { class: 'auto-cols auto-cols-wide' }, [
            U.el('div', { class: 'space-y-4' }, [listPanel]),
            U.el('div', { class: 'space-y-4' }, [distPanel]),
          ]),
        ])
      );
      restoreKeywordFocus();
      return;
    }

    var listBody = U.el('div', { class: 'space-y-3 px-4 py-3' });
    if (!shown.length) {
      listBody.appendChild(
        U.el('div', { class: 'flex flex-col items-center justify-center gap-2 py-10 text-center' }, [
          U.el('div', { class: 'text-2xl opacity-40', text: list.length ? '🔍' : '📦' }),
          U.el('div', {
            class: 'text-[13px] text-mute',
            text: list.length ? '当前筛选条件下没有匹配的版本' : '还没有版本记录',
          }),
          list.length
            ? U.el('button', {
                class: 'btn mt-1',
                onclick: function () {
                  resetFilter();
                  global.OpsDesk.App.render();
                },
              }, ['清除筛选条件'])
            : U.el('button', {
                class: 'btn btn-primary mt-1',
                onclick: function () {
                  openEditor(null);
                },
              }, ['＋ 新建版本']),
        ])
      );
    } else {
      shown.forEach(function (r) {
        listBody.appendChild(versionCard(r));
      });
    }
    listPanel.appendChild(listBody);

    root.innerHTML = '';
    root.appendChild(
      U.el('div', { class: 'space-y-4 animate-fade-up' }, [
        U.el('div', { class: 'flex flex-wrap items-center gap-2' }, [
          U.el('div', {}, [
            U.el('h2', { class: 'text-[15px] font-bold text-ink', text: '版本投产' }),
            U.el('div', {
              class: 'mt-0.5 text-[11.5px] text-mute',
              text: '按版本归档上线内容 · 业务需求 / 技术优化 / 缺陷修复分类 · 记录对应开发人',
            }),
          ]),
        ]),
        statStrip,
        toolbar,
        U.el('div', { class: 'auto-cols auto-cols-wide' }, [
          U.el('div', { class: 'space-y-4' }, [listPanel]),
          U.el('div', { class: 'space-y-4' }, [distPanel]),
        ]),
      ])
    );
    restoreKeywordFocus();
  }

  global.OpsDesk = global.OpsDesk || {};
  global.OpsDesk.Releases = {
    render: render,
    openEditor: openEditor,
    openItemEditor: openItemEditor,
    addItemTo: addItemTo,
    editItemOf: editItemOf,
    copyRelease: copyRelease,
    removeRelease: removeRelease,
    filter: filter,
    /** 视图模式：cards | panorama */
    get viewMode() { return viewMode; },
    setViewMode: function (m) {
      viewMode = m === 'panorama' ? 'panorama' : 'cards';
    },
    /** 某个版本的投产内容清单（纯文本） */
    releaseText: releaseText,
    /** 复制单个版本的投产清单 */
    copyReleaseText: copyReleaseText,
    /** 复制一批版本的投产清单 */
    copyAllReleaseText: copyAllReleaseText,
    /** 数据里出现过的上线年份（倒序） */
    years: years,
    /** 当前筛选条件下的版本 */
    filteredReleases: function () {
      return allReleases().slice().sort(cmpVersionDesc).filter(matchRelease);
    },
    buildSheets: buildSheets,
    exportReleases: exportReleases,
    openExportDialog: openExportDialog,
  };
})(window);
