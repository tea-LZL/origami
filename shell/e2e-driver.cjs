// Driver injected into the renderer for --e2e runs (dev verification only).
module.exports = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = (n) => window.__ORIGAMI_E2E__ && window.__ORIGAMI_E2E__.shot(n);
  const out = { phases: {} };
  await sleep(14000);
  // Boot-state probe: what theme did a fresh launch resolve from saved prefs?
  out.bootTheme = {
    varBgNorm: getComputedStyle(document.documentElement).getPropertyValue('--background-norm').trim(),
    legacy: localStorage.getItem('origami-theme'),
    day: localStorage.getItem('origami-pref-theme-day'),
    night: localStorage.getItem('origami-pref-theme-night'),
    sync: localStorage.getItem('origami-pref-theme-sync'),
    mediaDark: window.matchMedia('(prefers-color-scheme: dark)').matches,
  };
  // Sidebar / duplicate-button probe (diagnosis for Phase 4 fixes).
  const measureSidebar = () => ({
    asides: [...document.querySelectorAll('aside')].map((a) => {
      const r = a.getBoundingClientRect();
      return { cls: (a.className || '').slice(0, 60), w: Math.round(r.width) };
    }),
    collapseBtn: (() => {
      const b = document.querySelector('.sidebar-collapse-button');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { display: getComputedStyle(b).display, w: Math.round(r.width), h: Math.round(r.height) };
    })(),
  });
  out.viewport = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio };
  out.newMessageButtons = [...document.querySelectorAll('button')]
    .filter((b) => (b.textContent || '').trim() === 'New message')
    .map((b) => {
      const r = b.getBoundingClientRect();
      return {
        x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
        display: getComputedStyle(b).display, testid: b.getAttribute('data-testid'),
      };
    });
  for (let i = 0; i < 30 && !document.querySelector('.sidebar-collapse-button'); i++) await sleep(1000);
  out.sidebarBefore = measureSidebar();
  // Sidebar storage meter + theme-adaptive Origami logo probes.
  {
    const infos = document.querySelector('.app-infos');
    const meter = document.querySelector('.sidebar-meter-storage');
    out.storageMeterFound = !!meter;
    out.storageMeterText = infos ? (infos.innerText || '').split(String.fromCharCode(10)).join(' ') : null;
    out.storageMeterHasLimit =
      !!infos && ((infos.innerText || '').includes('10.00 GB') || (infos.innerText || '').includes('10 GB'));
    out.storageMeterWidth = meter ? Math.round(meter.getBoundingClientRect().width) : 0;
    out.sidebarVersion = (() => {
      const el = document.querySelector('.app-infos-number');
      return el ? (el.textContent || '').trim() : null;
    })();
    out.logoFontLoaded = document.fonts ? document.fonts.check('18px "Origami Display"') : null;
    const logoText = document.querySelector('.logo text');
    const logoRect = document.querySelector('.logo > svg > rect');
    const logoPoly = document.querySelector('.logo svg polygon');
    out.logoBgRectPresent = !!logoRect;
    out.logoPolygonCount = document.querySelectorAll('.logo svg polygon').length;
    out.logoMaskGaps = !!document.querySelector('.logo mask');
    out.logoStroke = logoPoly ? getComputedStyle(logoPoly).stroke : null;
    out.logoText = logoText
      ? { font: getComputedStyle(logoText).fontFamily, fill: getComputedStyle(logoText).fill, text: logoText.textContent }
      : null;
    out.logoBirdFill = logoPoly ? getComputedStyle(logoPoly).fill : null;
    out.logoVarPrimary = getComputedStyle(document.documentElement).getPropertyValue('--primary').trim();
    out.logoVarText = getComputedStyle(document.documentElement).getPropertyValue('--text-norm').trim();
  }
  shot('sidebar-before');
  const collapseBtn = document.querySelector('.sidebar-collapse-button');
  collapseBtn && collapseBtn.click();
  await sleep(1800);
  out.sidebarAfterCollapse = measureSidebar();
  shot('sidebar-after-collapse');
  const collapseBtn2 = document.querySelector('.sidebar-collapse-button');
  collapseBtn2 && collapseBtn2.click();
  await sleep(1200);
  // Attribution probes (fetch log + longtasks) were removed after
  // diagnosing the counts refetch loop; see git history if needed.
  window.__rects = []; window.__frames = []; window.__rec = true; window.__observed = null;
  const ro = new ResizeObserver((es) => {
    for (const e of es) {
      const r = e.contentRect;
      window.__rects.push([Math.round(performance.now()), Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]);
    }
  });
  const rec = () => {
    if (!window.__rec) return;
    window.__frames.push(Math.round(performance.now()));
    if (!window.__observed) {
      const e = document.querySelector('.composer');
      if (e) { window.__observed = e; ro.observe(e); }
    }
    requestAnimationFrame(rec);
  };
  requestAnimationFrame(rec);
  const dump = (n) => {
    out.phases[n] = { rects: [...window.__rects], frames: [...window.__frames] };
    window.__rects.length = 0; window.__frames.length = 0;
  };
  const tb = (id) => document.querySelector('[data-testid="' + id + '"]');
  const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'New message');
  btn && btn.click();
  await sleep(3000); shot('open'); dump('open');
  tb('composer:minimize-button') && tb('composer:minimize-button').click();
  await sleep(2500); shot('minimized'); dump('minimize');
  tb('composer:minimize-button') && tb('composer:minimize-button').click();
  await sleep(2500); shot('restored'); dump('restore');
  tb('composer:maximize-button') && tb('composer:maximize-button').click();
  await sleep(2500); shot('maximized'); dump('maximize');
  tb('composer:maximize-button') && tb('composer:maximize-button').click();
  await sleep(2500); shot('unmaximized'); dump('unmaximize');
  await sleep(8000); dump('idle');
  window.__rec = false;
  const composer = document.querySelector('.composer');
  const inputs = composer ? [...composer.querySelectorAll('input')] : [];
  const toInput = inputs.find((i) => (i.getAttribute('aria-label') || '').toLowerCase().includes('recipient') || (i.placeholder || '').toLowerCase().includes('to')) || inputs[0];
  toInput && toInput.focus();
  document.execCommand('insertText', false, 'ada@example.org');
  toInput && toInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await sleep(1500);
  const subjInput = inputs.find((i) => (i.placeholder || '').toLowerCase().includes('subject')) || inputs[1];
  subjInput && subjInput.focus();
  document.execCommand('insertText', false, 'E2E test subject');
  const iframe = document.querySelector('iframe[data-testid="rooster-iframe"]');
  const idoc = iframe && iframe.contentDocument;
  const ed = idoc && (idoc.querySelector('[contenteditable]') || idoc.body);
  if (ed) {
    ed.focus();
    try {
      const sel = idoc.getSelection(); const range = idoc.createRange();
      range.setStart(ed, 0); range.collapse(true); sel.removeAllRanges(); sel.addRange(range);
    } catch (e) {}
    idoc.execCommand('insertText', false, 'Hello from the Electron e2e driver.');
  }
  await sleep(3000); shot('filled');
  out.editorBodyBg = idoc ? getComputedStyle(idoc.body).backgroundColor : null;
  // Attachment probe: attach a small text file via the composer's file input.
  {
    const fileInput = composer ? composer.querySelector('input[type="file"]') : null;
    out.attachmentInputFound = !!fileInput;
    if (fileInput) {
      const file = new File(['hello attachment'], 'hello.txt', { type: 'text/plain' });
      const dt = new DataTransfer();
      dt.items.add(file);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(4000);
      out.attachmentChip =
        (document.body.innerText || '').includes('hello.txt') ||
        (document.body.innerText || '').includes('file attached');
      shot('attached');
      await sleep(3000); // let autosave persist the draft with attachment
    }
  }
  const delBtn = composer && [...composer.querySelectorAll('button')].find((b) => ((b.getAttribute('aria-label') || b.title || '') + '').includes('Delete draft'));
  delBtn && delBtn.click();
  await sleep(1500);
  const confirmBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Delete');
  confirmBtn && confirmBtn.click();
  await sleep(2000); shot('deleted');
  // Account dropdown probe (Task 5): button trigger, menu entries, filter applies.
  const acctBtn = document.querySelector('button[aria-label="Account"]');
  const acctSel = document.querySelector('select[aria-label="Account"]');
  out.accountSelectFound = !!acctBtn || !!acctSel; // legacy key: dropdown trigger OR old select
  out.accountDropdownFound = !!acctBtn;
  if (acctBtn) {
    acctBtn.click();
    await sleep(1200);
    const menuText = document.body.innerText || '';
    out.accountMenuHasAll = menuText.includes('All accounts');
    out.accountMenuHasAdd = menuText.includes('Add account');
    out.accountMenuHasManage = menuText.includes('Manage accounts');
    {
      const menu = document.querySelector('[data-testid="origami-account-menu"]');
      out.accountMenuPortalFound = !!menu;
      if (menu) {
        const mr = menu.getBoundingClientRect();
        out.accountMenuRect = { x: Math.round(mr.x), y: Math.round(mr.y), w: Math.round(mr.width), h: Math.round(mr.height) };
        const entries = [...menu.querySelectorAll('[role="menuitem"]')];
        out.accountMenuEntryCount = entries.length;
        out.accountMenuEntryLabels = entries.map((e) => (e.innerText || '').split(String.fromCharCode(10)).join(' ').trim().slice(0, 50));
        const dots = [...menu.querySelectorAll('span[aria-hidden="true"]')].filter(
          (el) => el.style.borderRadius === '50%' && el.style.width === '8px' || el.style.borderRadius === '50%' && el.style.height === '8px',
        );
        out.accountAccentColors = [...new Set(dots.map((el) => getComputedStyle(el).backgroundColor))];
        out.accountAvatarCount = menu.querySelectorAll('img').length + [...menu.querySelectorAll('span[aria-hidden="true"]')].filter(
          (el) => el.style.width === '28px' && el.style.height === '28px',
        ).length;
      }
    }
    shot('account-menu');
    const items = [...document.querySelectorAll('button')].filter((b) => (b.textContent || '').includes('@'));
    out.accountMenuItems = items.map((b) => (b.textContent || '').trim().slice(0, 60));
    const second = items.find((b) => !(b.textContent || '').includes('All accounts'));
    if (second) {
      second.click();
      await sleep(3000);
      shot('account-filtered');
    }
    acctBtn.click();
    await sleep(1000);
    const allItem = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').trim().startsWith('All accounts'),
    );
    allItem && allItem.click();
    await sleep(2000);
  } else if (acctSel && acctSel.options.length > 1) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(acctSel, acctSel.options[1].value);
    acctSel.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(3000);
    shot('account-filtered');
    setter.call(acctSel, '');
    acctSel.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(2000);
  }
  // Sender avatar probe: coloured initials flag + fetched sender logos.
  {
    const avatars = [...document.querySelectorAll('.item-icon--avatar-color')];
    out.avatarColoredCount = avatars.length;
    out.avatarColorSamples = [...new Set(avatars.slice(0, 12).map((el) => getComputedStyle(el).backgroundColor))];
    const logoImgs = [...document.querySelectorAll('[data-testid="contact-image"]')];
    out.senderImageCount = logoImgs.length;
    out.senderImageLoaded = logoImgs.filter((i) => i.complete && i.naturalWidth > 0).length;
    out.senderImageSample = logoImgs[0] ? (logoImgs[0].getAttribute('src') || '').slice(0, 90) : null;
    out.senderInitialsCount = document.querySelectorAll('[data-testid="contact-initials"]').length;
  }
  // Right-rail panels + settings gear probe (after composer flow).
  const clickTestId = (id) => {
    const b = document.querySelector('[data-testid="' + id + '"]');
    if (b) b.click();
    return !!b;
  };
  out.panelButtons = {};
  out.panelButtons.contacts = clickTestId('contacts-drawer-app-button:contacts-icon');
  await sleep(2000); shot('panel-contacts');
  {
    const da = document.querySelector('aside.drawer-app');
    const r = da && da.getBoundingClientRect();
    out.contactsAside = r ? { x: Math.round(r.x), w: Math.round(r.width), innerW: window.innerWidth } : null;
    out.contactsText = da ? (da.innerText || '').slice(0, 300) : '';
    const originalBook = localStorage.getItem('origami-address-book');
    const importBtn = document.querySelector('[data-testid="origami-contacts:import-sent"]');
    out.contactsImportButton = !!importBtn;
    {
      const panelEl = document.querySelector('[data-testid="origami-contacts-panel"]');
      const heading = panelEl && panelEl.querySelector('h2');
      const searchInput = panelEl && panelEl.querySelector('input[placeholder="Search contacts"]');
      const firstContact = panelEl && panelEl.querySelector('[data-testid^="origami-contacts:contact:"]');
      const hb = heading && heading.getBoundingClientRect();
      const sb = searchInput && searchInput.getBoundingClientRect();
      const ib = importBtn && importBtn.getBoundingClientRect();
      const cb = firstContact && firstContact.getBoundingClientRect();
      out.contactsMainLayoutOk = !!(
        hb &&
        sb &&
        ib &&
        cb &&
        hb.bottom <= sb.top + 1 &&
        sb.bottom <= ib.top + 1 &&
        ib.bottom <= cb.top + 1 &&
        cb.height > 20
      );
      out.contactsMainRects = [hb, sb, ib, cb].map((b) =>
        b ? { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) } : null
      );
    }
    if (importBtn) {
      importBtn.click();
      await sleep(900);
      out.contactsImportSearchFound = !!document.querySelector('[data-testid="origami-contacts:import-search"]');
      const checks = [...document.querySelectorAll('[data-testid^="origami-contacts:import-check:"]')];
      const firstEnabled = checks.find((el) => !el.disabled);
      out.contactsImportRowCount = checks.length;
      out.contactsImportSelectableCount = checks.filter((el) => !el.disabled).length;
      const panelEl = document.querySelector('[data-testid="origami-contacts-panel"]');
      const panelBox = panelEl && panelEl.getBoundingClientRect();
      const visibleRows = [...document.querySelectorAll('[data-testid^="origami-contacts:import-row:"]')].filter(
        (el) => {
          const b = el.getBoundingClientRect();
          return (
            b.width > 0 &&
            b.height > 0 &&
            (!panelBox || (b.left >= panelBox.left - 1 && b.right <= panelBox.right + 1))
          );
        }
      );
      out.contactsImportVisibleRowCount = visibleRows.length;
      out.contactsImportFirstRowVisible = visibleRows.length > 0;
      {
        const resultsEl = document.querySelector('[data-testid="origami-contacts:import-results"]');
        const h2 = panelEl && panelEl.querySelector('h2');
        const desc = panelEl && panelEl.querySelector('p');
        const searchEl = document.querySelector('[data-testid="origami-contacts:import-search"]');
        const selectRow = resultsEl && resultsEl.previousElementSibling;
        const footer = panelEl && panelEl.lastElementChild;
        const seq = [h2, desc, searchEl, selectRow, resultsEl, footer]
          .filter(Boolean)
          .map((el) => el.getBoundingClientRect());
        out.contactsImportLayoutOk =
          seq.length === 6 &&
          seq.every((b, i) => i === 0 || seq[i - 1].bottom <= b.top + 1) &&
          seq[4].height > 100;
        out.contactsImportRects = seq.map((b) => ({
          top: Math.round(b.top),
          bottom: Math.round(b.bottom),
          h: Math.round(b.height),
        }));
      }
      if (firstEnabled) {
        const addr = (firstEnabled.getAttribute('data-testid') || '').replace(
          'origami-contacts:import-check:',
          ''
        );
        out.contactsImportAddr = addr;
        firstEnabled.click();
        await sleep(300);
        const confirm = document.querySelector('[data-testid="origami-contacts:import-confirm"]');
        out.contactsImportConfirmFound = !!confirm;
        out.contactsImportConfirmEnabled = !!(confirm && !confirm.disabled);
        if (confirm) {
          confirm.click();
          await sleep(700);
          const saved = JSON.parse(localStorage.getItem('origami-address-book') || '[]');
          out.contactsImportSaved = Array.isArray(saved) && saved.some((c) => c.addr === addr);
          out.contactsImportNotice = (document.querySelector('[data-testid="origami-contacts:import-notice"]') || {})
            .textContent
            ? document.querySelector('[data-testid="origami-contacts:import-notice"]').textContent.trim()
            : null;
          if (originalBook === null) localStorage.removeItem('origami-address-book');
          else localStorage.setItem('origami-address-book', originalBook);
        }
      }
      await sleep(300);
    }
  }
  clickTestId('contacts-drawer-app-button:contacts-icon');
  await sleep(800);
  {
    const calButton = document.querySelector('[data-testid="calendar-drawer-app-button:calendar-icon"]');
    if (calButton) {
      calButton.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      calButton.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(700);
      const tooltip = document.querySelector('[role="tooltip"]');
      out.calendarTooltipText = tooltip ? (tooltip.textContent || '').trim() : null;
    }
  }
  out.panelButtons.calendar = clickTestId('calendar-drawer-app-button:calendar-icon');
  await sleep(2500); shot('panel-calendar');
  {
    const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args ?? {});
    const getJson = (url) => fetch(url).then((r) => r.json()).catch(() => ({}));
    const da = document.querySelector('aside.drawer-app');
    out.calendarText = da ? (da.innerText || '').slice(0, 500) : '';
    out.calendarAllCardFound = !!document.querySelector('[data-testid="origami-calendar:card:all"]');
    const accounts = await invoke('list_accounts').catch(() => []);
    out.calendarAccountCards = accounts.map(
      (a) => !!document.querySelector('[data-testid="origami-calendar:card:' + a.email + '"]'),
    );
    const now = new Date();
    const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const pad = (n) => String(n).padStart(2, '0');
    const yKey = y.getFullYear() + '-' + pad(y.getMonth() + 1) + '-' + pad(y.getDate());
    out.calendarYesterdayKey = yKey;
    const dayBtn = document.querySelector('[data-testid="origami-calendar:day:' + yKey + '"]');
    out.calendarDayFound = !!dayBtn;
    if (dayBtn) {
      dayBtn.click();
      await sleep(1600);
      const allCountEl = document.querySelector('[data-testid="origami-calendar:count:all"]');
      const allCount = allCountEl ? Number((allCountEl.textContent || '').trim()) : null;
      const accountCounts = accounts.map((a) => {
        const el = document.querySelector('[data-testid="origami-calendar:count:' + a.email + '"]');
        return { email: a.email, dbId: a.dbId, count: el ? Number((el.textContent || '').trim()) : null };
      });
      out.calendarYesterdayAll = allCount;
      out.calendarYesterdayAccounts = accountCounts;
      out.calendarYesterdaySum =
        allCount === null ? null : accountCounts.reduce((sum, row) => sum + (row.count ?? 0), 0);
      const allCard = document.querySelector('[data-testid="origami-calendar:card:all"]');
      if (allCard) {
        allCard.click();
        await sleep(1600);
        const filtered = await getJson('/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0');
        out.calendarFilteredTotal = filtered.Total ?? null;
        out.calendarFilteredCount = (filtered.Conversations || []).length;
        out.calendarAllCardPressed = allCard.getAttribute('aria-pressed');
        allCard.click();
        await sleep(1400);
        const cleared = await getJson('/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0');
        out.calendarClearedTotal = cleared.Total ?? null;
      }
      const target = accountCounts.find((row) => (row.count ?? 0) > 0);
      out.calendarAccountTarget = target ? target.email : null;
      if (target) {
        const card = document.querySelector('[data-testid="origami-calendar:card:' + target.email + '"]');
        if (card) {
          card.click();
          await sleep(1600);
          const filtered = await getJson('/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0');
          out.calendarAccountFilteredTotal = filtered.Total ?? null;
          out.calendarAccountExpected = target.count;
          card.click();
          await sleep(1400);
          const cleared = await getJson('/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0');
          out.calendarAccountClearedTotal = cleared.Total ?? null;
        }
      }
    }
    // Today button + click-drag date range selection.
    {
      const todayBtn = document.querySelector('[data-testid="origami-calendar:today"]');
      out.calendarTodayButtonFound = !!todayBtn;
      if (todayBtn) {
        todayBtn.click();
        await sleep(1200);
        const todayKey =
          now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
        const todayCell = document.querySelector('[data-testid="origami-calendar:day:' + todayKey + '"]');
        out.calendarTodaySelected = todayCell && todayCell.getAttribute('data-in-range') === 'true';
        const startDay = now.getDate() - 3 > 0 ? now.getDate() - 3 : 1;
        const endDay = now.getDate() - 2 > 0 ? now.getDate() - 2 : 1;
        if (endDay > startDay) {
          const startKey =
            now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(startDay);
          const endKey =
            now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(endDay);
          const startCell = document.querySelector('[data-testid="origami-calendar:day:' + startKey + '"]');
          const endCell = document.querySelector('[data-testid="origami-calendar:day:' + endKey + '"]');
          out.calendarRangeCellsFound = !!(startCell && endCell);
          if (startCell && endCell) {
            startCell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
            endCell.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
            endCell.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
            window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
            await sleep(900);
            const rangeKeys = [];
            for (let d = startDay; d <= endDay; d++) {
              rangeKeys.push(now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(d));
            }
            out.calendarRangeHighlighted = rangeKeys.every((key) => {
              const cell = document.querySelector('[data-testid="origami-calendar:day:' + key + '"]');
              return cell && cell.getAttribute('data-in-range') === 'true';
            });
            const allCard = document.querySelector('[data-testid="origami-calendar:card:all"]');
            if (allCard) {
              allCard.click();
              await sleep(1500);
              const filtered = await getJson('/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0');
              out.calendarRangeFilteredTotal = filtered.Total ?? null;
              const begin = Math.floor(new Date(now.getFullYear(), now.getMonth(), startDay).getTime() / 1000);
              const end = Math.floor(new Date(now.getFullYear(), now.getMonth(), endDay + 1).getTime() / 1000);
              const rows = await invoke('mail_date_counts', { begin, end }).catch(() => []);
              out.calendarRangeExpected = Array.isArray(rows)
                ? rows.reduce((sum, row) => sum + (Number(row.count) || 0), 0)
                : null;
              allCard.click();
              await sleep(1200);
            }
          }
        }
      }
    }
    const closeBtn = [...document.querySelectorAll('aside.drawer-app button')].find((b) =>
      (b.getAttribute('aria-label') || '').includes('Close calendar')
    );
    out.calendarCloseFound = !!closeBtn;
    if (closeBtn) closeBtn.click();
  }
  await sleep(800);
  // List pagination / unread / anchor probes.
  {
    const getJson = (url) => fetch(url).then((r) => r.json()).catch(() => ({}));
    const p0 = await getJson('/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0');
    const p1 = await getJson('/api/mail/v4/conversations?Page=1&PageSize=50&Limit=50&LabelID=0');
    const c0 = p0.Conversations || [];
    const c1 = p1.Conversations || [];
    out.listPage0Count = c0.length;
    out.listPage0Total = p0.Total ?? null;
    out.listPage1Count = c1.length;
    out.listPagesDistinct = !!c0[0] && !!c1[0] && c0[0].ID !== c1[0].ID;
    const last0 = c0.length ? c0[c0.length - 1].ID : '';
    const anchor = last0
      ? await getJson('/api/mail/v4/conversations?LabelID=0&Limit=50&AnchorID=' + encodeURIComponent(last0))
      : {};
    const ca = anchor.Conversations || [];
    out.listAnchorCount = ca.length;
    out.listAnchorDistinctFromPage0 =
      !!ca[0] && !c0.some((conversation) => conversation.ID === ca[0].ID);
    const unread = await getJson('/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0&Unread=1');
    out.listUnreadCount = (unread.Conversations || []).length;
    out.listUnreadTotal = unread.Total ?? null;
    const files0 = await getJson('/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0&Attachments=1');
    const files1 = await getJson('/api/mail/v4/conversations?Page=1&PageSize=50&Limit=50&LabelID=0&Attachments=1');
    const f0 = files0.Conversations || [];
    const f1 = files1.Conversations || [];
    out.listFilesPage0Count = f0.length;
    out.listFilesPage1Count = f1.length;
    out.listFilesDistinct = !!f0[0] && !!f1[0] && f0[0].ID !== f1[0].ID;
    out.listFilesTotal = files0.Total ?? null;
    out.listFilesAllHaveAttachments = f0.every((c) => (c.NumAttachments || 0) > 0 || (c.ContextNumAttachments || 0) > 0);
  }
  // Message detail with U+2028/U+2029 in HTML must not split the sidecar
  // JSON line (Node readline used to hang on those characters).
  {
    const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args ?? {});
    const results = await invoke('search_page', {
      query: 'Final hours to unlock an extra 5% off',
      page: 1,
      pageSize: 5,
    }).catch(() => []);
    const env = Array.isArray(results)
      ? results.find((e) => JSON.stringify(e.from || []).toLowerCase().includes('dischem')) || results[0]
      : null;
    const source = env && env.sources && env.sources[0];
    if (source) {
      const result = await Promise.race([
        invoke('get_message_any', {
          sources: [{ mailboxId: source.mailboxId, serverUid: source.serverUid }],
        })
          .then((dto) => ({
            ok: !!dto,
            htmlLength: dto && dto.html ? dto.html.length : 0,
            hasExpectedText: !!(dto && dto.html && dto.html.includes('With cupboards all bare')),
          }))
          .catch((error) => ({ error: String(error) })),
        sleep(15000).then(() => 'timeout'),
      ]);
      out.messageLineSeparatorRead = result;
    } else {
      out.messageLineSeparatorRead = 'no-envelope';
    }
  }
  // Security Center probes: opened-message stats, local proxy classification,
  // and the remote-content toggle.
  {
    const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args ?? {});
    const accounts = await invoke('list_accounts').catch(() => []);
    const testAccount = accounts[0];
    const before = await invoke('security_stats').catch(() => []);
    const baseRow =
      before.find((r) => r.accountDbId === testAccount.dbId) || {
        trackersBlocked: 0,
        linksCleaned: 0,
        messagesOpened: 0,
      };
    const html =
      '<img src="https://abc.list-manage.com/track/open.php?u=e2e" width="1" height="1">' +
      '<img src="https://abc.list-manage.com/track/open.php?u=e2e2" width="1" height="1">' +
      '<a href="https://example.com/a?utm_source=e2e&fbclid=e2e">x</a>';
    const rec = await invoke('record_message_security', {
      accountDbId: testAccount.dbId,
      messageId: 'e2e-security-stats',
      html,
    }).catch(() => null);
    out.securityRecord = rec;
    const dryTracker = await fetch(
      '/api/core/v4/images?Url=' +
        encodeURIComponent('https://abc.list-manage.com/track/open.php?u=e2e') +
        '&DryRun=1',
    );
    out.proxyTrackerHeader = dryTracker.headers.get('x-pm-tracker-provider');
    out.proxyTrackerStatus = dryTracker.status;
    const dryNormal = await fetch(
      '/api/core/v4/images?Url=' + encodeURIComponent('https://cdn.example.com/e2e.jpg') + '&DryRun=1',
    );
    out.proxyNormalHeader = dryNormal.headers.get('x-pm-tracker-provider');
    out.proxyTrackerPixel = await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve({ error: true });
      img.src =
        '/api/core/v4/images?Url=' +
        encodeURIComponent('https://abc.list-manage.com/track/open.php?u=e2e-pixel');
      setTimeout(() => resolve({ timeout: true }), 6000);
    });
    out.proxyRemoteImage = await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve({ error: true });
      img.src =
        '/api/core/v4/images?Url=' +
        encodeURIComponent('https://i.udemycdn.com/course/200_H/5170404_d282_12.jpg');
      setTimeout(() => resolve({ timeout: true }), 10000);
    });

    const settingsBefore = await fetch('/api/mail/v4/settings')
      .then((r) => r.json())
      .catch(() => ({}));
    out.securityOriginalHide = settingsBefore?.MailSettings?.HideRemoteImages ?? null;
    out.securityBefore = baseRow;
    out.panelButtons.security = clickTestId('security-center-drawer-app-button:security-center-icon');
    await sleep(2200);
    shot('panel-security');
    const da = document.querySelector('aside.drawer-app');
    const stext = da ? da.innerText || '' : '';
    out.securityText = stext.slice(0, 500);
    out.securityHasTitle = stext.includes('Security Center');
    out.securityHasSummary =
      stext.includes('Trackers blocked') &&
      stext.includes('Links cleaned') &&
      stext.includes('Load remote content');
    const trackerTotalEl = document.querySelector('[data-testid="origami-security:trackers-total"]');
    out.securityTrackerTotal = trackerTotalEl ? Number((trackerTotalEl.textContent || '').trim()) : null;
    const linkTotalEl = document.querySelector('[data-testid="origami-security:links-total"]');
    out.securityLinkTotal = linkTotalEl ? Number((linkTotalEl.textContent || '').trim()) : null;
    const accountTrackersEl = document.querySelector(
      '[data-testid="origami-security:account:' + testAccount.email + ':trackers"]',
    );
    out.securityAccountTrackers = accountTrackersEl ? Number((accountTrackersEl.textContent || '').trim()) : null;
    const accountLinksEl = document.querySelector(
      '[data-testid="origami-security:account:' + testAccount.email + ':links"]',
    );
    out.securityAccountLinks = accountLinksEl ? Number((accountLinksEl.textContent || '').trim()) : null;
    out.securityAccountCard = !!document.querySelector(
      '[data-testid="origami-security:account:' + testAccount.email + '"]',
    );
    out.securityExpectedTrackers = baseRow.trackersBlocked + 2;
    out.securityExpectedLinks = baseRow.linksCleaned + 1;
    const toggle = document.querySelector('[data-testid="origami-security:remote-content-toggle"]');
    out.securityToggleFound = !!toggle;
    out.securityToggleChecked = toggle ? toggle.checked : null;
    if (toggle) {
      toggle.click();
      await sleep(1500);
      const after = await fetch('/api/mail/v4/settings')
        .then((r) => r.json())
        .catch(() => ({}));
      out.securityToggleAfterHide = after?.MailSettings?.HideRemoteImages ?? null;
      const toggle2 = document.querySelector('[data-testid="origami-security:remote-content-toggle"]');
      if (toggle2) {
        toggle2.click();
        await sleep(1500);
      }
      const restored = await fetch('/api/mail/v4/settings')
        .then((r) => r.json())
        .catch(() => ({}));
      out.securityToggleRestoredHide = restored?.MailSettings?.HideRemoteImages ?? null;
    }
    await invoke('delete_message_security', {
      accountDbId: testAccount.dbId,
      messageId: 'e2e-security-stats',
    }).catch(() => {});
    const afterCleanup = await invoke('security_stats').catch(() => []);
    const cleanedRow = afterCleanup.find((r) => r.accountDbId === testAccount.dbId) || {};
    out.securityCleanupMatchesBase =
      (cleanedRow.trackersBlocked ?? 0) === baseRow.trackersBlocked &&
      (cleanedRow.linksCleaned ?? 0) === baseRow.linksCleaned &&
      (cleanedRow.messagesOpened ?? 0) === baseRow.messagesOpened;
    clickTestId('security-center-drawer-app-button:security-center-icon');
    await sleep(900);
  }
  out.settingsGear = clickTestId('settings-drawer-app-button:settings-icon');
  await sleep(2500); shot('settings-panel');
  {
    const da = document.querySelector('aside.drawer-app');
    out.settingsText = da ? (da.innerText || '').slice(0, 400) : '';
    out.settingsHasManageAccounts =
      !!da && (da.innerText || '').includes('Manage accounts');
  }
  // Section inset probe: bottom padding of each drawer card vs its last child.
  {
    const secs = [...document.querySelectorAll('aside.drawer-app .drawerAppSection')];
    out.sectionInsets = secs.map((s) => {
      const r = s.getBoundingClientRect();
      const last = s.lastElementChild;
      const lr = last && last.getBoundingClientRect();
      return {
        padB: getComputedStyle(s).paddingBottom,
        insetB: lr ? Math.round(r.bottom - lr.bottom) : null,
        text: (s.innerText || '').slice(0, 28).split(String.fromCharCode(10)).join(' '),
      };
    });
  }
  // Settings storage limit + Labels section CRUD probe.
  {
    const input = document.querySelector('[data-testid="origami-storage-limit"]');
    out.storageLimitInputFound = !!input;
    out.storageLimitValue = input ? input.value : null;
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      input.focus();
      setter.call(input, '5');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await sleep(1500);
      out.storageLimitStored = localStorage.getItem('origami-pref-storage-limit-gb');
      const infos = document.querySelector('.app-infos');
      out.storageMeterAfterLimit = infos
        ? (infos.innerText || '').split(String.fromCharCode(10)).join(' ')
        : null;
      out.storageMeterUpdated =
        !!infos && ((infos.innerText || '').includes('5.00 GB') || (infos.innerText || '').includes('5 GB'));
      const input2 = document.querySelector('[data-testid="origami-storage-limit"]');
      if (input2) {
        input2.focus();
        setter.call(input2, '10');
        input2.dispatchEvent(new Event('input', { bubbles: true }));
        input2.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        await sleep(1500);
      }
      out.storageLimitRestored = localStorage.getItem('origami-pref-storage-limit-gb');
    }
    out.settingsFolderLinkFound = !!document.querySelector('[data-testid="origami-open-folders-labels"]');
  }
  // Theme Day/Night probe (Task 3): sync off, night=midnight → styles,
  // night=proton-carbon → carbon styles, draft survives a theme flip.
  {
    const prevTheme = localStorage.getItem('origami-theme');
    const prevNight = localStorage.getItem('origami-pref-theme-night');
    const prevSync = localStorage.getItem('origami-pref-theme-sync');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    const setSelect = async (sel, v) => {
      setter.call(sel, v);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(1300);
    };
    const dayWrap = document.querySelector('[data-testid="origami-theme-day-select"]');
    const nightWrap = document.querySelector('[data-testid="origami-theme-night-select"]');
    const syncToggle = document.querySelector('[data-testid="origami-theme-sync-toggle"]');
    out.themeDayNightFound = {
      day: !!dayWrap || !!document.querySelector('[data-testid="origami-theme-card-paper"]'),
      night: !!nightWrap || !!document.querySelector('[data-testid="origami-theme-card-proton-carbon"]'),
      sync: !!syncToggle,
    };
    out.themeSelectFound = !!dayWrap;
    out.mediaDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    if (syncToggle && localStorage.getItem('origami-pref-theme-sync') === 'true') syncToggle.click();
    await sleep(500);
    const pickTheme = async (wrap, value) => {
      const btn = wrap && wrap.querySelector('button');
      btn && btn.click();
      await sleep(1000);
      const opt = document.querySelector('[data-testid="origami-theme-option-' + value + '"]');
      opt && opt.click();
      await sleep(1300);
      return !!opt;
    };
    const cs = (sel) => {
      const el = document.querySelector(sel);
      return el ? getComputedStyle(el).backgroundColor : null;
    };
    {
      const pickCard = async (value) => {
        const card = document.querySelector('[data-testid="origami-theme-card-' + value + '"]');
        card && card.click();
        await sleep(1500);
        return !!card;
      };
      out.manualGridFound = !!document.querySelector('[data-testid="origami-theme-card-proton-carbon"]');
      out.nightOptionMidnight = await pickCard('midnight');
      shot('settings-midnight');
      const logoFill = (sel) => {
        const el = document.querySelector(sel === 'polygon' ? '.logo svg polygon' : '.logo ' + sel);
        return el ? getComputedStyle(el).fill : null;
      };
      out.midnightStyles = {
        body: getComputedStyle(document.body).backgroundColor,
        mainArea: cs('.main-area-content'),
        sidebar: cs('aside.sidebar'),
        uiStandard: cs('.ui-standard'),
        varBgNorm: getComputedStyle(document.documentElement).getPropertyValue('--background-norm').trim(),
        varEmailList: getComputedStyle(document.documentElement).getPropertyValue('--email-list-background-color').trim(),
        logoBirdFill: logoFill('polygon'),
        logoTextFill: logoFill('text'),
        logoVarPrimary: getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
      };
      out.nightOptionCarbon = await pickCard('proton-carbon');
      await sleep(3000);
      shot('settings-carbon');
      out.carbonStyles = {
        body: getComputedStyle(document.body).backgroundColor,
        varBgNorm: getComputedStyle(document.documentElement).getPropertyValue('--background-norm').trim(),
        varPrimary: getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
        varEmailUnread: getComputedStyle(document.documentElement).getPropertyValue('--email-item-unread-background-color').trim(),
        varEmailList: getComputedStyle(document.documentElement).getPropertyValue('--email-list-background-color').trim(),
        logoBirdFill: logoFill('polygon'),
        logoTextFill: logoFill('text'),
        logoVarPrimary: getComputedStyle(document.documentElement).getPropertyValue('--primary').trim(),
      };
      const rowEl = [...document.querySelectorAll('li, div')].find((el) => {
        const r = el.getBoundingClientRect();
        return (el.textContent || '').includes('Steam Team') && r.height > 30 && r.height < 130 && r.width > 150;
      });
      out.carbonStyles.rowBg = rowEl ? getComputedStyle(rowEl).backgroundColor : null;
      const rowItem = document.querySelector('.item-container.unread') || document.querySelector('.item-container');
      const wrapEl = document.querySelector('.ui-standard');
      out.carbonStyles.rowItemBg = rowItem ? getComputedStyle(rowItem).backgroundColor : null;
      out.carbonStyles.rowVarNorm = rowItem
        ? getComputedStyle(rowItem).getPropertyValue('--background-norm').trim()
        : null;
      out.carbonStyles.wrapInlineBgNorm = wrapEl ? wrapEl.style.getPropertyValue('--background-norm') : null;
      out.carbonStyles.wrapInlinePrio = wrapEl ? wrapEl.style.getPropertyPriority('--background-norm') : null;
      const surf = (sel) => {
        const el = document.querySelector(sel);
        return el ? { cls: el.className.toString().slice(0, 50), bg: getComputedStyle(el).backgroundColor } : null;
      };
      out.carbonStyles.surfaces = {
        sidebar: surf('aside.sidebar'),
        mainArea: surf('.main-area-content'),
        main: surf('.main.ui-standard'),
        contentContainer: surf('.content-container'),
        header: surf('header'),
        listParent: rowItem && rowItem.parentElement ? getComputedStyle(rowItem.parentElement).backgroundColor : null,
        body: getComputedStyle(document.body).backgroundColor,
        varSidebar: getComputedStyle(document.documentElement).getPropertyValue('--sidebar-background-color').trim(),
        varCanvas: getComputedStyle(document.documentElement).getPropertyValue('--canvas-background').trim(),
        varMsgView: getComputedStyle(document.documentElement).getPropertyValue('--email-message-view-background-color').trim(),
        varLowered: getComputedStyle(document.documentElement).getPropertyValue('--background-lowered').trim(),
      };
      const emptyEl = [...document.querySelectorAll('div')].find((el) =>
        (el.textContent || '').includes('conversations stored in this folder') ||
        (el.textContent || '').includes('You have'),
      );
      let slab = emptyEl;
      while (slab && getComputedStyle(slab).backgroundColor === 'rgba(0, 0, 0, 0)') slab = slab.parentElement;
      out.carbonStyles.emptyStateSlab = slab
        ? { cls: slab.className.toString().slice(0, 70), bg: getComputedStyle(slab).backgroundColor }
        : null;
      out.nightSlotStored = localStorage.getItem('origami-pref-theme-night');
    }
    // Draft survival: open composer, type, flip theme via the dev hook.
    const nmBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'New message');
    nmBtn && nmBtn.click();
    await sleep(2500);
    const comp = document.querySelector('.composer');
    const subj = comp && [...comp.querySelectorAll('input')].find((i) => (i.placeholder || '').toLowerCase().includes('subject'));
    subj && subj.focus();
    document.execCommand('insertText', false, 'E2E test subject');
    const iframe = document.querySelector('iframe[data-testid="rooster-iframe"]');
    const idoc = iframe && iframe.contentDocument;
    const ed = idoc && (idoc.querySelector('[contenteditable]') || idoc.body);
    if (ed) {
      ed.focus();
      try {
        const sel = idoc.getSelection();
        const range = idoc.createRange();
        range.setStart(ed, 0);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (e) {}
      idoc.execCommand('insertText', false, 'Survive theme flip');
    }
    await sleep(1000);
    const hook = window.__origamiApplyTheme;
    out.themeFlipHook = typeof hook === 'function';
    if (hook) hook('proton-carbon');
    await sleep(1200);
    const ed2 = idoc && (idoc.querySelector('[contenteditable]') || idoc.body);
    out.draftSurvivesFlip = !!(ed2 && (ed2.textContent || '').includes('Survive theme flip'));
    // Restore previous theme + slots.
    if (prevSync !== null) localStorage.setItem('origami-pref-theme-sync', prevSync);
    if (prevNight !== null) localStorage.setItem('origami-pref-theme-night', prevNight);
    if (prevTheme && hook) hook(prevTheme);
    await sleep(800);
  }
  // Prefs round-trip probe: PUT mail settings, GET merges them back.
  {
    const put = await fetch('/api/mail/v4/settings/mail', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Shortcuts: 0 }),
    }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
    const after = await fetch('/api/mail/v4/settings/mail').then((r) => r.json()).catch((e) => ({ error: String(e) }));
    out.prefsPutCode = put && put.Code;
    out.prefsShortcutsAfterPut = after && after.MailSettings && after.MailSettings.Shortcuts;
    out.prefsDraftMimeIntact = !!(after && after.MailSettings && after.MailSettings.DraftMIMEType === 'text/html');
    await fetch('/api/mail/v4/settings/mail', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Shortcuts: 1 }),
    }).catch(() => {});
  }
  // Quick-settings structure probe (Task 2).
  out.settingsHasLayout = (out.settingsText || '').includes('Layout');
  out.settingsHasDensity = (out.settingsText || '').includes('Density');
  out.settingsHasComposer = (out.settingsText || '').includes('Composer');
  out.settingsHasAllSettingsBtn = (out.settingsText || '').includes('All settings');
  out.settingsHasAppsBtn = (out.settingsText || '').includes('Get the Proton Mail apps');
  // Density effect probe (Task 4): drive Proton's density SelectTwo and
  // observe the body class DensityInjector applies.
  {
    const bodyCls = () =>
      document.body.classList.contains('is-compact')
        ? 'compact'
        : document.body.classList.contains('is-comfortable')
          ? 'comfortable'
          : null;
    const densBtn = document.querySelector('[data-testid="mail-quick-settings:mailbox-density-select"]');
    out.densitySelectFound = !!densBtn;
    out.densityBefore = { cls: bodyCls() };
    if (densBtn) {
      const pickDensity = async (text) => {
        densBtn.click();
        await sleep(1200);
        const opt = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === text);
        opt && opt.click();
        await sleep(2200);
        return !!opt;
      };
      const target = bodyCls() === 'compact' ? 'Comfortable' : 'Compact';
      out.densityOptionFound = await pickDensity(target);
      out.densityAfter = { cls: bodyCls() };
      await pickDensity(target === 'Compact' ? 'Comfortable' : 'Compact');
    }
  }
  // Folder CRUD probe (Task 10) via adapter label routes.
  {
    const created = await fetch('/api/core/v4/labels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Name: 'E2E Folder', Color: '#888888', Type: 3 }),
    }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
    const labelId = created && created.Label && created.Label.ID;
    out.folderCreatedId = labelId || null;
    const list1 = await fetch('/api/core/v4/labels?Type=3').then((r) => r.json()).catch(() => ({}));
    out.folderListed = ((list1.Labels) || []).some((l) => l.Name === 'E2E Folder');
    if (labelId) {
      const dup = await fetch('/api/core/v4/labels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ Name: 'E2E Folder', Color: '#888888', Type: 3 }),
      }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
      out.folderDuplicateRejected = !!(dup && dup.Code && dup.Code !== 1000);
      await fetch('/api/core/v4/labels/' + encodeURIComponent(labelId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ Name: 'E2E Folder 2', Color: '#888888' }),
      }).catch(() => {});
      const list2 = await fetch('/api/core/v4/labels?Type=3').then((r) => r.json()).catch(() => ({}));
      out.folderRenamed = ((list2.Labels) || []).some((l) => l.Name === 'E2E Folder 2');
      await fetch('/api/core/v4/labels/' + encodeURIComponent(labelId), { method: 'DELETE' }).catch(() => {});
      const list3 = await fetch('/api/core/v4/labels?Type=3').then((r) => r.json()).catch(() => ({}));
      out.folderDeleted = !((list3.Labels) || []).some((l) => l.Name === 'E2E Folder 2');
    }
    const daFull = document.querySelector('aside.drawer-app');
    const fullText = daFull ? daFull.innerText || '' : '';
    out.settingsHasFolders = fullText.includes('Folders');
    out.settingsHasFilters = fullText.includes('Filters');
  }
  // Filters probe (Task 11): Run now button in settings, click it.
  {
    const runBtn = [...document.querySelectorAll('aside.drawer-app button')].find(
      (b) => (b.textContent || '').trim() === 'Run now',
    );
    out.filtersRunFound = !!runBtn;
    if (runBtn) {
      runBtn.click();
      await sleep(2500);
      const da = document.querySelector('aside.drawer-app');
      out.filtersRunResult = !!da && (da.innerText || '').includes('Applied to');
    }
  }
  // Close the settings drawer before testing the header profile picker.
  clickTestId('settings-drawer-app-button:settings-icon');
  await sleep(1800);
  out.settingsClosedBeforeProfile = !document.querySelector('aside.drawer-app');
  // Folder/label gear icons open the full-page Folders and labels settings;
  // "+" opens the create modal directly (no Proton free-plan upsell spinner).
  {
    const closeDrawer = async () => {
      if (document.querySelector('aside.drawer-app')) {
        const sb = document.querySelector('[data-testid="settings-drawer-app-button:settings-icon"]');
        sb && sb.click();
        await sleep(1900);
      }
    };
    await closeDrawer();
    const setNative = (el, value) => {
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const folderGear = document.querySelector('[data-testid="navigation-link:folders-settings"]');
    out.folderGearFound = !!folderGear;
    if (folderGear) {
      folderGear.click();
      await sleep(1800);
      const page = document.querySelector('[data-testid="origami-folders-labels-page"]');
      out.folderGearOpenedPage = !!page;
      out.folderGearOpenedSettingsDrawer = !!document.querySelector('aside.drawer-app');
      const ptext = page ? page.innerText || '' : '';
      out.foldersPageHasTitle = ptext.includes('Folders and labels');
      out.foldersPageHasFoldersSection = ptext.includes('Folders are where your messages are stored');
      out.foldersPageHasLabelsSection = ptext.includes('Labels are tags that make your messages easier');
      out.foldersPageHasAddFolder = ptext.includes('Add folder');
      out.foldersPageHasAddLabel = ptext.includes('Add label');
      out.foldersPageHasProtonUpsell = /Get more folders|Get more labels|Upgrade plan|Refer a friend/i.test(ptext);
      out.foldersPageNavAccounts = !!page && !!page.querySelector('[data-testid="origami-folders:nav-accounts"]');
      if (page) {
        const r = page.getBoundingClientRect();
        out.foldersPageRect = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      }
      shot('folders-labels-page');
      await sleep(1600);
      const addFolderBtn = page && [...page.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Add folder');
      out.foldersPageAddFolderBtn = !!addFolderBtn;
      if (addFolderBtn) {
        addFolderBtn.click();
        await sleep(1000);
        const modal = document.querySelector('[data-testid="label-modal"]');
        const nameInput = document.querySelector('[data-testid="label/folder-modal:name"]');
        out.folderModalOpened = !!modal && !!nameInput;
        out.folderModalTitle = modal
          ? (modal.innerText || '').split(String.fromCharCode(10)).join(' ').slice(0, 80)
          : null;
        out.folderUpsellShown =
          !!document.querySelector('[data-testid="upsell-modal"]') ||
          (document.body.innerText || '').includes('Upgrade to create more folders');
        if (nameInput) {
          setNative(nameInput, 'E2E Page Folder');
          await sleep(300);
          const save = document.querySelector('[data-testid="label-modal:save"]');
          out.folderSaveFound = !!save;
          save && save.click();
          for (let w = 0; w < 40 && document.querySelector('[data-testid="label-modal"]'); w++) await sleep(300);
          shot('page-folder-created');
          await sleep(1200);
          const list = await fetch('/api/core/v4/labels?Type=3').then((r) => r.json()).catch(() => ({}));
          const created = ((list.Labels) || []).find((l) => l.Name === 'E2E Page Folder');
          out.folderCreatedViaUi = !!created;
          out.folderUiModalClosed = !document.querySelector('[data-testid="label-modal"]');
          const page2 = document.querySelector('[data-testid="origami-folders-labels-page"]');
          out.folderShownInPage = !!page2 && (page2.innerText || '').includes('E2E Page Folder');
          out.folderShownInSidebar = (document.body.innerText || '').includes('E2E Page Folder');
          if (created) {
            await fetch('/api/core/v4/labels/' + encodeURIComponent(created.ID), { method: 'DELETE' }).catch(() => {});
            await sleep(500);
          }
        }
      }
      const addLabelBtn = page && [...page.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Add label');
      out.foldersPageAddLabelBtn = !!addLabelBtn;
      if (addLabelBtn) {
        addLabelBtn.click();
        await sleep(1000);
        const modal = document.querySelector('[data-testid="label-modal"]');
        const nameInput = document.querySelector('[data-testid="label/folder-modal:name"]');
        out.labelModalOpened = !!modal && !!nameInput;
        out.labelUpsellShown =
          !!document.querySelector('[data-testid="upsell-modal"]') ||
          (document.body.innerText || '').includes('Upgrade to create more labels');
        if (nameInput) {
          setNative(nameInput, 'E2E Page Label');
          await sleep(300);
          const save = document.querySelector('[data-testid="label-modal:save"]');
          save && save.click();
          for (let w = 0; w < 40 && document.querySelector('[data-testid="label-modal"]'); w++) await sleep(300);
          shot('page-label-created');
          await sleep(1200);
          const list = await fetch('/api/core/v4/labels?Type=1').then((r) => r.json()).catch(() => ({}));
          const created = ((list.Labels) || []).find((l) => l.Name === 'E2E Page Label');
          out.labelCreatedViaUi = !!created;
          out.labelUiModalClosed = !document.querySelector('[data-testid="label-modal"]');
          const page3 = document.querySelector('[data-testid="origami-folders-labels-page"]');
          out.labelShownInPage = !!page3 && (page3.innerText || '').includes('E2E Page Label');
          out.labelShownInSidebar = (document.body.innerText || '').includes('E2E Page Label');
          if (created) {
            await fetch('/api/core/v4/labels/' + encodeURIComponent(created.ID), { method: 'DELETE' }).catch(() => {});
            await sleep(500);
          }
        }
      }
      const closeBtn = page && page.querySelector('[data-testid="origami-folders:close"]');
      out.foldersPageCloseFound = !!closeBtn;
      closeBtn && closeBtn.click();
      await sleep(1100);
      out.foldersPageClosed = !document.querySelector('[data-testid="origami-folders-labels-page"]');
    }
    const labelGear = document.querySelector('[data-testid="navigation-link:labels-settings"]');
    out.labelGearFound = !!labelGear;
    if (labelGear) {
      labelGear.click();
      await sleep(1600);
      out.labelGearOpenedPage = !!document.querySelector('[data-testid="origami-folders-labels-page"]');
      const closeBtn2 = document.querySelector('[data-testid="origami-folders:close"]');
      closeBtn2 && closeBtn2.click();
      await sleep(1100);
    }
    out.gearPageClosed = !document.querySelector('[data-testid="origami-folders-labels-page"]');
    // Sidebar "+" buttons still open the create modal directly.
    const addFolder = document.querySelector('[data-testid="navigation-link:add-folder"]');
    out.addFolderBtnFound = !!addFolder;
    if (addFolder) {
      addFolder.click();
      await sleep(1000);
      const modal = document.querySelector('[data-testid="label-modal"]');
      const nameInput = document.querySelector('[data-testid="label/folder-modal:name"]');
      out.folderModalOpened = !!modal && !!nameInput;
      out.folderModalTitle = modal
        ? (modal.innerText || '').split(String.fromCharCode(10)).join(' ').slice(0, 80)
        : null;
      out.folderUpsellShown = !!document.querySelector('[data-testid="upsell-modal"]');
      if (nameInput) {
        setNative(nameInput, 'E2E UI Folder');
        await sleep(300);
        const save = document.querySelector('[data-testid="label-modal:save"]');
        out.folderSaveFound = !!save;
        save && save.click();
        for (let w = 0; w < 40 && document.querySelector('[data-testid="label-modal"]'); w++) await sleep(300);
        const list = await fetch('/api/core/v4/labels?Type=3').then((r) => r.json()).catch(() => ({}));
        const created = ((list.Labels) || []).find((l) => l.Name === 'E2E UI Folder');
        out.folderCreatedViaUi = out.folderCreatedViaUi || !!created;
        out.folderUiModalClosed = !document.querySelector('[data-testid="label-modal"]');
        if (created) {
          await fetch('/api/core/v4/labels/' + encodeURIComponent(created.ID), { method: 'DELETE' }).catch(() => {});
          await sleep(500);
        }
      }
    }
    const addLabel = document.querySelector('[data-testid="navigation-link:add-label"]');
    out.addLabelBtnFound = !!addLabel;
    if (addLabel) {
      addLabel.click();
      await sleep(1000);
      const modal = document.querySelector('[data-testid="label-modal"]');
      const nameInput = document.querySelector('[data-testid="label/folder-modal:name"]');
      out.labelModalOpened = out.labelModalOpened && !!modal && !!nameInput;
      out.labelUpsellShown = out.labelUpsellShown || !!document.querySelector('[data-testid="upsell-modal"]');
      if (nameInput) {
        setNative(nameInput, 'E2E UI Label');
        await sleep(300);
        const save = document.querySelector('[data-testid="label-modal:save"]');
        save && save.click();
        for (let w = 0; w < 40 && document.querySelector('[data-testid="label-modal"]'); w++) await sleep(300);
        const list = await fetch('/api/core/v4/labels?Type=1').then((r) => r.json()).catch(() => ({}));
        const created = ((list.Labels) || []).find((l) => l.Name === 'E2E UI Label');
        out.labelCreatedViaUi = out.labelCreatedViaUi || !!created;
        out.labelUiModalClosed = !document.querySelector('[data-testid="label-modal"]');
        if (created) {
          await fetch('/api/core/v4/labels/' + encodeURIComponent(created.ID), { method: 'DELETE' }).catch(() => {});
          await sleep(500);
        }
      }
    }
  }
  // Profile picker probe: Proton-style card, stripped of Proton items,
  // Add another account + Edit -> Accounts manager page.
  {
    const trigger = document.querySelector('[data-testid="origami-profile-trigger"]');
    out.profilePickerFound = !!trigger;
    if (trigger) {
      trigger.click();
      await sleep(900);
      shot('profile-picker');
      await sleep(1500);
      const dd = document.querySelector('[data-testid="origami-profile-dropdown"]');
      const text = dd ? dd.innerText || '' : '';
      const ddr = dd ? dd.getBoundingClientRect() : null;
      out.profileDropdownRect = ddr
        ? { x: Math.round(ddr.x), y: Math.round(ddr.y), w: Math.round(ddr.width), h: Math.round(ddr.height) }
        : null;
      out.profileDropdownDisplay = dd ? getComputedStyle(dd.closest('[data-testid="dropdown-button"]') || dd).display : null;
      out.profileDropdownFound = !!dd;
      out.profileHasAdd = text.includes('Add another account');
      out.profileHasEdit = text.includes('Edit');
      out.profileHasProtonStuff = /Proton shop|Refer a friend|Help and feedback|Sign out|SimpleLogin/i.test(text);
      out.profileText = text.slice(0, 200);
      {
        const wrap = document.querySelector('[data-testid="origami-profile:account-emails"]');
        const btns = wrap ? [...wrap.querySelectorAll('button')] : [];
        out.profileAccountEmails = btns.map((b) => (b.textContent || '').trim());
        out.profileHasAllAccountsText = text.includes('All accounts');
        out.profileHasAccountCountText = text.includes('3 accounts');
        const copyBtn = btns.find((b) => (b.getAttribute('data-testid') || '').includes('copy-email:'));
        out.profileCopyBtnFound = !!copyBtn;
        if (copyBtn) {
          const email = (copyBtn.getAttribute('data-testid') || '').split('copy-email:')[1];
          copyBtn.click();
          await sleep(700);
          out.profileCopyFeedback = (copyBtn.textContent || '').trim();
          const clip =
            window.__ORIGAMI_E2E__ && window.__ORIGAMI_E2E__.readClipboard
              ? await window.__ORIGAMI_E2E__.readClipboard().catch(() => null)
              : null;
          out.profileClipboard = clip;
          out.profileCopiedEmailMatch = clip === email;
          await sleep(1100);
        }
      }
      const editBtn = document.querySelector('[data-testid="origami-profile:edit"]');
      out.profileEditFound = !!editBtn;
      editBtn && editBtn.click();
      await sleep(1800);
    }
    const page = document.querySelector('[data-testid="origami-accounts-page"]');
    out.accountsPageOpened = !!page;
    if (page) {
      shot('accounts-page');
      const ptext = page.innerText || '';
      out.accountsPageHasSyncNow = ptext.includes('Sync now');
      out.accountsPageHasStats =
        ptext.includes('folders') && ptext.includes('messages') && ptext.includes('unread');
      out.accountsPageHasRemove = ptext.includes('Remove');
      out.accountsPageHasAddForm = !!page.querySelector('[data-testid="origami-accounts-add-form"]');
      out.accountsPageText = ptext.slice(0, 350);
      // Identity image probe inside the accounts page (all-accounts scope).
      const imgInput = page.querySelector('input[data-origami-identity-image="all"]');
      out.identityInputFound = !!imgInput;
      if (imgInput) {
        const pngB64 =
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
        const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], 'avatar.png', { type: 'image/png' }));
        imgInput.files = dt.files;
        imgInput.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(2500);
        const stored = localStorage.getItem('origami-pref-identity-image-all') || '';
        out.identityImageStored = stored.startsWith('"data:image/');
        const trigImg = document.querySelector('button[aria-label="Account"] img');
        out.identityTriggerShowsImage = !!trigImg;
        shot('identity-image');
        const removeBtn = page.querySelector('[aria-label="Remove all-accounts image"]');
        out.identityRemoveFound = !!removeBtn;
        removeBtn && removeBtn.click();
        await sleep(1200);
        out.identityImageRemoved = localStorage.getItem('origami-pref-identity-image-all') === null;
      }
      const closeBtn = page.querySelector('[data-testid="origami-accounts:close"]');
      out.accountsCloseFound = !!closeBtn;
      closeBtn && closeBtn.click();
      await sleep(700);
      out.accountsPageClosed = !document.querySelector('[data-testid="origami-accounts-page"]');
    }
    // Add another account opens the page again (add mode).
    const trigger2 = document.querySelector('[data-testid="origami-profile-trigger"]');
    if (trigger2) {
      trigger2.click();
      await sleep(800);
      const addBtn = document.querySelector('[data-testid="origami-profile:add-account"]');
      out.profileAddFound = !!addBtn;
      addBtn && addBtn.click();
      await sleep(1500);
      out.profileAddOpenedPage = !!document.querySelector('[data-testid="origami-accounts-page"]');
      shot('accounts-page-add');
      const close2 = document.querySelector('[data-testid="origami-accounts:close"]');
      close2 && close2.click();
      await sleep(700);
    }
  }
  // External link confirmation must use the Electron openExternal bridge and
  // keep the message view mounted (regression: link confirm reset to inbox).
  {
    const bridge = window.__ORIGAMI_SHELL__ && window.__ORIGAMI_SHELL__.openExternal;
    out.linkBridgeFound = typeof bridge === 'function';
    const rowSpan = [...document.querySelectorAll('span')].find(
      (n) => (n.textContent || '').trim() === 'Final hours to unlock an extra 5% off'
    );
    const row =
      rowSpan &&
      (rowSpan.closest('[data-testid^="message-item:"]') || rowSpan.closest('li') || rowSpan.parentElement);
    out.linkMessageRowFound = !!row;
    if (row) {
      row.click();
      let iframe = null;
      for (let i = 0; i < 40; i++) {
        await sleep(300);
        iframe = document.querySelector('iframe[data-testid="content-iframe"]');
        if (iframe) break;
      }
      out.linkMessageOpened = !!iframe;
      const idoc = iframe && iframe.contentDocument;
      const link = idoc && idoc.querySelector('a[href^="http"]');
      out.linkFound = !!link;
      if (link) {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: iframe.contentWindow }));
        await sleep(600);
        out.linkConfirmModal = (document.body.innerText || '').includes('Link confirmation');
        const confirm = [...document.querySelectorAll('button')].find((b) =>
          (b.getAttribute('aria-label') || '').startsWith('Confirm opening of link')
        );
        out.linkConfirmFound = !!confirm;
        if (confirm) {
          confirm.click();
          await sleep(1500);
          out.linkConfirmMessagePreserved =
            !!document.querySelector('iframe[data-testid="content-iframe"]') &&
            !(document.body.innerText || '').includes('Link confirmation');
        }
      }
    }
  }
  const allSettings = [...document.querySelectorAll('button, a')].find((b) =>
    (b.textContent || '').includes('All settings')
  );
  out.allSettingsButton = !!allSettings;
  if (allSettings) {
    allSettings.click();
    await sleep(3000); shot('all-settings');
  }
  return JSON.stringify(out);
})()`;
