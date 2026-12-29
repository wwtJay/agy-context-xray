/**
 * Context X-Ray native composer status bar (injected at runtime via CDP).
 *
 * This script is self-contained and idempotent. It renders a single subtle
 * row directly beneath the native Antigravity chat composer:
 *
 *     202 tok/s   │   缓存命中 94%
 *
 * Only two metrics are shown: token speed and session cache hit rate.
 * The bridge pushes immutable snapshots into window.__XRAY_COMPOSER_BAR__.
 * A tiny self-heal timer remounts the row when React replaces the composer.
 */
(function installXrayComposerBar() {
  'use strict';

  var GLOBAL_KEY = '__XRAY_COMPOSER_BAR__';
  var VERSION = '1.0.0';
  var BAR_ID = 'xray-composer-bar';
  var STYLE_ID = 'xray-composer-bar-style';
  var BAR_CLASS = 'xray-composer-bar';
  var HEARTBEAT_MS = 650;
  var previous = window[GLOBAL_KEY];

  if (previous && previous.version === VERSION && typeof previous.update === 'function') {
    try { previous.update(previous.__lastPayload || null); } catch (e) {}
    return true;
  }
  if (previous && typeof previous.destroy === 'function') {
    try { previous.destroy(); } catch (e) {}
  }

  var CSS = [
    '.' + BAR_CLASS + ' {',
    '  display: flex !important;',
    '  flex-direction: row !important;',
    '  align-items: center !important;',
    '  justify-content: center !important;',
    '  flex-wrap: wrap !important;',
    '  gap: 0 7px !important;',
    '  box-sizing: border-box !important;',
    '  width: 100% !important;',
    '  max-width: 100% !important;',
    '  min-width: 0 !important;',
    '  height: auto !important;',
    '  min-height: 22px !important;',
    '  max-height: none !important;',
    '  margin: 4px 0 0 0 !important;',
    '  padding: 0 6px !important;',
    '  border: 0 !important;',
    '  border-radius: 0 !important;',
    '  background: transparent !important;',
    '  box-shadow: none !important;',
    '  color: var(--muted-foreground, #94a3b8) !important;',
    '  font-family: inherit !important;',
    '  font-size: 11px !important;',
    '  font-weight: 450 !important;',
    '  font-style: normal !important;',
    '  line-height: 22px !important;',
    '  letter-spacing: 0.005em !important;',
    '  text-align: center !important;',
    '  text-transform: none !important;',
    '  white-space: nowrap !important;',
    '  opacity: 0.92 !important;',
    '  flex-shrink: 0 !important;',
    '  position: relative !important;',
    '  z-index: 2 !important;',
    '  pointer-events: auto !important;',
    '  cursor: default !important;',
    '  user-select: none !important;',
    '  -webkit-user-select: none !important;',
    '  -webkit-app-region: no-drag !important;',
    '  overflow: visible !important;',
    '}',
    '.' + BAR_CLASS + ' .xray-cb-metric {',
    '  display: inline-flex !important;',
    '  align-items: center !important;',
    '  gap: 4px !important;',
    '  height: 22px !important;',
    '  padding: 0 3px !important;',
    '  margin: 0 !important;',
    '  border: 0 !important;',
    '  border-radius: 5px !important;',
    '  background: transparent !important;',
    '  color: inherit !important;',
    '  font: inherit !important;',
    '  line-height: 22px !important;',
    '  white-space: nowrap !important;',
    '  flex-shrink: 0 !important;',
    '  transition: color 140ms ease, background-color 140ms ease !important;',
    '}',
    '.' + BAR_CLASS + ' .xray-cb-metric:hover {',
    '  color: var(--foreground, #e5e7eb) !important;',
    '  background: color-mix(in srgb, currentColor 7%, transparent) !important;',
    '}',
    '.' + BAR_CLASS + ' .xray-cb-icon {',
    '  display: inline-flex !important;',
    '  align-items: center !important;',
    '  justify-content: center !important;',
    '  width: 12px !important;',
    '  height: 12px !important;',
    '  margin: 0 !important;',
    '  padding: 0 !important;',
    '  flex-shrink: 0 !important;',
    '  color: inherit !important;',
    '  opacity: 0.8 !important;',
    '}',
    '.' + BAR_CLASS + ' .xray-cb-icon svg {',
    '  display: block !important;',
    '  width: 12px !important;',
    '  height: 12px !important;',
    '  margin: 0 !important;',
    '  padding: 0 !important;',
    '  overflow: visible !important;',
    '}',
    '.' + BAR_CLASS + ' .xray-cb-label {',
    '  color: inherit !important;',
    '  font: inherit !important;',
    '  opacity: 0.92 !important;',
    '}',
    '.' + BAR_CLASS + ' .xray-cb-value {',
    '  color: var(--foreground, #e5e7eb) !important;',
    '  font: inherit !important;',
    '  font-weight: 500 !important;',
    '  font-variant-numeric: tabular-nums !important;',
    '  letter-spacing: 0 !important;',
    '  opacity: 0.94 !important;',
    '}',
    '.' + BAR_CLASS + ' .xray-cb-sep {',
    '  display: inline-block !important;',
    '  width: 1px !important;',
    '  height: 10px !important;',
    '  margin: 0 1px !important;',
    '  padding: 0 !important;',
    '  flex: 0 0 1px !important;',
    '  background: var(--border, rgba(148, 163, 184, 0.3)) !important;',
    '  opacity: 0.9 !important;',
    '}',
    '@media (prefers-reduced-motion: reduce) {',
    '  .' + BAR_CLASS + ', .' + BAR_CLASS + ' * { transition: none !important; animation: none !important; }',
    '}',
  ].join('\n');

  var ICON_BOLT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M13 2.5 5.2 13.4h6.1L10.4 21.5 18.8 10.2h-6.2L13 2.5Z"/></svg>';
  var ICON_CACHE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><ellipse cx="12" cy="5.5" rx="7.5" ry="3"/><path d="M4.5 5.5v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6"/><path d="M4.5 11.5v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6"/></svg>';

  var payload = null;
  var barsBySurface = new WeakMap();
  var mountedBars = [];
  var destroyed = false;
  var heartbeat = null;

  function isValidConversationId(value) {
    return typeof value === 'string' && /^[0-9a-f][0-9a-f-]{7,63}$/i.test(value);
  }

  function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function ensureStyle() {
    var style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      style.setAttribute('data-xray-composer-bar-style', '1');
      (document.head || document.documentElement).appendChild(style);
    }
    if (style.textContent !== CSS) style.textContent = CSS;
  }

  function createBar() {
    var bar = document.createElement('div');
    bar.className = BAR_CLASS;
    bar.setAttribute('data-xray-composer-bar', '1');
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'off');
    bar.setAttribute('aria-atomic', 'true');
    bar.setAttribute('data-xray-cb-ready', 'false');

    var speed = document.createElement('span');
    speed.className = 'xray-cb-metric';
    speed.setAttribute('data-xray-cb-group', 'speed');
    var speedIcon = document.createElement('span');
    speedIcon.className = 'xray-cb-icon';
    speedIcon.innerHTML = ICON_BOLT;
    var speedValue = document.createElement('span');
    speedValue.className = 'xray-cb-value';
    speedValue.setAttribute('data-xray-cb', 'speed');
    speedValue.textContent = '— tok/s';
    speed.appendChild(speedIcon);
    speed.appendChild(speedValue);

    var sep = document.createElement('span');
    sep.className = 'xray-cb-sep';
    sep.setAttribute('aria-hidden', 'true');

    var cache = document.createElement('span');
    cache.className = 'xray-cb-metric';
    cache.setAttribute('data-xray-cb-group', 'cache');
    var cacheIcon = document.createElement('span');
    cacheIcon.className = 'xray-cb-icon';
    cacheIcon.innerHTML = ICON_CACHE;
    var cacheLabel = document.createElement('span');
    cacheLabel.className = 'xray-cb-label';
    cacheLabel.setAttribute('data-xray-cb', 'cache-label');
    cacheLabel.textContent = '缓存命中';
    var cacheValue = document.createElement('span');
    cacheValue.className = 'xray-cb-value';
    cacheValue.setAttribute('data-xray-cb', 'cache');
    cacheValue.textContent = '—';
    cache.appendChild(cacheIcon);
    cache.appendChild(cacheLabel);
    cache.appendChild(cacheValue);

    bar.appendChild(speed);
    bar.appendChild(sep);
    bar.appendChild(cache);
    // Keep the caret/selection in the native editor when the row is clicked.
    bar.addEventListener('mousedown', function (event) { event.preventDefault(); });
    return bar;
  }

  function findVisibleSurfaces() {
    var out = [];
    var boxes = document.querySelectorAll('[data-testid="agent-input-box"]');
    for (var i = 0; i < boxes.length; i++) {
      var box = boxes[i];
      if (!box || !box.isConnected) continue;
      if (box.closest('[role="dialog"], dialog, .settings-modal-container')) continue;
      var surface = null;
      for (var j = 0; j < box.children.length; j++) {
        if (box.children[j].classList && box.children[j].classList.contains('surface-composer')) {
          surface = box.children[j];
          break;
        }
      }
      if (!surface) surface = box.querySelector('.surface-composer');
      if (!surface) continue;
      var rect = surface.getBoundingClientRect();
      if (!rect || rect.width < 80 || rect.height < 16) continue;
      out.push(surface);
    }
    return out;
  }

  function ensureMounted() {
    if (destroyed || !document.body) return [];
    ensureStyle();
    var surfaces = findVisibleSurfaces();
    var active = new Set();
    var ordered = [];
    for (var i = 0; i < surfaces.length; i++) {
      var surface = surfaces[i];
      var bar = barsBySurface.get(surface);
      if (!bar || !bar.isConnected) {
        bar = createBar();
        barsBySurface.set(surface, bar);
      }
      if (surface.nextElementSibling !== bar) {
        surface.insertAdjacentElement('afterend', bar);
      }
      active.add(bar);
      ordered.push(bar);
    }
    var stale = document.querySelectorAll('.' + BAR_CLASS + ', #' + BAR_ID);
    for (var k = 0; k < stale.length; k++) {
      if (!active.has(stale[k])) stale[k].remove();
    }
    for (var n = 0; n < ordered.length; n++) {
      if (n === 0) {
        if (ordered[n].id !== BAR_ID) ordered[n].id = BAR_ID;
      } else if (ordered[n].id === BAR_ID) {
        ordered[n].removeAttribute('id');
      }
    }
    mountedBars = ordered;
    return ordered;
  }

  function readConversationId() {
    var views = document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]');
    for (var i = 0; i < views.length; i++) {
      var view = views[i];
      var id = view.getAttribute('data-cascade-id');
      if (!isValidConversationId(id)) continue;
      var rect = view.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) return id;
    }
    var match = String(location.pathname || '').match(/\/c\/([0-9a-f][0-9a-f-]{7,63})(?:\/|$)/i);
    return match && isValidConversationId(match[1]) ? match[1] : null;
  }

  function currentLanguage() {
    return String(document.documentElement.lang || navigator.language || 'zh-CN').toLowerCase();
  }

  function formatSpeed(tps) {
    if (!isFiniteNumber(tps) || tps <= 0) return '— tok/s';
    var rounded = tps >= 100 ? Math.round(tps) : Math.round(tps * 10) / 10;
    return String(rounded) + ' tok/s';
  }

  function formatPct(value) {
    if (!isFiniteNumber(value)) return '—';
    var clamped = Math.max(0, Math.min(100, value));
    if (clamped <= 0) return '0%';
    if (clamped >= 99.95) return '100%';
    var text = clamped.toFixed(1);
    if (text.slice(-2) === '.0') text = text.slice(0, -2);
    return text + '%';
  }

  function formatInt(value) {
    return isFiniteNumber(value) ? Math.round(value).toLocaleString('en-US') : '—';
  }

  function formatTpsDetail(value) {
    if (!isFiniteNumber(value)) return '—';
    return value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
  }

  function buildSpeedTitle(speed, isZh) {
    if (!speed || !isFiniteNumber(speed.tps) || speed.tps <= 0) {
      return isZh ? '暂无可用的输出速度数据' : 'No output speed data yet';
    }
    var source = speed.source === 'live'
      ? (isZh ? '实时估算流式输出速度' : 'Estimated live streaming speed')
      : (speed.source === 'last'
        ? (isZh ? '最近一次响应速度' : 'Most recent response speed')
        : (isZh ? '最近一次流式输出速度' : 'Most recent streaming output speed'));
    var detail = [];
    if (isFiniteNumber(speed.outputTokens) && speed.outputTokens > 0) {
      detail.push(formatInt(speed.outputTokens) + ' tokens');
    }
    if (isFiniteNumber(speed.streamingSec) && speed.streamingSec > 0) {
      detail.push(speed.streamingSec.toFixed(2) + ' s');
    } else if (isFiniteNumber(speed.durationSec) && speed.durationSec > 0) {
      detail.push(speed.durationSec.toFixed(2) + ' s');
    }
    var text = source + (isZh ? '：' : ': ') + formatTpsDetail(speed.tps) + ' tok/s';
    if (detail.length) text += (isZh ? '（' : ' (') + detail.join(' / ') + (isZh ? '）' : ')');
    if (isFiniteNumber(speed.ttftSec) && speed.ttftSec > 0) {
      text += (isZh ? ' · 首字 ' : ' · TTFT ') + speed.ttftSec.toFixed(2) + ' s';
    }
    if (speed.model) text += ' · ' + speed.model;
    return text;
  }

  function buildCacheTitle(cache, isZh) {
    if (!cache || !isFiniteNumber(cache.hitPct)) {
      return isZh ? '暂无会话缓存命中数据' : 'No session cache data yet';
    }
    var pct = formatPct(cache.hitPct);
    if (isZh) {
      return '会话累计缓存命中率 ' + pct + '：缓存读取 ' + formatInt(cache.cacheReadTokens)
        + ' / 输入 ' + formatInt(cache.totalInputTokens) + ' tokens · '
        + formatInt(cache.calls) + ' 次调用（加权，不含输出）';
    }
    return 'Session weighted cache hit rate ' + pct + ': cache read ' + formatInt(cache.cacheReadTokens)
      + ' / input ' + formatInt(cache.totalInputTokens) + ' tokens · '
      + formatInt(cache.calls) + ' calls (output excluded)';
  }

  function setText(root, selector, value) {
    var node = root.querySelector(selector);
    if (node && node.textContent !== value) node.textContent = value;
  }

  function render() {
    if (destroyed) return;
    if (!mountedBars.length) ensureMounted();
    var currentCid = readConversationId();
    var validPayload = Boolean(payload && payload.conversationId && payload.conversationId === currentCid);
    var speed = validPayload && payload.speed && isFiniteNumber(payload.speed.tps) && payload.speed.tps > 0
      ? payload.speed
      : null;
    var cache = validPayload && payload.cache && isFiniteNumber(payload.cache.hitPct)
      ? payload.cache
      : null;

    var isZh = currentLanguage().indexOf('zh') === 0;
    var cacheLabel = isZh ? '缓存命中' : 'Cache hit';
    var speedText = formatSpeed(speed ? speed.tps : null);
    var cacheText = cache ? formatPct(cache.hitPct) : '—';
    var speedTitle = buildSpeedTitle(speed, isZh);
    var cacheTitle = buildCacheTitle(cache, isZh);
    var aria = isZh
      ? '输出速度 ' + speedText + '，' + cacheLabel + ' ' + cacheText
      : 'Output speed ' + speedText + ', ' + cacheLabel + ' ' + cacheText;

    for (var i = 0; i < mountedBars.length; i++) {
      var bar = mountedBars[i];
      if (!bar.isConnected) continue;
      setText(bar, '[data-xray-cb="speed"]', speedText);
      setText(bar, '[data-xray-cb="cache-label"]', cacheLabel);
      setText(bar, '[data-xray-cb="cache"]', cacheText);
      var speedGroup = bar.querySelector('[data-xray-cb-group="speed"]');
      var cacheGroup = bar.querySelector('[data-xray-cb-group="cache"]');
      if (speedGroup && speedGroup.getAttribute('title') !== speedTitle) speedGroup.setAttribute('title', speedTitle);
      if (cacheGroup && cacheGroup.getAttribute('title') !== cacheTitle) cacheGroup.setAttribute('title', cacheTitle);
      if (bar.getAttribute('aria-label') !== aria) bar.setAttribute('aria-label', aria);
      var ready = speed || cache ? 'true' : 'false';
      if (bar.getAttribute('data-xray-cb-ready') !== ready) bar.setAttribute('data-xray-cb-ready', ready);
      var state = speed && cache ? 'ready' : ((speed || cache) ? 'partial' : 'waiting');
      if (bar.getAttribute('data-xray-cb-state') !== state) bar.setAttribute('data-xray-cb-state', state);
    }
  }

  function update(nextPayload) {
    if (destroyed) return null;
    payload = nextPayload && typeof nextPayload === 'object' ? nextPayload : null;
    api.__lastPayload = payload;
    ensureMounted();
    render();
    return readConversationId();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    var bars = document.querySelectorAll('.' + BAR_CLASS + ', #' + BAR_ID);
    for (var i = 0; i < bars.length; i++) bars[i].remove();
    var style = document.getElementById(STYLE_ID);
    if (style) style.remove();
    mountedBars = [];
    barsBySurface = new WeakMap();
    if (window[GLOBAL_KEY] === api) {
      try { delete window[GLOBAL_KEY]; } catch (e) { window[GLOBAL_KEY] = undefined; }
    }
  }

  var api = {
    version: VERSION,
    update: update,
    destroy: destroy,
    mount: ensureMounted,
    readConversationId: readConversationId,
    __lastPayload: null,
  };

  window[GLOBAL_KEY] = api;
  try {
    ensureMounted();
    render();
    heartbeat = setInterval(function () {
      if (destroyed) return;
      try {
        ensureMounted();
        render();
      } catch (e) {}
    }, HEARTBEAT_MS);
  } catch (e) {}
  return true;
})();
