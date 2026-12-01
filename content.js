(() => {
  'use strict';

  const CONFIG_KEY = 'cafeUnderlineSettings';
  const VISITED_BY_CAFE_KEY = 'visitedArticlesByCafe';
  const LEGACY_VISITED_KEY = 'visitedArticles';
  const ALIAS_MAP_KEY = 'cafeAliasMap';            // { [별칭]: 숫자 카페 ID }
  const PENDING_ALIAS_KEY = 'cafeMarkerPendingAlias';
  const DEBUG_KEY = 'cafeMarkerDebug';          // 설정 화면 '진단 정보'용
  const CAFE_HOST = 'cafe.naver.com';
  const DEFAULTS = {
    allCafes: false,
    cafeId: '30946980',
    markerText: '💫[밑줄이 봄]💫',
    markerColor: '#000000',
    markerBold: true
  };
  const RESERVED_SEGMENTS = new Set(['ca-fe', 'f-e', 'cafes', 'web']);
  const HREF_HINT = /articleid=|\/articles\/\d|^(?:https?:\/\/cafe\.naver\.com)?\/[^/?#]+\/\d+(?:[?#]|$)/i;

  let settings = { ...DEFAULTS };
  // 카페별 분리 저장 구조: { [카페ID 또는 alias:별칭]: { [articleId]: true } }
  let visitedByCafe = {};
  let aliasMap = {};
  let lastUrl = location.href;
  let debounceTimer = null;
  let urlCheckTimer = null;
  let spaFollowUpTimers = [];
  let observer = null;
  let urlPollId = null;
  let currentCafeCache = null;
  let writeQueue = Promise.resolve();
  let debugTimer = null;
  let lastDebugJson = '';
  const debugState = { error: null, links: 0, resolved: 0, visited: 0, marked: 0 };

  /* ───────────────────────── 공통 유틸 ───────────────────────── */

  const isNumeric = v => /^\d+$/.test(String(v || ''));
  const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

  function alive() {
    try { return !!(chrome.runtime && chrome.runtime.id); } catch (_) { return false; }
  }

  function normalizeCafeId(value) {
    const text = String(value || '').trim();
    return isNumeric(text) ? text : '';
  }

  function normalizeSettings(raw) {
    const merged = { ...DEFAULTS, ...(isPlainObject(raw) ? raw : {}) };
    merged.allCafes = Boolean(merged.allCafes);
    merged.cafeId = normalizeCafeId(merged.cafeId);
    merged.markerBold = merged.markerBold !== false;
    if (!/^#[0-9a-f]{6}$/i.test(merged.markerColor || '')) merged.markerColor = DEFAULTS.markerColor;
    return merged;
  }

  function enqueue(task) {
    writeQueue = writeQueue.then(task).catch(err => console.warn('[밑줄 카페 도우미] 저장 실패', err));
    return writeQueue;
  }

  function frameLabel() {
    return `${window === window.top ? 'top' : 'iframe'} ${location.pathname.slice(0, 60)}`;
  }

  function reportDebug() {
    if (debugTimer) return;
    debugTimer = setTimeout(() => {
      debugTimer = null;
      if (!alive()) return;
      let entry;
      try {
        const anchors = Array.from(document.querySelectorAll('a[href]'));
        const articleLike = anchors.filter(a => HREF_HINT.test(a.getAttribute('href') || ''));
        entry = {
          url: location.href.slice(0, 200),
          settingAllCafes: settings.allCafes,
          settingCafeId: settings.cafeId,
          currentCafe: getCurrentCafe(),
          pageParsed: parseCafeUrl(location.href),
          isTargetPage: isTargetPage(),
          anchors: anchors.length,
          aClassArticle: document.querySelectorAll('a.article').length,
          articleLikeAnchors: articleLike.length,
          ...debugState,
          sample: articleLike.slice(0, 4).map(a => ({
            href: (a.getAttribute('href') || '').slice(0, 140),
            text: (a.textContent || '').trim().slice(0, 15),
            parsed: parseCafeUrl(a.getAttribute('href'))
          }))
        };
      } catch (err) {
        entry = { url: location.href.slice(0, 200), error: String(err && err.stack || err).slice(0, 400) };
      }
      const json = JSON.stringify(entry);
      if (json === lastDebugJson) return;
      lastDebugJson = json;
      entry.at = new Date().toISOString();
      enqueue(async () => {
        const latest = await chrome.storage.local.get(DEBUG_KEY);
        const map = isPlainObject(latest[DEBUG_KEY]) ? latest[DEBUG_KEY] : {};
        map[frameLabel()] = entry;
        const keys = Object.keys(map);
        if (keys.length > 8) {
          keys.sort((a, b) => String(map[a].at).localeCompare(String(map[b].at)))
            .slice(0, keys.length - 8).forEach(k => delete map[k]);
        }
        await chrome.storage.local.set({ [DEBUG_KEY]: map });
      });
    }, 500);
  }

  /* ───────────────────────── URL 해석 ───────────────────────── */

  function parseCafeUrl(rawUrl, depth = 0) {
    if (!rawUrl) return null;
    let url;
    try { url = new URL(rawUrl, location.href); } catch (_) { return null; }
    if (url.hostname !== CAFE_HOST) return null;

    const q = url.searchParams;
    const pick = keys => {
      for (const key of keys) {
        const value = q.get(key);
        if (isNumeric(value)) return value;
      }
      return null;
    };

    let cafeId = pick(['clubid', 'search.clubid', 'searchClubid', 'cafeId']);
    let articleId = pick(['articleid', 'search.articleid', 'articleId']);
    let alias = null;

    const segs = url.pathname.split('/').filter(Boolean).map(seg => {
      try { return decodeURIComponent(seg); } catch (_) { return seg; }
    });
    const cafesIdx = segs.indexOf('cafes');

    if (cafesIdx !== -1 && segs[cafesIdx + 1]) {
      const target = segs[cafesIdx + 1];
      if (isNumeric(target)) cafeId = cafeId || target;
      else alias = target;
      if (segs[cafesIdx + 2] === 'articles' && isNumeric(segs[cafesIdx + 3])) {
        articleId = articleId || segs[cafesIdx + 3];
      }
    } else if (segs.length && !RESERVED_SEGMENTS.has(segs[0]) && !/\.nhn$/i.test(segs[0])) {
      alias = segs[0];
      if (segs.length === 2 && isNumeric(segs[1])) articleId = articleId || segs[1];
    }

    if (depth < 3) {
      const inner = q.get('iframe_url_utf8') || q.get('iframe_url');
      const candidates = [];
      if (inner) candidates.push(inner);
      if (/%3F/i.test(url.pathname)) {
        try { candidates.push(decodeURIComponent(url.pathname)); } catch (_) {}
      }
      for (const candidate of candidates) {
        const sub = parseCafeUrl(candidate, depth + 1);
        if (sub) {
          cafeId = cafeId || sub.cafeId;
          articleId = articleId || sub.articleId;
        }
      }
    }

    return { cafeId, alias, articleId };
  }

  /* ───────────────────────── 현재 페이지의 카페 판별 ───────────────────────── */

  function cafeIdFromIframe() {
    const iframe = document.querySelector('iframe#cafe_main, iframe[name="cafe_main"]');
    const parsed = iframe && iframe.src ? parseCafeUrl(iframe.src) : null;
    return parsed && parsed.cafeId ? parsed.cafeId : null;
  }

  function cafeIdFromDomVote() {
    const counts = new Map();
    document.querySelectorAll('a[href*="/cafes/"], a[href*="clubid="]').forEach(a => {
      const parsed = parseCafeUrl(a.href);
      if (parsed && parsed.cafeId) counts.set(parsed.cafeId, (counts.get(parsed.cafeId) || 0) + 1);
    });
    let best = null;
    let bestCount = 0;
    for (const [id, count] of counts) {
      if (count > bestCount) { best = id; bestCount = count; }
    }
    return best;
  }

  function getCurrentCafe() {
    const now = Date.now();
    if (currentCafeCache && currentCafeCache.href === location.href &&
        (currentCafeCache.value.cafeId || now - currentCafeCache.at < 1500)) {
      return currentCafeCache.value;
    }

    let cafeId = null;
    let alias = null;
    const urls = [location.href];
    try { if (window.top !== window) urls.push(window.top.location.href); } catch (_) {}

    for (const u of urls) {
      const parsed = parseCafeUrl(u);
      if (!parsed) continue;
      cafeId = cafeId || parsed.cafeId;
      alias = alias || parsed.alias;
    }

    let reliable = !!cafeId;
    if (!cafeId) {
      cafeId = cafeIdFromIframe();
      reliable = !!cafeId;
    }
    if (!cafeId && alias) cafeId = aliasMap[alias] || null;
    if (!cafeId && alias) cafeId = cafeIdFromDomVote();

    const value = { cafeId: cafeId || null, alias: alias || null, reliable };
    currentCafeCache = { href: location.href, at: now, value };
    return value;
  }

  function isTargetPage() {
    if (location.hostname !== CAFE_HOST) return false;
    if (settings.allCafes) return true;
    const cur = getCurrentCafe();
    return !!settings.cafeId && cur.cafeId === settings.cafeId;
  }

  /* ───────────────────────── 링크 → 저장 키 변환 ───────────────────────── */

  function resolveLink(rawUrl) {
    const parsed = parseCafeUrl(rawUrl);
    if (!parsed || !parsed.articleId) return null;

    const cur = getCurrentCafe();
    let id = parsed.cafeId;
    let alias = parsed.alias;

    if (!id && alias) {
      id = aliasMap[alias] || (cur.alias === alias ? cur.cafeId : null);
    }
    if (!id && !alias) {
      id = cur.cafeId;
      alias = cur.alias;
    }
    if (!id && !settings.allCafes && settings.cafeId && isTargetPage() && (!cur.alias || cur.alias === alias)) {
      id = settings.cafeId;
    }

    const aliasKey = alias ? `alias:${alias}` : null;
    const primaryKey = id || aliasKey;
    if (!primaryKey) return null;

    const keys = [primaryKey];
    if (aliasKey && aliasKey !== primaryKey) keys.push(aliasKey);

    return {
      articleId: parsed.articleId,
      cafeId: id || null,
      alias,
      primaryKey,
      keys,
      isTarget: settings.allCafes ? true : (!!id && id === settings.cafeId)
    };
  }

  function isVisited(resolved) {
    return resolved.keys.some(key => visitedByCafe[key] && visitedByCafe[key][resolved.articleId]);
  }

  /* ───────────────────────── 저장소 ───────────────────────── */

  function migrateLegacyVisited(legacyMap, fallbackCafeId) {
    const migrated = {};
    if (!isPlainObject(legacyMap)) return migrated;

    for (const [rawKey, val] of Object.entries(legacyMap)) {
      if (!val) continue;
      const colonIdx = rawKey.lastIndexOf(':');
      if (colonIdx > 0) {
        const bucket = rawKey.slice(0, colonIdx);
        const articleId = rawKey.slice(colonIdx + 1);
        if (bucket && isNumeric(articleId)) {
          (migrated[bucket] = migrated[bucket] || {})[articleId] = true;
        }
      } else if (isNumeric(rawKey) && fallbackCafeId) {
        (migrated[fallbackCafeId] = migrated[fallbackCafeId] || {})[rawKey] = true;
      }
    }
    return migrated;
  }

  async function loadData() {
    const result = await chrome.storage.local.get([
      VISITED_BY_CAFE_KEY, LEGACY_VISITED_KEY, CONFIG_KEY, ALIAS_MAP_KEY
    ]);

    settings = normalizeSettings(result[CONFIG_KEY]);
    aliasMap = isPlainObject(result[ALIAS_MAP_KEY]) ? result[ALIAS_MAP_KEY] : {};

    if (isPlainObject(result[VISITED_BY_CAFE_KEY])) {
      visitedByCafe = result[VISITED_BY_CAFE_KEY];
    } else {
      visitedByCafe = {};
      if (result[LEGACY_VISITED_KEY]) {
        const migrated = migrateLegacyVisited(result[LEGACY_VISITED_KEY], settings.cafeId);
        if (Object.keys(migrated).length > 0) {
          visitedByCafe = migrated;
          await chrome.storage.local.set({ [VISITED_BY_CAFE_KEY]: migrated });
        }
      }
    }
  }

  async function saveArticle(rawUrl) {
    const resolved = resolveLink(rawUrl);
    if (!resolved || !resolved.isTarget) return false;

    const { primaryKey, articleId } = resolved;
    if (visitedByCafe[primaryKey] && visitedByCafe[primaryKey][articleId]) return false;

    (visitedByCafe[primaryKey] = visitedByCafe[primaryKey] || {})[articleId] = true;

    await enqueue(async () => {
      const latest = await chrome.storage.local.get(VISITED_BY_CAFE_KEY);
      const map = isPlainObject(latest[VISITED_BY_CAFE_KEY]) ? latest[VISITED_BY_CAFE_KEY] : {};
      (map[primaryKey] = map[primaryKey] || {})[articleId] = true;
      await chrome.storage.local.set({ [VISITED_BY_CAFE_KEY]: map });
      visitedByCafe = map;
    });
    return true;
  }

  function learnAlias(alias, cafeId) {
    if (!alias || !isNumeric(cafeId)) return Promise.resolve();
    aliasMap[alias] = cafeId;
    return enqueue(async () => {
      const latest = await chrome.storage.local.get([ALIAS_MAP_KEY, VISITED_BY_CAFE_KEY]);
      const map = isPlainObject(latest[ALIAS_MAP_KEY]) ? latest[ALIAS_MAP_KEY] : {};
      const visited = isPlainObject(latest[VISITED_BY_CAFE_KEY]) ? latest[VISITED_BY_CAFE_KEY] : {};
      map[alias] = cafeId;

      const aliasKey = `alias:${alias}`;
      if (visited[aliasKey]) {
        visited[cafeId] = { ...(visited[cafeId] || {}), ...visited[aliasKey] };
        delete visited[aliasKey];
      }
      await chrome.storage.local.set({ [ALIAS_MAP_KEY]: map, [VISITED_BY_CAFE_KEY]: visited });
      aliasMap = map;
      visitedByCafe = visited;
    });
  }

  function rememberPendingAlias(alias, articleId) {
    try {
      sessionStorage.setItem(PENDING_ALIAS_KEY, JSON.stringify({ alias, articleId, at: Date.now() }));
    } catch (_) {}
  }

  function learnAliasFromPage() {
    const cur = getCurrentCafe();
    if (!cur.cafeId) return;

    if (cur.alias && aliasMap[cur.alias] !== cur.cafeId) learnAlias(cur.alias, cur.cafeId);

    try {
      const raw = sessionStorage.getItem(PENDING_ALIAS_KEY);
      if (!raw) return;
      const pending = JSON.parse(raw);
      const page = parseCafeUrl(location.href);
      if (pending && Date.now() - pending.at < 30000 && page && page.articleId === pending.articleId) {
        sessionStorage.removeItem(PENDING_ALIAS_KEY);
        if (aliasMap[pending.alias] !== cur.cafeId) learnAlias(pending.alias, cur.cafeId);
      } else if (!pending || Date.now() - pending.at >= 30000) {
        sessionStorage.removeItem(PENDING_ALIAS_KEY);
      }
    } catch (_) {}
  }

  /* ───────────────────────── 표시 ───────────────────────── */

  function findTitleTextNode(element) {
    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) return node;
      if (node.nodeType === Node.ELEMENT_NODE &&
          !node.classList.contains('visit-marker') &&
          !node.classList.contains('cmt') &&
          !node.classList.contains('memo') &&
          !node.classList.contains('num')) {
        const found = findTitleTextNode(node);
        if (found) return found;
      }
    }
    return null;
  }

  function collectArticleLinks() {
    const links = [];
    document.querySelectorAll('a[href]').forEach(link => {
      const href = link.getAttribute('href') || '';
      if (!HREF_HINT.test(href)) return;
      if (link.classList.contains('cmt') || link.closest('.cmt')) return;
      if (!link.textContent || !link.textContent.trim()) return;
      links.push(link);
    });
    return links;
  }

  function applyMarkerStyle(marker) {
    const text = settings.markerText ? `${settings.markerText} ` : '';
    const weight = settings.markerBold ? 'bold' : 'normal';
    const color = settings.markerColor || DEFAULTS.markerColor;

    if (marker.textContent !== text) marker.textContent = text;
    if (marker.style.fontWeight !== weight) marker.style.fontWeight = weight;
    if (marker.style.color !== color && marker.dataset.color !== color) {
      marker.style.color = color;
      marker.dataset.color = color;
    }
    if (marker.style.marginRight !== '3px') marker.style.marginRight = '3px';
    if (marker.style.pointerEvents !== 'none') marker.style.pointerEvents = 'none';
  }

  function clearAllMarkers() {
    document.querySelectorAll('.visit-marker').forEach(el => el.remove());
    debugState.links = 0;
    debugState.resolved = 0;
    debugState.visited = 0;
    debugState.marked = 0;
  }

  function markArticles() {
    if (!isTargetPage()) {
      clearAllMarkers();
      reportDebug();
      return;
    }

    const wanted = new Set();
    const candidates = collectArticleLinks();
    debugState.links = candidates.length;
    debugState.resolved = 0;
    debugState.visited = 0;
    candidates.forEach(link => {
      const resolved = resolveLink(link.href);
      if (!resolved || !resolved.isTarget) return;
      debugState.resolved++;
      if (!isVisited(resolved)) return;
      debugState.visited++;
      wanted.add(link);

      let marker = link.querySelector('.visit-marker');
      if (!marker) {
        marker = document.createElement('span');
        marker.className = 'visit-marker';
        applyMarkerStyle(marker);
        const textNode = findTitleTextNode(link);
        if (textNode) textNode.parentNode.insertBefore(marker, textNode);
        else link.prepend(marker);
      } else {
        applyMarkerStyle(marker);
      }
    });

    document.querySelectorAll('.visit-marker').forEach(marker => {
      const link = marker.closest('a');
      if (!link || !wanted.has(link)) marker.remove();
    });
    debugState.marked = document.querySelectorAll('.visit-marker').length;
    reportDebug();
  }

  /* ───────────────────────── 흐름 제어 ───────────────────────── */

  async function refresh() {
    try {
      if (!isTargetPage()) {
        clearAllMarkers();
        return;
      }
      learnAliasFromPage();
      const page = parseCafeUrl(location.href);
      if (page && page.articleId) await saveArticle(location.href);
      markArticles();
      debugState.error = null;
    } catch (err) {
      debugState.error = String(err && err.stack || err).slice(0, 400);
      console.warn('[밑줄 카페 도우미]', err);
    } finally {
      reportDebug();
    }
  }

  function scheduleSpaFollowUps() {
    spaFollowUpTimers.forEach(id => clearTimeout(id));
    spaFollowUpTimers = [350, 900].map(delay => setTimeout(() => {
      if (!alive()) return;
      if (isTargetPage()) {
        learnAliasFromPage();
        markArticles();
      }
    }, delay));
  }

  function onUrlMaybeChanged() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    currentCafeCache = null;
    clearTimeout(urlCheckTimer);
    urlCheckTimer = setTimeout(async () => {
      if (!alive()) return;
      try {
        await loadData();
        await refresh();
        scheduleSpaFollowUps();
      } catch (err) {
        console.warn('[밑줄 카페 도우미]', err);
      }
    }, 80);
  }

  function isOwnNode(node) {
    return node.nodeType === Node.ELEMENT_NODE && node.classList.contains('visit-marker');
  }

  function isOwnMutation(mutation) {
    const target = mutation.target;
    if (target.nodeType === Node.ELEMENT_NODE && target.classList.contains('visit-marker')) return true;
    const nodes = [...mutation.addedNodes, ...mutation.removedNodes];
    return nodes.length > 0 && nodes.every(isOwnNode);
  }

  function setupObservers() {
    window.addEventListener('popstate', onUrlMaybeChanged);
    window.addEventListener('hashchange', onUrlMaybeChanged);
    urlPollId = setInterval(() => {
      if (!alive()) { clearInterval(urlPollId); if (observer) observer.disconnect(); return; }
      onUrlMaybeChanged();
    }, 400);

    if (!document.body || observer) return;
    observer = new MutationObserver(mutations => {
      if (!alive()) { observer.disconnect(); return; }
      onUrlMaybeChanged();
      if (mutations.every(isOwnMutation)) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (isTargetPage()) {
          learnAliasFromPage();
          markArticles();
        }
      }, 120);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  async function initialize() {
    await loadData();
    setupObservers();
    await refresh();
    scheduleSpaFollowUps();
  }

  document.addEventListener('click', event => {
    if (!alive()) return;
    const start = event.target;
    const link = start instanceof Element ? start.closest('a[href]') : null;
    if (!link || !isTargetPage()) return;

    const resolved = resolveLink(link.href);
    if (!resolved || !resolved.isTarget) return;

    const parsed = parseCafeUrl(link.href);
    if (parsed && parsed.alias && !parsed.cafeId && !aliasMap[parsed.alias]) {
      rememberPendingAlias(parsed.alias, parsed.articleId);
    }
    saveArticle(link.href).then(saved => {
      if (saved) setTimeout(markArticles, 50);
    });
  }, true);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !alive()) return;

    if (changes[ALIAS_MAP_KEY]) {
      aliasMap = isPlainObject(changes[ALIAS_MAP_KEY].newValue) ? changes[ALIAS_MAP_KEY].newValue : {};
    }
    if (changes[VISITED_BY_CAFE_KEY]) {
      visitedByCafe = isPlainObject(changes[VISITED_BY_CAFE_KEY].newValue) ? changes[VISITED_BY_CAFE_KEY].newValue : {};
    }
    if (changes[CONFIG_KEY]) {
      settings = normalizeSettings(changes[CONFIG_KEY].newValue);
      currentCafeCache = null;
      refresh();
      scheduleSpaFollowUps();
    } else if (changes[VISITED_BY_CAFE_KEY] || changes[ALIAS_MAP_KEY]) {
      if (isTargetPage()) markArticles();
      else clearAllMarkers();
    }
  });

  initialize().catch(err => {
    debugState.error = String(err && err.stack || err).slice(0, 400);
    console.warn('[밑줄 카페 도우미] 초기화 실패', err);
    reportDebug();
  });
})();
