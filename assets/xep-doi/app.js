// Xếp đội bang chiến (local, no server): the data comes from data.js (window.XEP_DOI_DATA); the lineup is saved in this browser
// (localStorage, one key per war) and can be copied as text for Discord or saved / opened as a .json file.
// A slot key is "g-p-s" (Nhóm, PT, ô; all from 1). state.slots: key -> member id.
// Besides the places, the board keeps what the Activity board had: a task per person (default = the role they picked when they
// registered), a note per PT, lead positions (one person each) and a captain per PT, people added by hand and people taken off.
(function () {
  'use strict';
  const DATA = window.XEP_DOI_DATA;
  if (!DATA) {
    document.body.innerHTML = '<p style="padding:24px;font:16px system-ui">Không tìm thấy data.js. Đặt file data.js cạnh index.html rồi mở lại.</p>';
    return;
  }
  const { war, layout, classes } = DATA;
  const STORE = `xep-doi:${war.id}`;
  const MAX_GROUPS = 20;
  const DRAG_PX = 6;
  const LONG_PRESS_MS = 380;
  const TOUCH_SLOP = 10;
  const NOTE_MAX = 80;
  const SKILL_MAX = 40;
  const LABEL_MAX = 30;
  const MAX_CUSTOM = 10;

  // built-in tasks = the four roles a member can pick when registering (same keys as the bot)
  const BUILTIN_TASKS = [
    { key: 'def', label: 'Def', emoji: '🛡️', color: '#5b8def' },
    { key: 'cong', label: 'Công', emoji: '⚔️', color: '#ef5b5b' },
    { key: 'daytru', label: 'Đẩy trụ', emoji: '🗼', color: '#f0a53a' },
    { key: 'vattu', label: 'Vật tư', emoji: '📦', color: '#3fb97a' },
  ];
  // lead positions: one person each per war
  const BUILTIN_LEADS = [
    { key: 'tong', label: 'Lead tổng', emoji: '👑' },
    { key: 'mid', label: 'Lead mid', emoji: '⚔️' },
    { key: 'vattu', label: 'Lead vật tư', emoji: '📦' },
    { key: 'def', label: 'Lead def', emoji: '🛡️' },
    { key: 'daytru', label: 'Lead đẩy trụ', emoji: '🗼' },
  ];
  const CUSTOM_COLORS = ['#b36bf2', '#2dc4c4', '#e86bb0', '#a3b83f', '#7d8cff'];
  const hashColor = (key) => {
    let n = 0;
    for (const ch of String(key)) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
    return CUSTOM_COLORS[n % CUSTOM_COLORS.length];
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'style') n.style.cssText = v;
      else if (k.startsWith('data-') || k.startsWith('aria-') || k === 'role' || k === 'type' || k === 'title' || k === 'alt' || k === 'src' || k === 'tabindex' || k === 'placeholder' || k === 'maxlength' || k === 'for' || k === 'id') n.setAttribute(k, v);
      else n[k] = v;
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  };
  const classOf = (m) => classes[m.cls] || { tag: (m.cls || '?').slice(0, 2).toUpperCase(), color: '#9a9a9a', icon: '' };
  const clip = (s, max) => String(s || '').replace(/@/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

  // ---------- state ----------
  const state = {
    groups: layout.groups,
    slots: {},
    tasks: {}, // member id -> task key ('' = none); absent = their own wish
    notes: {}, // 'g-p' -> note
    names: {}, // 'g-p' -> the PT's name, e.g. "Đoàn Thủ"
    leads: {}, // lead key -> member id
    captains: [], // member ids (one per PT)
    extra: [], // people added by hand: { id, name, cls, manual: true }
    edits: {}, // member id -> { name?, cls? }: changes the person's own data on this machine
    removed: [], // member ids taken off the list
    customTasks: [], // { key, label }
    customLeads: [], // { key, label }
    selected: null,
    filter: '',
    classFilter: null,
    sort: 'order',
  };
  const allTasks = () => [...BUILTIN_TASKS, ...state.customTasks.map((t) => ({ ...t, emoji: '', color: hashColor(t.key) }))];
  const allLeads = () => [...BUILTIN_LEADS, ...state.customLeads.map((l) => ({ ...l, emoji: '⭐' }))];
  const applyEdit = (m) => {
    const e = state.edits[m.id];
    return e
      ? {
          ...m,
          ...(e.name ? { name: e.name } : {}),
          ...(e.cls !== undefined ? { cls: e.cls } : {}),
          ...(e.note !== undefined ? { note: e.note } : {}),
          ...(e.skill !== undefined ? { skill: e.skill } : {}),
        }
      : m;
  };
  const everyone = () => [...DATA.members, ...state.extra].map(applyEdit);
  const members = () => everyone().filter((m) => !state.removed.includes(m.id));
  const memberOf = (id) => everyone().find((m) => m.id === id) || null;
  const rawPerson = (id) => [...DATA.members, ...state.extra].find((m) => m.id === id) || null;
  // merges name/class/note/skill overrides into state.edits, dropping fields that match the original again
  function setPersonInfo(id, values) {
    const raw = rawPerson(id);
    if (!raw) return;
    const info = { ...(state.edits[id] || {}) };
    for (const [k, v] of Object.entries(values)) {
      const base = raw[k] == null ? '' : String(raw[k]);
      if ((v == null ? '' : String(v)) === base) delete info[k];
      else info[k] = v;
    }
    if (Object.keys(info).length) state.edits[id] = info;
    else delete state.edits[id];
  }

  const SAVED_KEYS = ['groups', 'slots', 'tasks', 'notes', 'names', 'leads', 'captains', 'extra', 'edits', 'removed', 'customTasks', 'customLeads'];
  const totalSlots = () => state.groups * layout.parties * layout.size;
  const groupCountOf = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1) return Math.min(MAX_GROUPS, Math.max(1, layout.groups || 1));
    return Math.min(MAX_GROUPS, Math.floor(n));
  };
  const snapshot = () => Object.fromEntries(SAVED_KEYS.map((k) => [k, state[k]]));
  // takes a saved object (browser or .json file), keeping only what still makes sense for this war's data
  function restore(saved) {
    const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    const arr = (v) => (Array.isArray(v) ? v : []);
    state.groups = saved.groups == null ? groupCountOf(layout.groups) : groupCountOf(saved.groups);
    const ptKeyOk = (k) => {
      if (!/^\d+-\d+$/.test(k)) return false;
      const [g, p] = k.split('-').map(Number);
      return g >= 1 && g <= state.groups && p >= 1 && p <= layout.parties;
    };
    state.customTasks = arr(saved.customTasks).filter((t) => t && t.key && t.label).slice(0, MAX_CUSTOM).map((t) => ({ key: String(t.key), label: clip(t.label, LABEL_MAX) }));
    state.customLeads = arr(saved.customLeads).filter((t) => t && t.key && t.label).slice(0, MAX_CUSTOM).map((t) => ({ key: String(t.key), label: clip(t.label, LABEL_MAX) }));
    state.extra = arr(saved.extra).filter((m) => m && m.id && m.name).map((m) => ({ id: String(m.id), name: clip(m.name, 40), cls: String(m.cls || ''), manual: true }));
    state.edits = Object.fromEntries(
      Object.entries(obj(saved.edits))
        .map(([id, v]) => {
          const out = {};
          if (v && typeof v === 'object') {
            if (v.name) out.name = clip(v.name, 40);
            if (v.cls !== undefined) out.cls = String(v.cls);
            if (v.note !== undefined) out.note = clip(v.note, NOTE_MAX);
            if (v.skill !== undefined) out.skill = clip(v.skill, SKILL_MAX);
          }
          return [String(id), out];
        })
        .filter(([, v]) => Object.keys(v).length)
    );
    const known = new Set(everyone().map((m) => m.id));
    state.edits = Object.fromEntries(Object.entries(state.edits).filter(([id]) => known.has(id)));
    state.removed = arr(saved.removed).filter((id) => known.has(id));
    const live = new Set(members().map((m) => m.id));
    state.slots = cleanSlots(saved.slots, live);
    const taskKeys = new Set(['', ...allTasks().map((t) => t.key)]);
    state.tasks = Object.fromEntries(Object.entries(obj(saved.tasks)).filter(([id, k]) => known.has(id) && taskKeys.has(k)));
    state.notes = Object.fromEntries(Object.entries(obj(saved.notes)).map(([k, v]) => [k, clip(v, NOTE_MAX)]).filter(([k, v]) => ptKeyOk(k) && v));
    state.names = Object.fromEntries(Object.entries(obj(saved.names)).map(([k, v]) => [k, clip(v, LABEL_MAX)]).filter(([k, v]) => ptKeyOk(k) && v));
    const leadKeys = new Set(allLeads().map((l) => l.key));
    state.leads = Object.fromEntries(Object.entries(obj(saved.leads)).filter(([k, id]) => leadKeys.has(k) && live.has(id)));
    state.captains = arr(saved.captains).filter((id) => live.has(id));
  }
  // keeps only slots that exist and members that exist, each member once
  function cleanSlots(slots, live) {
    const out = {};
    const seen = new Set();
    for (const [k, id] of Object.entries(slots || {})) {
      const [g, p, s] = k.split('-').map(Number);
      if (!(g >= 1 && g <= state.groups && p >= 1 && p <= layout.parties && s >= 1 && s <= layout.size)) continue;
      if (!live.has(id) || seen.has(id)) continue;
      seen.add(id);
      out[k] = id;
    }
    return out;
  }
  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (saved) restore(saved);
      else if (DATA.preset) restore(DATA.preset); // a lineup prepared in the file itself (used until something is changed)
    } catch {
      if (DATA.preset) restore(DATA.preset); // a broken save: the prepared lineup, or empty
    }
  }
  let saveTimer = null;
  function save() {
    $('stat-save').textContent = 'Đang lưu…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(STORE, JSON.stringify({ war: war.id, ...snapshot(), at: new Date().toISOString() }));
        $('stat-save').textContent = 'Đã lưu trên máy';
      } catch {
        $('stat-save').textContent = 'Chưa lưu được';
      }
    }, 300);
  }
  const commit = () => {
    save();
    render();
  };
  const placedIds = () => new Set(Object.values(state.slots));
  const slotOf = (id) => Object.keys(state.slots).find((k) => state.slots[k] === id) || null;
  const ptOf = (id) => {
    const k = slotOf(id);
    return k ? k.split('-').slice(0, 2).join('-') : null;
  };

  // ---------- tasks, leads, Tuyến Khiên ----------
  const taskKeyOf = (m) => (Object.prototype.hasOwnProperty.call(state.tasks, m.id) ? state.tasks[m.id] : m.wish || '');
  const taskOf = (m) => allTasks().find((t) => t.key === taskKeyOf(m)) || null;
  const leadsOf = (id) => allLeads().filter((l) => state.leads[l.key] === id);
  const isCaptain = (id) => state.captains.includes(id) && Boolean(slotOf(id));
  const matesOf = (id) => {
    const group = (DATA.linkGroups || []).find((g) => g.includes(id));
    return group ? group.filter((x) => x !== id).map((x) => memberOf(x)).filter(Boolean) : [];
  };

  // move member `id` to `key` (null = back to the pool). An occupied slot swaps: its person goes where `id` came from (or to the pool).
  function place(id, key) {
    const from = slotOf(id);
    if (from === key) return;
    if (from) delete state.slots[from];
    if (key) {
      const other = state.slots[key];
      state.slots[key] = id;
      if (other && other !== id && from) state.slots[from] = other;
    }
    // a captain who changes PT stops being captain if the new PT already has one
    for (const c of [id]) if (state.captains.includes(c) && ptOf(c) && state.captains.some((x) => x !== c && ptOf(x) === ptOf(c))) state.captains = state.captains.filter((x) => x !== c);
    state.selected = null;
    commit();
  }

  // the people currently placed in Nhóm g
  function countInGroup(g) {
    let n = 0;
    for (let p = 1; p <= layout.parties; p++) for (let s = 1; s <= layout.size; s++) if (state.slots[`${g}-${p}-${s}`]) n++;
    return n;
  }
  // drop Nhóm g and move every later group one step up (keys keep their g-p / g-p-s shape)
  function remapGroupKeys(obj, removedG) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      const parts = k.split('-').map(Number);
      if (parts[0] === removedG) continue;
      if (parts[0] > removedG) parts[0] -= 1;
      out[parts.join('-')] = v;
    }
    return out;
  }
  function addGroup() {
    if (state.groups >= MAX_GROUPS) return toast(`Tối đa ${MAX_GROUPS} nhóm.`);
    state.groups += 1;
    commit();
    toast(`Đã thêm Nhóm ${state.groups}.`);
  }
  function removeGroup(g) {
    const count = countInGroup(g);
    state.slots = remapGroupKeys(state.slots, g);
    state.notes = remapGroupKeys(state.notes, g);
    state.names = remapGroupKeys(state.names, g);
    state.groups -= 1;
    state.selected = null;
    commit();
    toast(`Đã xoá Nhóm ${g}.${count ? ` ${count} người về Chưa xếp.` : ''}`);
  }
  function askRemoveGroup(g) {
    if (state.groups <= 1) return toast('Phải giữ ít nhất 1 nhóm.');
    const count = countInGroup(g);
    openDialog(
      el('h3', {}, `Xoá Nhóm ${g}?`),
      el('small', {}, count ? `${count} người trong nhóm sẽ về cột Chưa xếp. Các nhóm sau dồn lên một bậc.` : 'Các nhóm sau dồn lên một bậc.'),
      row(sbtn('Huỷ', closeDialog), sbtn('Xoá nhóm', () => {
        closeDialog();
        removeGroup(g);
      }, 'dg'))
    );
  }
  // drag one PT card onto another: the two positions swap (people, PT name, note and count all follow the card)
  function swapPt(aKey, bKey) {
    if (!aKey || !bKey || aKey === bKey) return;
    const [ga, pa] = aKey.split('-').map(Number);
    const [gb, pb] = bKey.split('-').map(Number);
    for (let s = 1; s <= layout.size; s++) {
      const ka = `${ga}-${pa}-${s}`, kb = `${gb}-${pb}-${s}`;
      const ma = state.slots[ka], mb = state.slots[kb];
      if (mb) state.slots[ka] = mb;
      else delete state.slots[ka];
      if (ma) state.slots[kb] = ma;
      else delete state.slots[kb];
    }
    for (const bag of [state.names, state.notes]) {
      const va = bag[aKey], vb = bag[bKey];
      if (vb !== undefined) bag[aKey] = vb;
      else delete bag[aKey];
      if (va !== undefined) bag[bKey] = va;
      else delete bag[bKey];
    }
    state.selected = null;
    commit();
    toast('Đã đổi chỗ PT.');
  }

  // ---------- render ----------
  const pill = (t) => el('span', { class: 'pill', style: `--t:${t.color}`, title: `Nhiệm vụ: ${t.label}` }, t.label);
  function personChip(m, { inSlot = false } = {}) {
    const c = classOf(m);
    const t = taskOf(m);
    const mates = matesOf(m.id);
    const leads = leadsOf(m.id);
    const skillPill = m.skill ? el('span', { class: 'pill', style: '--t:#8a6d3b', title: `Tuyệt kỹ: ${m.skill}` }, `🎯 ${m.skill}`) : null;
    const clsName = m.cls || 'Chưa rõ phái';
    const meta = inSlot
      ? [el('span', { class: 'cls' }, clsName), t ? pill(t) : el('span', { class: 'pill none' }, 'Chưa giao'), skillPill]
      : [el('span', { class: 'cls' }, clsName), [m.role, m.skill ? `🎯 ${m.skill}` : '', m.note].filter(Boolean).join(' · ') || null];
    const tips = [m.name, m.cls, m.skill ? `Tuyệt kỹ: ${m.skill}` : '', m.note, mates.length ? `🔗 Tuyến Khiên với: ${mates.map((x) => x.name).join(', ')}` : '', m.reserve ? 'Dự bị' : '', m.manual ? 'Thêm tay' : ''].filter(Boolean).join('\n');
    return el(
      'div',
      {
        class: `person${state.selected === m.id ? ' selected' : ''}`,
        role: 'button',
        tabindex: '0',
        style: `--c:${c.color}`,
        'data-id': m.id,
        'aria-pressed': state.selected === m.id ? 'true' : 'false',
        title: tips,
      },
      c.icon ? el('img', { src: c.icon, alt: '' }) : el('span', { class: 'tag' }, c.tag),
      el(
        'span',
        { class: 'who' },
        el(
          'span',
          { class: 'name' },
          el('span', { class: 'nm' }, m.name),
          m.reserve ? el('span', { class: 'pill', style: '--t:#8a6d3b', title: 'Đăng ký danh sách dự bị' }, '🪑 Dự bị') : null,
          mates.length ? el('span', { class: 'tk', 'aria-label': 'Tuyến Khiên' }, '🔗') : null,
          m.manual ? el('span', { class: 'manual' }, 'tay') : null,
          inSlot && isCaptain(m.id) ? el('span', { class: 'lead cap' }, '⭐ Đội trưởng') : null,
          inSlot ? leads.map((l) => el('span', { class: `lead${l.key === 'tong' ? ' top' : ''}` }, `${l.emoji} ${l.label}`)) : null
        ),
        el('span', { class: 'meta' }, meta)
      ),
      inSlot
        ? null
        : [
            el('button', { class: 'ed', type: 'button', title: 'Sửa thông tin', 'aria-label': `Sửa ${m.name}`, 'data-edit': m.id }, '✎'),
            el('button', { class: 'x', type: 'button', title: 'Bỏ khỏi danh sách', 'aria-label': `Bỏ ${m.name} khỏi danh sách`, 'data-remove': m.id }, '✖'),
          ]
    );
  }

  function render() {
    const list = members();
    const byId = new Map(list.map((m) => [m.id, m]));
    const placed = placedIds();
    // leads strip
    $('leads').replaceChildren(
      el('b', {}, 'Lead:'),
      ...allLeads().map((l) => {
        const m = byId.get(state.leads[l.key]);
        return el('span', { class: `lchip${m ? '' : ' miss'}` }, `${l.emoji} ${l.label}`, el('span', {}, m ? m.name : 'chưa có'));
      })
    );
    // board
    const board = $('board');
    board.replaceChildren();
    for (let g = 1; g <= state.groups; g++) {
      const parties = el('div', { class: 'parties' });
      let groupCount = 0;
      for (let p = 1; p <= layout.parties; p++) {
        const ptKey = `${g}-${p}`;
        const inPt = [];
        const slots = [];
        for (let s = 1; s <= layout.size; s++) {
          const key = `${g}-${p}-${s}`;
          const m = byId.get(state.slots[key]);
          if (m) inPt.push(m);
          slots.push(el('div', { class: `slot${m ? ' filled' : ''}${!m && state.selected ? ' target' : ''}`, 'data-slot': key, role: m ? null : 'button', tabindex: !m && state.selected ? '0' : null, 'aria-label': m ? null : `Ô trống ${s} của PT ${p}, Nhóm ${g}` }, m ? personChip(m, { inSlot: true }) : state.selected ? 'Đặt vào đây' : '+'));
        }
        groupCount += inPt.length;
        const missing = layout.needs.filter((cls) => inPt.length && !inPt.some((m) => m.cls === cls)).map((cls) => (classes[cls] ? classes[cls].tag : cls));
        const note = state.notes[ptKey] || '';
        parties.append(
          el(
            'div',
            { class: 'pt', 'data-pt': ptKey },
            el('div', { class: 'pt-head' }, el('span', { class: 'pt-grip', title: 'Kéo để đổi chỗ PT', 'aria-hidden': 'true' }, '⠿'), el('button', { class: 'pt-name', type: 'button', 'data-name': ptKey, title: 'Đặt tên PT (vd: Đoàn Thủ)' }, el('h3', {}, `PT ${p}`, state.names[ptKey] ? el('span', {}, ` (${state.names[ptKey]})`) : null)), el('span', { class: 'pt-count' }, `${inPt.length}/${layout.size}`)),
            slots,
            el('button', { class: `note${note ? '' : ' empty'}`, type: 'button', 'data-note': ptKey, title: 'Ghi chú PT' }, '📝 ', note ? el('b', {}, note) : 'Thêm ghi chú PT'),
            missing.length ? el('div', { class: 'pt-warn' }, `Thiếu ${missing.join(', ')}`) : null
          )
        );
      }
      const max = layout.parties * layout.size;
      board.append(
        el(
          'article',
          { class: 'group' },
          el(
            'div',
            { class: 'group-head' },
            el('h2', {}, `Nhóm ${g}`),
            el('div', { class: 'group-bar', 'aria-hidden': 'true' }, el('i', { style: `width:${(groupCount / max) * 100}%` })),
            el('span', { class: 'group-count num' }, `${groupCount}/${max}`),
            el('button', { class: 'group-del', type: 'button', 'data-del-group': String(g), title: `Xoá Nhóm ${g}`, 'aria-label': `Xoá Nhóm ${g}` }, '−')
          ),
          parties
        )
      );
    }
    board.append(el('button', { class: 'group-add', type: 'button', 'data-add-group': '1', title: 'Thêm nhóm mới' }, '+ Thêm nhóm'));
    // pool
    const q = state.filter.trim().toLowerCase();
    const left = list.filter((m) => !placed.has(m.id));
    let shown = left.filter((m) => (!state.classFilter || m.cls === state.classFilter) && (!q || m.name.toLowerCase().includes(q)));
    if (state.sort === 'class') {
      const order = Object.keys(classes);
      shown = [...shown].sort((a, b) => order.indexOf(a.cls) - order.indexOf(b.cls));
    }
    $('pool').replaceChildren(...(shown.length ? shown.map((m) => el('li', {}, personChip(m))) : [el('li', { class: 'pool-empty' }, left.length ? 'Không có ai khớp bộ lọc.' : 'Đã xếp hết mọi người.')]));
    $('pool-count').textContent = left.length;
    $('chips').replaceChildren(
      ...Object.entries(classes)
        .map(([name, c]) => [name, c, left.filter((m) => m.cls === name).length])
        .filter(([, , n]) => n > 0 || state.classFilter)
        .map(([name, c, n]) => el('button', { class: 'chip', type: 'button', style: `--c:${c.color}`, 'aria-pressed': state.classFilter === name ? 'true' : 'false', 'data-cls': name, title: `Chỉ hiện ${name}` }, c.icon ? el('img', { src: c.icon, alt: '' }) : el('span', { class: 'tag' }, c.tag), `${c.tag} ${n}`))
    );
    const removedBtn = $('btn-removed');
    removedBtn.hidden = !state.removed.length;
    removedBtn.textContent = `🗑 Đã bỏ (${state.removed.length})`;
    // header
    $('stat-placed').textContent = `${placed.size}/${totalSlots()}`;
    $('stat-left').textContent = left.length;
    $('stat-task').textContent = list.filter((m) => placed.has(m.id) && !taskOf(m)).length;
  }

  // ---------- toast ----------
  let toastTimer = null;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  // ---------- dialogs ----------
  const dlg = $('dlg');
  const box = $('dlg-box');
  let dlgReturn = null;
  function openDialog(...content) {
    dlgReturn = document.activeElement;
    box.replaceChildren(...content.flat(3).filter((x) => x != null && x !== false));
    dlg.hidden = false;
    const first = box.querySelector('input, button.on, button');
    if (first) first.focus();
  }
  function closeDialog() {
    if (dlg.hidden) return;
    dlg.hidden = true;
    box.replaceChildren();
    if (dlgReturn && dlgReturn.isConnected) dlgReturn.focus();
  }
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) closeDialog();
  });
  const row = (...kids) => el('div', { class: 'srow' }, kids);
  const sbtn = (label, onclick, cls = '') => el('button', { class: `sbtn ${cls}`, type: 'button', onclick }, label);

  // tap on a placed person: task, lead, captain, remove, move
  function personMenu(id) {
    const m = memberOf(id);
    if (!m) return;
    const mates = matesOf(id);
    const current = taskKeyOf(m);
    const wish = BUILTIN_TASKS.find((t) => t.key === m.wish);
    const setTask = (key) => {
      if (key === (m.wish || '')) delete state.tasks[id];
      else state.tasks[id] = key;
      closeDialog();
      commit();
    };
    const setLead = (key) => {
      if (key === null) {
        for (const k of Object.keys(state.leads)) if (state.leads[k] === id) delete state.leads[k];
      } else if (state.leads[key] === id) delete state.leads[key];
      else state.leads[key] = id;
      closeDialog();
      commit();
    };
    const setCaptain = () => {
      const pt = ptOf(id);
      if (state.captains.includes(id)) state.captains = state.captains.filter((x) => x !== id);
      else state.captains = [...state.captains.filter((x) => ptOf(x) !== pt), id];
      closeDialog();
      commit();
    };
    const noteInput = el('input', { id: 'p-note', maxlength: String(NOTE_MAX), placeholder: 'vd: giữ trụ giữa', value: m.note || '' });
    const skillInput = el('input', { id: 'p-skill', maxlength: String(SKILL_MAX), placeholder: 'vd: Hổ Phách', value: m.skill || '' });
    const saveField = (key, input) => {
      const v = clip(input.value, key === 'note' ? NOTE_MAX : SKILL_MAX);
      input.value = v;
      if (v === ((memberOf(id) || {})[key] || '')) return;
      setPersonInfo(id, { [key]: v });
      commit();
      toast(key === 'note' ? 'Đã lưu ghi chú.' : 'Đã lưu tuyệt kỹ.');
    };
    for (const [key, input] of [['note', noteInput], ['skill', skillInput]]) {
      input.addEventListener('change', () => saveField(key, input));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveField(key, input);
          input.blur();
        }
      });
    }
    openDialog(
      mates.length ? el('div', { class: 'tkline' }, `🔗 Tuyến Khiên với: ${mates.map((x) => x.name).join(', ')}`) : null,
      el('h3', {}, m.name),
      el('small', {}, [m.cls, m.skill ? `🎯 ${m.skill}` : '', m.note, wish ? `muốn: ${wish.label}` : '', m.manual ? 'thêm tay' : ''].filter(Boolean).join(' · ')),
      el('h4', {}, 'Nhiệm vụ'),
      el(
        'div',
        { class: 'tgrid' },
        allTasks().map((t) => el('button', { type: 'button', class: current === t.key ? 'on' : '', style: `--t:${t.color}`, onclick: () => setTask(t.key) }, el('i'), `${t.emoji ? `${t.emoji} ` : ''}${t.label}`)),
        el('button', { type: 'button', class: `none${current === '' ? ' on' : ''}`, onclick: () => setTask('') }, el('i'), 'Chưa giao')
      ),
      el('h4', {}, 'Ghi chú & tuyệt kỹ / chiêu thức'),
      el(
        'div',
        { class: 'pfields' },
        el('label', { class: 'field', for: 'p-note' }, 'Ghi chú', noteInput),
        el('label', { class: 'field', for: 'p-skill' }, 'Tuyệt kỹ / chiêu thức', skillInput)
      ),
      el('h4', {}, 'Chức lead (không bắt buộc)'),
      el(
        'div',
        { class: 'lgrid' },
        allLeads().map((l) => {
          const holder = memberOf(state.leads[l.key]);
          return el('button', { type: 'button', class: holder && holder.id === id ? 'on' : '', onclick: () => setLead(l.key) }, `${l.emoji} ${l.label}`, holder && holder.id !== id ? el('small', {}, ` · đang: ${holder.name}`) : null);
        }),
        el('button', { type: 'button', class: isCaptain(id) ? 'on' : '', onclick: setCaptain }, '⭐ Đội trưởng PT'),
        el('button', { type: 'button', onclick: () => setLead(null) }, 'Không giữ chức lead')
      ),
      row(
        sbtn('✏ Sửa thông tin', () => {
          closeDialog();
          editDialog(id);
        }),
        sbtn('✖ Bỏ khỏi danh sách', () => askRemove(id), 'dg'),
        sbtn('↔ Chuyển chỗ', () => {
          closeDialog();
          state.selected = id;
          render();
          toast('Chạm ô trống để chuyển, hoặc chạm một người để đổi chỗ.');
        }),
        sbtn('Về Chưa xếp', () => {
          closeDialog();
          place(id, null);
        }),
        sbtn('Đóng', closeDialog)
      )
    );
  }

  function askRemove(id) {
    const m = memberOf(id);
    if (!m) return;
    openDialog(
      el('h3', {}, `Bỏ ${m.name} khỏi danh sách?`),
      el('small', {}, 'Người này rời khỏi PT và cột Chưa xếp. Khôi phục được ở 🗑 Đã bỏ.'),
      row(sbtn('Huỷ', closeDialog), sbtn('Bỏ khỏi danh sách', () => {
        const from = slotOf(id);
        if (from) delete state.slots[from];
        for (const k of Object.keys(state.leads)) if (state.leads[k] === id) delete state.leads[k];
        state.captains = state.captains.filter((x) => x !== id);
        if (m.manual) state.extra = state.extra.filter((x) => x.id !== id);
        else state.removed = [...state.removed, id];
        if (state.selected === id) state.selected = null;
        closeDialog();
        commit();
        toast(m.manual ? `Đã xoá ${m.name}.` : `Đã bỏ ${m.name}. Xem lại ở 🗑 Đã bỏ.`);
      }, 'pr'))
    );
  }

  function removedDialog() {
    if (!state.removed.length) return closeDialog();
    openDialog(
      el('h3', {}, `Đã bỏ (${state.removed.length})`),
      el('small', {}, 'Người bạn bỏ khỏi danh sách trận này. Khôi phục là về cột Chưa xếp.'),
      state.removed.map((id) => {
        const m = memberOf(id);
        return el('div', { class: 'trow', style: `--t:${classOf(m).color}` }, el('i'), `${m.name} · ${m.cls || 'Chưa rõ phái'}`, el('span', { class: 'k' }, sbtn('Khôi phục', () => {
          state.removed = state.removed.filter((x) => x !== id);
          commit();
          removedDialog();
        })));
      }),
      row(sbtn('Xong', closeDialog))
    );
  }

  // edit a person's own fields (name, class). Stored as an override on this machine and in the .json lineup.
  function editDialog(id) {
    const raw = [...DATA.members, ...state.extra].find((m) => m.id === id);
    if (!raw) return;
    const cur = memberOf(id) || raw;
    const name = el('input', { id: 'edit-name', maxlength: '40', placeholder: 'Tên trong game', value: cur.name });
    const cls = el(
      'select',
      { id: 'edit-cls' },
      el('option', { value: '' }, '— Chưa rõ phái —'),
      Object.keys(classes).map((c) => el('option', { value: c }, c))
    );
    cls.value = cur.cls && classes[cur.cls] ? cur.cls : '';
    const note = el('input', { id: 'edit-note', maxlength: String(NOTE_MAX), placeholder: 'vd: giữ trụ giữa', value: cur.note || '' });
    const skill = el('input', { id: 'edit-skill', maxlength: String(SKILL_MAX), placeholder: 'vd: Hổ Phách', value: cur.skill || '' });
    const err = el('p', { class: 'err' });
    const submit = () => {
      const n = clip(name.value, 40);
      if (!n) {
        err.textContent = 'Nhập tên.';
        return name.focus();
      }
      if (everyone().some((m) => m.id !== id && m.name.toLowerCase() === n.toLowerCase() && !state.removed.includes(m.id))) {
        err.textContent = 'Đã có người tên này.';
        return name.focus();
      }
      setPersonInfo(id, { name: n, cls: cls.value, note: clip(note.value, NOTE_MAX), skill: clip(skill.value, SKILL_MAX) });
      closeDialog();
      commit();
      toast(`Đã lưu thông tin ${n}.`);
    };
    name.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
    openDialog(
      el('h3', {}, `Sửa thông tin ${cur.name}`),
      el('small', {}, 'Tên, phái, ghi chú và tuyệt kỹ lưu trên máy này và trong file đội hình (.json).'),
      el('label', { class: 'field', for: 'edit-name' }, 'Tên', name),
      el('label', { class: 'field', for: 'edit-cls' }, 'Phái', cls),
      el(
        'div',
        { class: 'pfields' },
        el('label', { class: 'field', for: 'edit-note' }, 'Ghi chú', note),
        el('label', { class: 'field', for: 'edit-skill' }, 'Tuyệt kỹ / chiêu thức', skill)
      ),
      err,
      row(sbtn('Huỷ', closeDialog), sbtn('Lưu', submit, 'pr'))
    );
  }

  function addDialog() {
    const name = el('input', { id: 'add-name', maxlength: '40', placeholder: 'Tên trong game' });
    const cls = el('select', { id: 'add-cls' }, Object.keys(classes).map((c) => el('option', { value: c }, c)));
    const err = el('p', { class: 'err' });
    const submit = () => {
      const n = clip(name.value, 40);
      if (!n) {
        err.textContent = 'Nhập tên.';
        return name.focus();
      }
      if (everyone().some((m) => m.name.toLowerCase() === n.toLowerCase() && !state.removed.includes(m.id))) {
        err.textContent = 'Đã có người tên này.';
        return name.focus();
      }
      state.extra = [...state.extra, { id: `tay-${Date.now().toString(36)}`, name: n, cls: cls.value, manual: true }];
      closeDialog();
      commit();
      toast(`Đã thêm ${n} vào cột Chưa xếp.`);
    };
    name.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
    openDialog(
      el('h3', {}, 'Thêm người'),
      el('small', {}, 'Người không bấm báo danh nhưng vẫn đi. Bot sẽ không có nút "Xem PT của tôi" cho họ.'),
      el('label', { class: 'field', for: 'add-name' }, 'Tên', name),
      el('label', { class: 'field', for: 'add-cls' }, 'Phái', cls),
      err,
      row(sbtn('Huỷ', closeDialog), sbtn('Thêm', submit, 'pr'))
    );
  }

  // the guild's own tasks and lead positions (the built-ins cannot be removed)
  function tasksDialog() {
    const err = el('p', { class: 'err' });
    const adder = (kind) => {
      const input = el('input', { maxlength: String(LABEL_MAX), placeholder: kind === 'task' ? 'vd: Cướp cờ' : 'vd: Lead cướp cờ' });
      const add = () => {
        const label = clip(input.value, LABEL_MAX);
        const list = kind === 'task' ? state.customTasks : state.customLeads;
        const all = kind === 'task' ? allTasks() : allLeads();
        if (!label) return input.focus();
        if (list.length >= MAX_CUSTOM) return (err.textContent = `Tối đa ${MAX_CUSTOM} mục tự thêm.`);
        if (all.some((t) => t.label.toLowerCase() === label.toLowerCase())) return (err.textContent = 'Đã có mục trùng tên.');
        const key = `rieng-${Date.now().toString(36)}`;
        if (kind === 'task') state.customTasks = [...state.customTasks, { key, label }];
        else state.customLeads = [...state.customLeads, { key, label }];
        commit();
        tasksDialog();
      };
      input.addEventListener('keydown', (e) => e.key === 'Enter' && add());
      return el('div', { class: 'addrow' }, input, sbtn('Thêm', add, 'pr'));
    };
    const drop = (kind, key) => {
      if (kind === 'task') {
        state.customTasks = state.customTasks.filter((t) => t.key !== key);
        for (const id of Object.keys(state.tasks)) if (state.tasks[id] === key) state.tasks[id] = '';
      } else {
        state.customLeads = state.customLeads.filter((t) => t.key !== key);
        delete state.leads[key];
      }
      commit();
      tasksDialog();
    };
    const inUse = (key) => Object.values(state.tasks).filter((k) => k === key).length;
    openDialog(
      el('h3', {}, 'Nhiệm vụ & chức lead'),
      el('small', {}, 'Nhiệm vụ có sẵn là 4 vai trò lúc báo danh. Mục tự thêm lưu trên máy này và trong file đội hình (.json).'),
      el('h4', {}, 'Nhiệm vụ'),
      allTasks().map((t) => el('div', { class: 'trow', style: `--t:${t.color}` }, el('i'), `${t.emoji ? `${t.emoji} ` : ''}${t.label}`, el('span', { class: 'k' }, BUILTIN_TASKS.includes(t) ? 'có sẵn' : [`${inUse(t.key)} người`, sbtn('Xoá', () => drop('task', t.key), 'dg')]))),
      adder('task'),
      el('h4', {}, 'Chức lead (mỗi chức 1 người)'),
      allLeads().map((l) => el('div', { class: 'trow' }, `${l.emoji} ${l.label}`, el('span', { class: 'k' }, BUILTIN_LEADS.includes(l) ? 'có sẵn' : sbtn('Xoá', () => drop('lead', l.key), 'dg')))),
      el('div', { class: 'trow' }, '⭐ Đội trưởng PT', el('span', { class: 'k' }, 'có sẵn · 1 người mỗi PT')),
      adder('lead'),
      err,
      row(sbtn('Xong', closeDialog))
    );
  }

  function noteDialog(ptKey) {
    const [g, p] = ptKey.split('-');
    const input = el('input', { id: 'note-input', maxlength: String(NOTE_MAX), placeholder: 'vd: giữ trụ giữa', value: state.notes[ptKey] || '' });
    const done = () => {
      const v = clip(input.value, NOTE_MAX);
      if (v) state.notes[ptKey] = v;
      else delete state.notes[ptKey];
      closeDialog();
      commit();
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && done());
    openDialog(el('h3', {}, `Ghi chú Nhóm ${g} · PT ${p}`), el('small', {}, `Tối đa ${NOTE_MAX} ký tự. Để trống là xoá.`), el('label', { class: 'field', for: 'note-input' }, 'Ghi chú', input), row(sbtn('Huỷ', closeDialog), sbtn('Lưu', done, 'pr')));
  }

  function nameDialog(ptKey) {
    const [g, p] = ptKey.split('-');
    const input = el('input', { id: 'name-input', maxlength: String(LABEL_MAX), placeholder: 'vd: Đoàn Thủ', value: state.names[ptKey] || '' });
    const done = () => {
      const v = clip(input.value, LABEL_MAX);
      if (v) state.names[ptKey] = v;
      else delete state.names[ptKey];
      closeDialog();
      commit();
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && done());
    openDialog(el('h3', {}, `Tên Nhóm ${g} · PT ${p}`), el('small', {}, 'Hiện cạnh "PT" trên bảng và khi sao chép đội hình. Để trống là bỏ tên.'), el('label', { class: 'field', for: 'name-input' }, 'Tên PT', input), row(sbtn('Huỷ', closeDialog), sbtn('Lưu', done, 'pr')));
  }

  // ---------- pointer: drag (mouse or long-press on touch), or tap ----------
  let press = null; // { kind: 'person' | 'pt', x, y, lx, ly, chip, ghost, over, touch, armed, timer, raf, ... }
  let suppressPtClick = false;

  function makeGhost(p) {
    p.ghost = p.chip.cloneNode(true);
    if (p.kind === 'pt') {
      const w = p.chip.getBoundingClientRect().width;
      p.ghost.classList.add('ghost', 'pt-ghost');
      p.ghost.style.width = `${w}px`;
      p.gw = w;
    } else {
      p.ghost.classList.add('ghost');
      p.ghost.classList.remove('selected');
    }
    document.body.append(p.ghost);
    p.chip.classList.add('dragging');
    placeGhost(p);
  }
  function placeGhost(p) {
    if (p.kind === 'pt') {
      p.ghost.style.left = `${p.lx - (p.gw || 100) / 2}px`;
      p.ghost.style.top = `${p.ly - 22}px`;
    } else {
      p.ghost.style.left = `${p.lx - 100}px`;
      p.ghost.style.top = `${p.ly - 22}px`;
    }
  }
  function updateOver(p) {
    const under = document.elementFromPoint(p.lx, p.ly);
    let target = null;
    if (under) {
      if (p.kind === 'pt') {
        const hit = under.closest('.pt');
        target = hit && hit !== p.chip ? hit : null;
      } else {
        target = under.closest('[data-slot]') || under.closest('[data-drop="pool"]');
      }
    }
    if (p.over !== target) {
      if (p.over) p.over.classList.remove('over');
      p.over = target;
      if (target) target.classList.add('over');
    }
  }
  function arm(p) {
    clearTimeout(p.timer);
    p.timer = null;
    if (press !== p || p.armed) return;
    p.armed = true;
    if (navigator.vibrate) navigator.vibrate(12);
    makeGhost(p);
    updateOver(p);
    p.raf = requestAnimationFrame(() => autoScroll(p));
  }
  // while a touch drag is armed, scroll the page (or the pool list) when the finger nears an edge
  function autoScroll(p) {
    if (press !== p || !p.armed) return;
    const edge = 72, max = 14;
    let dy = 0;
    if (p.ly < edge) dy = -Math.ceil(((edge - p.ly) / edge) * max);
    else if (p.ly > innerHeight - edge) dy = Math.ceil(((p.ly - (innerHeight - edge)) / edge) * max);
    if (dy) {
      const list = $('pool');
      const lr = list.getBoundingClientRect();
      if (p.lx >= lr.left && p.lx <= lr.right && p.ly >= lr.top && p.ly <= lr.bottom) list.scrollTop += dy;
      else window.scrollBy(0, dy);
      updateOver(p);
    }
    p.raf = requestAnimationFrame(() => autoScroll(p));
  }
  document.addEventListener('pointerdown', (e) => {
    if (!dlg.hidden || e.button > 0 || press) return;
    let kind, key, id, chip;
    const ptHead = e.target.closest('.pt-head');
    if (ptHead) {
      const card = ptHead.closest('.pt');
      if (!card || !card.dataset.pt) return;
      kind = 'pt';
      key = card.dataset.pt;
      chip = card;
    } else {
      if (e.target.closest('.x, .ed')) return;
      const c = e.target.closest('.person');
      if (!c) return;
      kind = 'person';
      id = c.dataset.id;
      chip = c;
    }
    const touch = e.pointerType === 'touch';
    const p = { kind, key, id, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, chip, ghost: null, over: null, pointerId: e.pointerId, touch, armed: !touch, timer: null, raf: 0 };
    press = p;
    if (touch) p.timer = setTimeout(() => arm(p), LONG_PRESS_MS);
  });
  document.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.pointerId) return;
    const p = press;
    p.lx = e.clientX;
    p.ly = e.clientY;
    if (!p.armed) {
      // finger moved before the long press fired: leave it to scrolling / tapping, no drag
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > TOUCH_SLOP) {
        clearTimeout(p.timer);
        press = null;
      }
      return;
    }
    if (!p.ghost) {
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < DRAG_PX) return;
      makeGhost(p);
    }
    placeGhost(p);
    updateOver(p);
  });
  // a tap on a person: pool = select it (tap a slot next); placed = swap with the selected one, or open its menu
  function tapPerson(id) {
    const there = slotOf(id);
    if (state.selected && state.selected !== id && there) return place(state.selected, there);
    if (there && !state.selected) return personMenu(id);
    state.selected = state.selected === id ? null : id;
    render();
    if (state.selected) toast('Chạm ô trống của PT để xếp, hoặc chạm người trong PT để đổi chỗ.');
  }
  function endPress(e, cancelled) {
    if (!press) return;
    if (e && e.pointerId !== undefined && e.pointerId !== press.pointerId) return;
    const p = press;
    press = null;
    clearTimeout(p.timer);
    if (p.raf) cancelAnimationFrame(p.raf);
    if (p.over) p.over.classList.remove('over');
    if (p.ghost) {
      p.ghost.remove();
      p.chip.classList.remove('dragging');
      if (p.kind === 'pt') {
        suppressPtClick = true;
        setTimeout(() => {
          suppressPtClick = false;
        }, 0);
        if (cancelled || !p.over) return;
        swapPt(p.key, p.over.dataset.pt);
        return;
      }
      if (cancelled || !p.over) return;
      if (p.over.dataset.slot) place(p.id, p.over.dataset.slot);
      else place(p.id, null);
      return;
    }
    if (cancelled || p.kind === 'pt') return;
    tapPerson(p.id);
  }
  document.addEventListener('pointerup', (e) => endPress(e, false));
  document.addEventListener('pointercancel', (e) => endPress(e, true));
  // keep the page still while a long-press drag is armed, and never open the browser's long-press menu on a chip
  document.addEventListener('touchmove', (e) => {
    if (press && press.touch && press.armed && e.cancelable) e.preventDefault();
  }, { passive: false });
  document.addEventListener('contextmenu', (e) => {
    if (press && press.touch) e.preventDefault();
  });

  document.addEventListener('click', (e) => {
    if (!dlg.hidden) return;
    if (suppressPtClick) {
      suppressPtClick = false;
      if (e.target.closest('.pt-head')) return;
    }
    const addGroupBtn = e.target.closest('[data-add-group]');
    if (addGroupBtn) return addGroup();
    const delGroupBtn = e.target.closest('[data-del-group]');
    if (delGroupBtn) return askRemoveGroup(Number(delGroupBtn.dataset.delGroup));
    const x = e.target.closest('[data-remove]');
    if (x) return askRemove(x.dataset.remove);
    const ed = e.target.closest('[data-edit]');
    if (ed) return editDialog(ed.dataset.edit);
    const note = e.target.closest('[data-note]');
    if (note) return noteDialog(note.dataset.note);
    const ptName = e.target.closest('[data-name]');
    if (ptName) return nameDialog(ptName.dataset.name);
    // a person is handled by the pointer (tap / drag) and the keyboard (keydown), never by its click: the click of a tap
    // may land after the board was redrawn, and must not count as a tap on whatever is under it now
    if (e.target.closest('.person')) return;
    const slot = e.target.closest('[data-slot]');
    if (slot && state.selected && !state.slots[slot.dataset.slot]) place(state.selected, slot.dataset.slot);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!dlg.hidden) return closeDialog();
      if (state.selected) {
        state.selected = null;
        render();
      }
      closeMenu();
      return;
    }
    const t = e.target;
    if ((e.key === 'Enter' || e.key === ' ') && t.classList && t.classList.contains('person')) {
      e.preventDefault();
      tapPerson(t.dataset.id);
      return;
    }
    const slot = t.closest && t.closest('.slot.target');
    if (slot && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      place(state.selected, slot.dataset.slot);
    }
  });
  // the pool: a tap there while a placed person is selected sends them back
  $('pool').addEventListener('click', (e) => {
    if (state.selected && slotOf(state.selected) && !e.target.closest('.person')) place(state.selected, null);
  });

  // ---------- filters ----------
  $('search').addEventListener('input', (e) => {
    state.filter = e.target.value;
    render();
  });
  $('sort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    render();
  });
  $('chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.classFilter = state.classFilter === chip.dataset.cls ? null : chip.dataset.cls;
    render();
  });
  $('btn-add').addEventListener('click', addDialog);
  $('btn-removed').addEventListener('click', removedDialog);

  // ---------- auto fill: every PT first gets one of each needed class, then the rest round robin ----------
  function autoFill() {
    const placed = placedIds();
    const left = members().filter((m) => !placed.has(m.id) && !m.reserve);
    for (let i = left.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [left[i], left[j]] = [left[j], left[i]];
    }
    const byId = new Map(members().map((m) => [m.id, m]));
    const parties = [];
    for (let g = 1; g <= state.groups; g++) for (let p = 1; p <= layout.parties; p++) parties.push([g, p]);
    const free = (g, p) => {
      for (let s = 1; s <= layout.size; s++) if (!state.slots[`${g}-${p}-${s}`]) return `${g}-${p}-${s}`;
      return null;
    };
    const has = (g, p, cls) => Array.from({ length: layout.size }, (_, i) => byId.get(state.slots[`${g}-${p}-${i + 1}`])).some((m) => m && m.cls === cls);
    let n = 0;
    const needed = Math.ceil((placed.size + left.length) / layout.size);
    const used = parties.slice(0, Math.max(needed, 1));
    for (const cls of layout.needs) {
      for (const [g, p] of used) {
        if (has(g, p, cls)) continue;
        const i = left.findIndex((m) => m.cls === cls);
        const key = free(g, p);
        if (i < 0 || !key) continue;
        state.slots[key] = left.splice(i, 1)[0].id;
        n++;
      }
    }
    let turn = 0;
    while (left.length) {
      let key = null;
      for (let tries = 0; tries < used.length && !key; tries++) {
        const [g, p] = used[turn++ % used.length];
        key = free(g, p);
      }
      if (!key) break;
      state.slots[key] = left.shift().id;
      n++;
    }
    state.selected = null;
    commit();
    toast(n ? `Đã xếp tự động ${n} người. Kéo để chỉnh lại.` : 'Không còn ô trống hoặc người để xếp.');
  }

  // ---------- copy as text (Discord) ----------
  function lineupText() {
    const byId = new Map(members().map((m) => [m.id, m]));
    const lines = [`**${war.title}**`];
    const leadLine = allLeads()
      .map((l) => [l, byId.get(state.leads[l.key])])
      .filter(([l, m]) => m || BUILTIN_LEADS.includes(l))
      .map(([l, m]) => `${l.emoji} ${l.label}: ${m ? m.name : 'chưa có'}`);
    if (leadLine.some((x) => !x.endsWith('chưa có'))) lines.push(leadLine.join(' · '));
    for (let g = 1; g <= state.groups; g++) {
      const parts = [];
      for (let p = 1; p <= layout.parties; p++) {
        const names = [];
        let captain = null;
        for (let s = 1; s <= layout.size; s++) {
          const m = byId.get(state.slots[`${g}-${p}-${s}`]);
          if (!m) continue;
          if (isCaptain(m.id)) captain = m;
          const t = taskOf(m);
          names.push(`${m.name} (${[classOf(m).tag, t ? t.label : '', m.skill ? `🎯 ${m.skill}` : ''].filter(Boolean).join(' · ')})`);
        }
        if (!names.length) continue;
        const name = state.names[`${g}-${p}`];
        const head = [`**PT ${p}${name ? ` (${name})` : ''}**`, state.notes[`${g}-${p}`] ? `📝 ${state.notes[`${g}-${p}`]}` : '', captain ? `⭐ Đội trưởng: ${captain.name}` : ''].filter(Boolean).join(' · ');
        parts.push(head, names.join(', '));
      }
      if (parts.length) lines.push('', `__Nhóm ${g}__`, ...parts);
    }
    const left = members().filter((m) => !placedIds().has(m.id));
    const bench = left.filter((m) => m.reserve);
    const open = left.filter((m) => !m.reserve);
    if (open.length) lines.push('', `Chưa xếp (${open.length}): ${open.map((m) => m.name).join(', ')}`);
    if (bench.length) lines.push('', `🪑 Dự bị (${bench.length}): ${bench.map((m) => m.name).join(', ')}`);
    return lines.join('\n');
  }
  async function copyText() {
    const text = lineupText();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const t = el('textarea', { style: 'position:fixed;opacity:0' });
      t.value = text;
      document.body.append(t);
      t.select();
      document.execCommand('copy');
      t.remove();
    }
    toast('Đã sao chép đội hình. Dán vào Discord là xong.');
  }

  // ---------- file save / open ----------
  function saveFile() {
    const blob = new Blob([JSON.stringify({ war: war.id, title: war.title, version: 2, ...snapshot(), savedAt: new Date().toISOString() }, null, 1)], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `doi-hinh-${war.id.slice(-6)}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('Đã tải file đội hình.');
  }
  $('file-open').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const got = JSON.parse(await file.text());
      if (got.war && got.war !== war.id) return toast('File này là đội hình của trận khác.');
      restore(got);
      commit();
      toast('Đã mở file đội hình.');
    } catch {
      toast('Không đọc được file này.');
    }
  });

  // ---------- export the whole board as one PNG (canvas, no libraries) ----------
  const IMG_SCALE = 2;
  const EXP_W = 1680;
  const EXP_PAD = 36;
  const FONT_FAMILY = '"Segoe UI", Inter, system-ui, Arial, sans-serif';
  const INK = '#1f2328', MUTED = '#6b6457', LINE = '#ddd4c2', SURFACE = '#fffdf8', PAPER = '#f7f3ea', SUNK = '#efe9dc';
  const icons = new Map(), iconPromises = new Map();
  function loadIcon(src) {
    if (!src) return Promise.resolve();
    if (iconPromises.has(src)) return iconPromises.get(src);
    const img = new Image();
    const p = new Promise((resolve) => {
      img.onload = () => {
        icons.set(src, img);
        resolve();
      };
      img.onerror = resolve;
    });
    img.src = src;
    if (img.complete && img.naturalWidth) icons.set(src, img);
    iconPromises.set(src, p);
    return p;
  }
  const iconOf = (src) => (src ? icons.get(src) || null : null);

  const setFont = (ctx, size, weight = 400) => (ctx.font = `${weight} ${size}px ${FONT_FAMILY}`);
  function clipText(ctx, text, max) {
    text = String(text == null ? '' : text);
    if (max <= 0) return '';
    if (ctx.measureText(text).width <= max) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid;
      else hi = mid - 1;
    }
    return `${text.slice(0, lo)}…`;
  }
  function rr(ctx, x, y, w, h, r) {
    const rad = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }
  const hexRgb = (h) => {
    let s = String(h || '#999').replace('#', '');
    if (s.length === 3) s = s.split('').map((c) => c + c).join('');
    return [parseInt(s.slice(0, 2), 16) || 0, parseInt(s.slice(2, 4), 16) || 0, parseInt(s.slice(4, 6), 16) || 0];
  };
  const mixHex = (a, b, t) => {
    const A = hexRgb(a), B = hexRgb(b);
    return `rgb(${A.map((v, i) => Math.round(v + (B[i] - v) * t)).join(',')})`;
  };

  // draws the whole board at 1x logical units and returns the total height
  function drawBoard(ctx) {
    const byId = new Map(members().map((m) => [m.id, m]));
    const placed = placedIds();
    const leftList = members().filter((m) => !placed.has(m.id));
    const W = EXP_W, P = EXP_PAD, right = W - P;
    const colGap = 10, cardPad = 14, slotH = 40, slotGap = 4;
    let y = P;

    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    // header: title left, stats right
    const statItems = [
      ['Đã xếp', `${placed.size}/${totalSlots()}`],
      ['Chưa xếp', String(leftList.length)],
      ['Chưa giao NV', String(members().filter((m) => placed.has(m.id) && !taskOf(m)).length)],
    ];
    const bw = 128, bh = 50, bgap = 10;
    const statsW = statItems.length * bw + (statItems.length - 1) * bgap;
    let sx = right - statsW;
    for (const [label, value] of statItems) {
      rr(ctx, sx, y, bw, bh, 10);
      ctx.fillStyle = SURFACE;
      ctx.fill();
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1;
      ctx.stroke();
      setFont(ctx, 11, 600);
      ctx.fillStyle = MUTED;
      ctx.fillText(label.toUpperCase(), sx + 12, y + 20);
      setFont(ctx, 19, 700);
      ctx.fillStyle = INK;
      ctx.fillText(value, sx + 12, y + 41);
      sx += bw + bgap;
    }
    const titleMax = right - statsW - P - 24;
    const allMembers = members();
    const reserveTotal = allMembers.filter((m) => m.reserve).length;
    setFont(ctx, 30, 700);
    ctx.fillStyle = INK;
    ctx.fillText(clipText(ctx, `Xếp đội · ${war.title}`, titleMax), P, y + 32);
    setFont(ctx, 15, 400);
    ctx.fillStyle = MUTED;
    ctx.fillText(clipText(ctx, `${war.when} · ${allMembers.length - reserveTotal} người báo danh${reserveTotal ? ` · ${reserveTotal} dự bị` : ''}`, titleMax), P, y + 56);
    y += Math.max(bh, 62) + 16;
    ctx.strokeStyle = LINE;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(P, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    y += 14;

    // leads strip
    setFont(ctx, 14, 700);
    ctx.fillStyle = INK;
    ctx.fillText('Lead:', P, y + 17);
    const startX = P + ctx.measureText('Lead:').width + 10;
    let cx = startX, cy = y;
    for (const l of allLeads()) {
      const owner = byId.get(state.leads[l.key]);
      const txt = `${l.emoji} ${l.label}: ${owner ? owner.name : 'chưa có'}`;
      setFont(ctx, 12.5, 600);
      const cw = ctx.measureText(txt).width + 24;
      if (cx + cw > right && cx > startX) {
        cx = startX;
        cy += 32;
      }
      rr(ctx, cx, cy, cw, 26, 13);
      ctx.fillStyle = SURFACE;
      ctx.fill();
      ctx.setLineDash(owner ? [] : [4, 3]);
      ctx.strokeStyle = owner ? LINE : '#cbbfa8';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = owner ? INK : MUTED;
      ctx.fillText(txt, cx + 12, cy + 17);
      cx += cw + 8;
    }
    y = cy + 26 + 16;

    // one PT card
    function drawParty(x, py, w, h, g, p, note, missing) {
      rr(ctx, x, py, w, h, 10);
      ctx.fillStyle = PAPER;
      ctx.fill();
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1;
      ctx.stroke();
      const pad = 8, ix = x + pad, iw = w - pad * 2;
      let iy = py + pad;
      setFont(ctx, 13, 700);
      ctx.fillStyle = INK;
      const title = `PT ${p}`;
      ctx.fillText(title, ix, iy + 14);
      const tx = ix + ctx.measureText(title).width;
      const ptName = state.names[`${g}-${p}`];
      if (ptName) {
        setFont(ctx, 12, 500);
        ctx.fillStyle = MUTED;
        ctx.fillText(clipText(ctx, ` (${ptName})`, Math.max(0, iw - 52)), tx, iy + 14);
      }
      let filled = 0;
      for (let s = 1; s <= layout.size; s++) if (byId.get(state.slots[`${g}-${p}-${s}`])) filled++;
      const cnt = `${filled}/${layout.size}`;
      setFont(ctx, 12, 500);
      ctx.fillStyle = MUTED;
      ctx.fillText(cnt, ix + iw - ctx.measureText(cnt).width, iy + 14);
      iy += 20 + 6;
      for (let s = 1; s <= layout.size; s++) {
        drawSlot(ctx, ix, iy, iw, slotH, byId.get(state.slots[`${g}-${p}-${s}`]));
        iy += slotH + slotGap;
      }
      iy -= slotGap;
      if (note) {
        iy += 6;
        rr(ctx, ix, iy, iw, 24, 6);
        ctx.fillStyle = '#fff4cf';
        ctx.fill();
        ctx.strokeStyle = '#ecd98f';
        ctx.stroke();
        setFont(ctx, 11.5, 600);
        ctx.fillStyle = '#5a4a20';
        ctx.fillText(clipText(ctx, `📝 ${note}`, iw - 16), ix + 8, iy + 16);
        iy += 24;
      }
      if (missing.length) {
        iy += 5;
        const txt = `Thiếu ${missing.map((cls) => (classes[cls] ? classes[cls].tag : cls)).join(', ')}`;
        setFont(ctx, 11, 600);
        const tw = ctx.measureText(txt).width + 14;
        rr(ctx, ix, iy, Math.min(iw, tw), 18, 6);
        ctx.fillStyle = '#fdebd2';
        ctx.fill();
        ctx.fillStyle = '#c76a12';
        ctx.fillText(clipText(ctx, txt, iw - 12), ix + 7, iy + 13);
      }
    }

    // one person in a slot (or an empty slot)
    function drawSlot(c, x, sy, w, h, m) {
      if (!m) {
        rr(c, x, sy, w, h, 6);
        c.fillStyle = 'rgba(255,255,255,.55)';
        c.fill();
        c.setLineDash([4, 3]);
        c.strokeStyle = '#cbbfa8';
        c.lineWidth = 1;
        c.stroke();
        c.setLineDash([]);
        setFont(c, 12, 500);
        c.fillStyle = '#b3a78f';
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.fillText('+', x + w / 2, sy + h / 2 + 1);
        c.textAlign = 'left';
        c.textBaseline = 'alphabetic';
        return;
      }
      const cl = classOf(m);
      const [cr, cg, cb] = hexRgb(cl.color);
      rr(c, x, sy, w, h, 6);
      const fill = c.createLinearGradient(x, sy, x + w, sy + h);
      fill.addColorStop(0, `rgba(${cr},${cg},${cb},.30)`);
      fill.addColorStop(1, `rgba(${cr},${cg},${cb},.10)`);
      c.fillStyle = fill;
      c.fill();
      c.strokeStyle = `rgba(${cr},${cg},${cb},.42)`;
      c.lineWidth = 1;
      c.stroke();
      rr(c, x, sy, 4, h, 2);
      c.fillStyle = cl.color;
      c.fill();
      const ir = 13, icx = x + 8 + ir, icy = sy + h / 2;
      c.beginPath();
      c.arc(icx, icy, ir + 2, 0, Math.PI * 2);
      c.fillStyle = mixHex(cl.color, '#ffffff', 0.45);
      c.fill();
      c.beginPath();
      c.arc(icx, icy, ir, 0, Math.PI * 2);
      c.fillStyle = '#2b2d31';
      c.fill();
      const ic = iconOf(cl.icon);
      if (ic) c.drawImage(ic, icx - ir + 3, icy - ir + 3, (ir - 3) * 2, (ir - 3) * 2);
      else {
        setFont(c, 10, 700);
        c.fillStyle = '#fff';
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.fillText(cl.tag, icx, icy);
        c.textAlign = 'left';
        c.textBaseline = 'alphabetic';
      }
      const tx = x + 8 + ir * 2 + 12;
      const tw = x + w - 6 - tx;
      const emojis = leadsOf(m.id).map((l) => l.emoji).join('');
      const label = `${isCaptain(m.id) ? '⭐ ' : ''}${emojis ? `${emojis} ` : ''}${m.name}`;
      setFont(c, 12.5, 700);
      c.fillStyle = INK;
      c.fillText(clipText(c, label, tw), tx, sy + 17);
      const t = taskOf(m);
      setFont(c, 10.5, 500);
      c.fillStyle = mixHex(cl.color, '#1f2328', 0.48);
      c.fillText(cl.tag, tx, sy + 31);
      const tagW = c.measureText(cl.tag).width;
      c.fillStyle = MUTED;
      const rest = [t ? t.label : 'Chưa giao', m.skill ? `🎯 ${m.skill}` : ''].filter(Boolean).join(' · ');
      c.fillText(clipText(c, ` · ${rest}`, tw - tagW), tx + tagW, sy + 31);
    }

    // groups
    const innerW = right - P;
    const partW = (innerW - cardPad * 2 - colGap * (layout.parties - 1)) / layout.parties;
    const headH = 26;
    for (let g = 1; g <= state.groups; g++) {
      const infos = [];
      let maxH = 0;
      for (let p = 1; p <= layout.parties; p++) {
        const inPt = [];
        for (let s = 1; s <= layout.size; s++) {
          const m = byId.get(state.slots[`${g}-${p}-${s}`]);
          if (m) inPt.push(m);
        }
        const note = state.notes[`${g}-${p}`] || '';
        const missing = inPt.length ? layout.needs.filter((cls) => !inPt.some((m) => m.cls === cls)) : [];
        const h = cardPad + 20 + 6 + layout.size * slotH + (layout.size - 1) * slotGap + (note ? 30 : 0) + (missing.length ? 23 : 0) + cardPad;
        infos.push({ note, missing, h });
        maxH = Math.max(maxH, h);
      }
      const cardH = cardPad + headH + 12 + maxH + cardPad;
      rr(ctx, P, y, innerW, cardH, 14);
      ctx.fillStyle = SURFACE;
      ctx.fill();
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1;
      ctx.stroke();
      let groupCount = 0;
      for (let p = 1; p <= layout.parties; p++) for (let s = 1; s <= layout.size; s++) if (state.slots[`${g}-${p}-${s}`]) groupCount++;
      const hx = P + cardPad, hy = y + cardPad;
      setFont(ctx, 17, 700);
      ctx.fillStyle = INK;
      const groupTitle = `Nhóm ${g}`;
      ctx.fillText(groupTitle, hx, hy + 18);
      const groupTitleW = ctx.measureText(groupTitle).width;
      const countTxt = `${groupCount}/${layout.parties * layout.size}`;
      setFont(ctx, 12.5, 500);
      ctx.fillStyle = MUTED;
      const countW = ctx.measureText(countTxt).width;
      ctx.fillText(countTxt, P + innerW - cardPad - countW, hy + 18);
      const barX = hx + groupTitleW + 12;
      const barW = Math.max(20, P + innerW - cardPad - countW - 12 - barX);
      rr(ctx, barX, hy + 10, barW, 6, 3);
      ctx.fillStyle = SUNK;
      ctx.fill();
      if (groupCount) {
        rr(ctx, barX, hy + 10, Math.max(6, (barW * groupCount) / (layout.parties * layout.size)), 6, 3);
        ctx.fillStyle = INK;
        ctx.fill();
      }
      for (let p = 1; p <= layout.parties; p++) {
        const px = P + cardPad + (p - 1) * (partW + colGap);
        drawParty(px, y + cardPad + headH + 12, partW, maxH, g, p, infos[p - 1].note, infos[p - 1].missing);
      }
      y += cardH + 16;
    }

    // reserve pool
    const poolPad = 14, poolHeadH = 26, itemH = 32, pgap = 8, cols = layout.parties;
    const itemW = (innerW - poolPad * 2 - pgap * (cols - 1)) / cols;
    const rowsN = Math.max(1, Math.ceil(leftList.length / cols));
    const poolH = poolPad + poolHeadH + 12 + rowsN * itemH + (rowsN - 1) * pgap + poolPad;
    rr(ctx, P, y, innerW, poolH, 14);
    ctx.fillStyle = SURFACE;
    ctx.fill();
    ctx.strokeStyle = LINE;
    ctx.lineWidth = 1;
    ctx.stroke();
    setFont(ctx, 17, 700);
    ctx.fillStyle = INK;
    ctx.fillText('Chưa xếp', P + poolPad, y + poolPad + 18);
    const poolTitleW = ctx.measureText('Chưa xếp').width;
    const badge = String(leftList.length);
    setFont(ctx, 12, 700);
    const bW = Math.max(20, ctx.measureText(badge).width + 12);
    rr(ctx, P + poolPad + poolTitleW + 8, y + poolPad + 3, bW, 20, 10);
    ctx.fillStyle = INK;
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(badge, P + poolPad + poolTitleW + 8 + bW / 2, y + poolPad + 13);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    if (!leftList.length) {
      setFont(ctx, 13, 500);
      ctx.fillStyle = MUTED;
      ctx.fillText('Đã xếp hết mọi người.', P + poolPad, y + poolPad + poolHeadH + 30);
    }
    leftList.forEach((m, i) => {
      const r = Math.floor(i / cols), cc = i % cols;
      const ix = P + poolPad + cc * (itemW + pgap);
      const iy = y + poolPad + poolHeadH + 12 + r * (itemH + pgap);
      const cl = classOf(m);
      const [cr, cg, cb] = hexRgb(cl.color);
      rr(ctx, ix, iy, itemW, itemH, 6);
      const chipFill = ctx.createLinearGradient(ix, iy, ix + itemW, iy + itemH);
      chipFill.addColorStop(0, `rgba(${cr},${cg},${cb},.24)`);
      chipFill.addColorStop(1, `rgba(${cr},${cg},${cb},.08)`);
      ctx.fillStyle = chipFill;
      ctx.fill();
      ctx.strokeStyle = `rgba(${cr},${cg},${cb},.42)`;
      ctx.lineWidth = 1;
      ctx.stroke();
      const ir = 11, icx = ix + 7 + ir, icy = iy + itemH / 2;
      ctx.beginPath();
      ctx.arc(icx, icy, ir + 1.5, 0, Math.PI * 2);
      ctx.fillStyle = mixHex(cl.color, '#ffffff', 0.45);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(icx, icy, ir, 0, Math.PI * 2);
      ctx.fillStyle = '#2b2d31';
      ctx.fill();
      const ic = iconOf(cl.icon);
      if (ic) ctx.drawImage(ic, icx - ir + 2.5, icy - ir + 2.5, (ir - 2.5) * 2, (ir - 2.5) * 2);
      else {
        setFont(ctx, 9, 700);
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(cl.tag, icx, icy);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
      }
      setFont(ctx, 10, 700);
      const tagW = ctx.measureText(cl.tag).width;
      const tx = ix + 7 + ir * 2 + 9;
      setFont(ctx, 12, 700);
      ctx.fillStyle = INK;
      ctx.fillText(clipText(ctx, m.reserve ? `🪑 ${m.name}` : m.name, ix + itemW - 8 - tagW - 8 - tx), tx, iy + 20);
      setFont(ctx, 10, 700);
      ctx.fillStyle = mixHex(cl.color, '#1f2328', 0.48);
      ctx.fillText(cl.tag, ix + itemW - 8 - tagW, iy + 20);
    });
    y += poolH;

    return y + EXP_PAD;
  }

  async function exportImage() {
    const btn = $('btn-image');
    if (btn.disabled) return;
    const oldLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Đang tạo ảnh…';
    try {
      await Promise.all(Object.values(classes).map((c) => loadIcon(c.icon)));
      const probe = document.createElement('canvas').getContext('2d');
      const H = Math.ceil(drawBoard(probe));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(EXP_W * IMG_SCALE);
      canvas.height = Math.round(H * IMG_SCALE);
      const ctx = canvas.getContext('2d');
      ctx.scale(IMG_SCALE, IMG_SCALE);
      ctx.fillStyle = PAPER;
      ctx.fillRect(0, 0, EXP_W, H);
      drawBoard(ctx);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('no blob');
      const a = el('a', { href: URL.createObjectURL(blob), download: `doi-hinh-${war.id.slice(-6)}.png` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      toast('Đã xuất ảnh đội hình (PNG).');
    } catch {
      toast('Không tạo được ảnh.');
    } finally {
      btn.disabled = false;
      btn.textContent = oldLabel;
    }
  }

  // ---------- menu ----------
  const menu = $('menu');
  const more = $('btn-more');
  function closeMenu() {
    menu.hidden = true;
    more.setAttribute('aria-expanded', 'false');
  }
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.hidden = !menu.hidden;
    more.setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.menu-wrap')) closeMenu();
  });
  menu.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]');
    if (!act) return;
    closeMenu();
    if (act.dataset.act === 'fill') autoFill();
    else if (act.dataset.act === 'tasks') tasksDialog();
    else if (act.dataset.act === 'save') saveFile();
    else if (act.dataset.act === 'open') $('file-open').click();
    else if (act.dataset.act === 'clear') {
      if (!Object.keys(state.slots).length) return toast('Bảng đang trống.');
      openDialog(
        el('h3', {}, 'Xoá hết đội hình đang xếp?'),
        el('small', {}, 'Mọi người về cột Chưa xếp. Nhiệm vụ, ghi chú và chức lead cũng xoá.'),
        row(sbtn('Huỷ', closeDialog), sbtn('Xoá hết', () => {
          state.slots = {};
          state.notes = {};
          state.leads = {};
          state.captains = [];
          state.tasks = {};
          state.selected = null;
          closeDialog();
          commit();
          toast('Đã xoá hết. Xếp lại từ đầu.');
        }, 'pr'))
      );
    }
  });
  $('btn-copy').addEventListener('click', copyText);
  $('btn-image').addEventListener('click', exportImage);

  // ---------- start ----------
  document.title = `Xếp đội · ${war.title}`;
  $('war-title').textContent = `Xếp đội · ${war.title}`;
  const joinTotal = DATA.members.filter((m) => !m.reserve).length;
  const reserveTotal = DATA.members.length - joinTotal;
  $('war-when').textContent = `${war.when} · ${joinTotal} người báo danh${reserveTotal ? ` · ${reserveTotal} dự bị` : ''}`;
  // the sticky pool sits just below the sticky top bar however tall that bar wraps
  const topEl = document.querySelector('.top');
  const syncTopHeight = () => {
    if (topEl) document.documentElement.style.setProperty('--top-h', `${Math.ceil(topEl.getBoundingClientRect().height)}px`);
  };
  syncTopHeight();
  window.addEventListener('resize', syncTopHeight);
  if (window.ResizeObserver && topEl) new ResizeObserver(syncTopHeight).observe(topEl);
  load();
  render();
})();
