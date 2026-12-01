(() => {
  'use strict';
  const KEY = 'cafeUnderlineSettings';
  const VISITED_BY_CAFE_KEY = 'visitedArticlesByCafe';
  const LEGACY_VISITED_KEY = 'visitedArticles';
  const ALIAS_MAP_KEY = 'cafeAliasMap';
  const DEBUG_KEY = 'cafeMarkerDebug';
  const MAX_SHOWN_ARTICLES = 30;
  const DEFAULTS = {
    allCafes: false,
    cafeId: '30946980',
    markerText: '💫[밑줄이 봄]💫',
    markerColor: '#000000',
    markerBold: true
  };

  const form = document.getElementById('settings-form');
  const allCafes = document.getElementById('all-cafes');
  const cafeId = document.getElementById('cafe-id');
  const markerText = document.getElementById('marker-text');
  const markerColor = document.getElementById('marker-color');
  const markerBold = document.getElementById('marker-bold');
  const previewMarker = document.getElementById('preview-marker');
  const colorValue = document.getElementById('color-value');
  const status = document.getElementById('status');
  const cafeStorageList = document.getElementById('cafe-storage-list');
  const clearAllBtn = document.getElementById('clear-all-btn');
  const debugOutput = document.getElementById('debug-output');
  const copyDebugBtn = document.getElementById('copy-debug-btn');
  document.getElementById('version').textContent = `v${chrome.runtime.getManifest().version}`;

  function syncCafeIdInputState() {
    const isAll = allCafes.checked;
    cafeId.disabled = isAll;
    cafeId.required = !isAll;
  }

  function updatePreview() {
    previewMarker.textContent = markerText.value ? `${markerText.value} ` : '';
    previewMarker.style.color = markerColor.value;
    previewMarker.style.fontWeight = markerBold.checked ? 'bold' : 'normal';
    colorValue.textContent = markerColor.value.toUpperCase();
  }

  function cafeLabel(key, aliasMap) {
    if (key.startsWith('alias:')) return `카페 별칭: ${key.slice(6)} (카페 ID 미확인)`;
    const aliases = Object.entries(aliasMap || {})
      .filter(([, id]) => id === key)
      .map(([alias]) => alias);
    return aliases.length ? `카페 ID: ${key} (별칭: ${aliases.join(', ')})` : `카페 ID: ${key}`;
  }

  function articleUrl(key, articleId) {
    return key.startsWith('alias:')
      ? `https://cafe.naver.com/${encodeURIComponent(key.slice(6))}/${articleId}`
      : `https://cafe.naver.com/f-e/cafes/${key}/articles/${articleId}`;
  }

  function compareKeys(a, b) {
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return Number(a) - Number(b);
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a.localeCompare(b, 'ko');
  }

  async function renderDebug() {
    const all = await chrome.storage.local.get(null);
    const counts = {
      [KEY]: { ...DEFAULTS, ...(all[KEY] || {}) }
    };
    for (const [key, value] of Object.entries(all)) {
      if (key === DEBUG_KEY || key === KEY) continue;
      counts[key] = value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, v && typeof v === 'object' ? Object.keys(v).length : v]))
        : value;
    }
    debugOutput.value = JSON.stringify({
      version: chrome.runtime.getManifest().version,
      browser: navigator.userAgent,
      storage: counts,
      frames: all[DEBUG_KEY] || '(카페 탭에서 기록된 진단 정보 없음 — 카페 탭을 새로고침하세요)'
    }, null, 1);
  }

  copyDebugBtn.addEventListener('click', async () => {
    debugOutput.select();
    try { await navigator.clipboard.writeText(debugOutput.value); } catch (_) { document.execCommand('copy'); }
    status.textContent = '진단 정보를 복사했습니다.';
    status.style.color = '#188038';
  });

  async function refreshCafeStorage() {
    renderDebug().catch(() => {});
    const result = await chrome.storage.local.get([VISITED_BY_CAFE_KEY, ALIAS_MAP_KEY]);
    renderCafeStorage(result[VISITED_BY_CAFE_KEY] || {}, result[ALIAS_MAP_KEY] || {});
  }

  function renderCafeStorage(visitedByCafe, aliasMap) {
    cafeStorageList.textContent = '';
    const entries = Object.entries(visitedByCafe || {})
      .filter(([, articles]) => articles && typeof articles === 'object' && Object.keys(articles).length > 0)
      .sort((a, b) => compareKeys(a[0], b[0]));

    if (entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'storage-empty';
      empty.textContent = '아직 저장된 카페별 방문 기록이 없습니다.';
      cafeStorageList.appendChild(empty);
      clearAllBtn.disabled = true;
      return;
    }

    clearAllBtn.disabled = false;
    for (const [storedCafeId, articles] of entries) {
      const articleIds = Object.keys(articles).sort((a, b) => Number(b) - Number(a));

      const item = document.createElement('div');
      item.className = 'storage-item';

      const row = document.createElement('div');
      row.className = 'storage-row';

      const info = document.createElement('div');
      info.className = 'storage-info';

      const title = document.createElement('span');
      title.className = 'storage-cafe-id';
      title.textContent = cafeLabel(storedCafeId, aliasMap);

      const meta = document.createElement('span');
      meta.className = 'storage-count';
      meta.textContent = `방문 기록 ${articleIds.length}건`;

      info.appendChild(title);
      info.appendChild(meta);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'secondary-btn danger-btn';
      delBtn.textContent = '이 카페 기록 삭제';
      delBtn.addEventListener('click', async () => {
        const current = await chrome.storage.local.get(VISITED_BY_CAFE_KEY);
        const map = { ...(current[VISITED_BY_CAFE_KEY] || {}) };
        delete map[storedCafeId];
        await chrome.storage.local.set({ [VISITED_BY_CAFE_KEY]: map });
        await refreshCafeStorage();
      });

      row.appendChild(info);
      row.appendChild(delBtn);
      item.appendChild(row);

      const details = document.createElement('details');
      details.className = 'storage-details';
      const summary = document.createElement('summary');
      summary.textContent = '저장된 게시글 번호 보기';
      details.appendChild(summary);

      const list = document.createElement('div');
      list.className = 'storage-articles';
      for (const articleId of articleIds.slice(0, MAX_SHOWN_ARTICLES)) {
        const a = document.createElement('a');
        a.href = articleUrl(storedCafeId, articleId);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = articleId;
        list.appendChild(a);
      }
      if (articleIds.length > MAX_SHOWN_ARTICLES) {
        const more = document.createElement('span');
        more.className = 'storage-more';
        more.textContent = `외 ${articleIds.length - MAX_SHOWN_ARTICLES}건`;
        list.appendChild(more);
      }
      details.appendChild(list);
      item.appendChild(details);

      cafeStorageList.appendChild(item);
    }
  }

  async function persistSettings(showMessage) {
    const isAll = allCafes.checked;
    const id = cafeId.value.trim();
    const stored = await chrome.storage.local.get(KEY);
    const previousId = (stored[KEY] && stored[KEY].cafeId) || DEFAULTS.cafeId;
    if (!isAll && !/^\d+$/.test(id)) {
      status.textContent = '카페 ID는 숫자만 입력해야 합니다.';
      status.style.color = '#d93025';
      cafeId.focus();
      return false;
    }
    await chrome.storage.local.set({
      [KEY]: {
        allCafes: isAll,
        cafeId: isAll && !id ? previousId : id,
        markerText: markerText.value,
        markerColor: markerColor.value,
        markerBold: markerBold.checked
      }
    });
    await renderDebug();
    if (showMessage) {
      status.textContent = showMessage;
      status.style.color = '#188038';
    }
    return true;
  }

  async function loadSettings() {
    const result = await chrome.storage.local.get([KEY, VISITED_BY_CAFE_KEY, ALIAS_MAP_KEY]);
    const saved = { ...DEFAULTS, ...(result[KEY] || {}) };
    allCafes.checked = Boolean(saved.allCafes);
    cafeId.value = saved.cafeId;
    markerText.value = saved.markerText;
    markerColor.value = /^#[0-9a-f]{6}$/i.test(saved.markerColor) ? saved.markerColor : DEFAULTS.markerColor;
    markerBold.checked = saved.markerBold !== false;
    syncCafeIdInputState();
    updatePreview();
    renderCafeStorage(result[VISITED_BY_CAFE_KEY] || {}, result[ALIAS_MAP_KEY] || {});
    renderDebug().catch(() => {});
  }

  // 체크박스 전환 시 입력란 비활성화 상태와 저장소 값을 즉시 동기화
  allCafes.addEventListener('change', async () => {
    syncCafeIdInputState();
    const label = allCafes.checked
      ? '전체 카페 적용을 켜고 저장했습니다.'
      : '지정 카페만 적용하도록 저장했습니다.';
    await persistSettings(label);
  });

  [markerText, markerColor, markerBold].forEach(element => {
    element.addEventListener('input', updatePreview);
    element.addEventListener('change', updatePreview);
  });

  clearAllBtn.addEventListener('click', async () => {
    await chrome.storage.local.remove([VISITED_BY_CAFE_KEY, LEGACY_VISITED_KEY]);
    await refreshCafeStorage();
    status.textContent = '모든 카페의 방문 기록을 삭제했습니다.';
    status.style.color = '#188038';
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    await persistSettings('설정을 저장했습니다. 열려 있는 카페 탭에 바로 적용됩니다.');
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && (changes[KEY] || changes[VISITED_BY_CAFE_KEY] || changes[ALIAS_MAP_KEY] || changes[DEBUG_KEY])) {
      refreshCafeStorage();
    }
  });

  loadSettings().catch(() => {
    status.textContent = '설정을 불러오지 못했습니다. 확장 프로그램을 다시 로드해 주세요.';
    status.style.color = '#d93025';
  });
})();
