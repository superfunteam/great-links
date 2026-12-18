/*! Great Links embed loader. Docs: EMBED.md
 *
 *   <div data-great-links></div>
 *   <script async src="https://GAME-ADDRESS/embed.js"></script>
 *
 * Puts the game in an iframe (so nothing of ours can touch the host page, or
 * the other way round), sizes it to the screen, keeps a copy of the player's
 * account in the host page's own storage, and passes game events to the page.
 */
(function () {
  'use strict';
  var script = document.currentScript;
  var ORIGIN;
  try { ORIGIN = new URL(script.src).origin; } catch (e) { return; }
  var KEY = 'great-links:account';
  var CODE = /^[A-HJ-NP-Z2-9]{4}$/i;

  function opt(el, name, fallback) {
    var v = el.getAttribute('data-' + name);
    if (v == null && script) v = script.getAttribute('data-' + name);
    return v == null || v === '' ? fallback : v;
  }
  function store() { try { return window.localStorage; } catch (e) { return null; } }

  function mount(el, o) {
    if (!el || el.getAttribute('data-gl-mounted')) return null;
    o = o || {};
    el.setAttribute('data-gl-mounted', '1');

    // Where a shared score should send people: this page. A canonical link is
    // preferred, so tracking parameters on the visitor's URL aren't passed on.
    var canonical = document.querySelector('link[rel="canonical"]');
    var shareUrl = o.shareUrl || opt(el, 'share-url', (canonical && canonical.href) || (location.origin + location.pathname));
    var src = ORIGIN + '/?embed=1&host=' + encodeURIComponent(shareUrl);
    // an invite link is this page with ?gl=CODE; hand the code to the game
    try {
      var gl = new URLSearchParams(location.search).get('gl') || '';
      if (CODE.test(gl)) src += '&gl=' + gl.toUpperCase();
    } catch (e) {}

    var frame = document.createElement('iframe');
    frame.src = src;
    frame.title = o.title || opt(el, 'title', 'Great Links, a daily word game');
    frame.allow = 'web-share; clipboard-write; fullscreen';
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    frame.setAttribute('scrolling', 'auto');
    frame.style.cssText = 'display:block;width:100%;border:0;margin:0 auto;background:transparent;color-scheme:light';
    var maxWidth = o.maxWidth || opt(el, 'max-width', '640px');
    if (maxWidth !== 'none') frame.style.maxWidth = /^\d+$/.test(maxWidth) ? maxWidth + 'px' : maxWidth;

    // The game is a full-screen app with its own keyboard, so it wants a screen's
    // worth of height. "fit" gives it what is left under the page's header when
    // that is enough, or else one full screen (minus a sticky header).
    var height = String(o.height || opt(el, 'height', 'fit'));
    var sticky = parseInt(o.topOffset || opt(el, 'top-offset', '0'), 10) || 0;
    var MIN = 560, MAX = 920;
    function size() {
      if (height !== 'fit') { frame.style.height = /^\d+$/.test(height) ? height + 'px' : height; return; }
      var top = Math.max(0, Math.round(frame.getBoundingClientRect().top + (window.pageYOffset || 0)));
      var below = window.innerHeight - top;
      var off = below >= 620 ? top : sticky;
      var unit = window.CSS && CSS.supports && CSS.supports('height', '100dvh') ? 'dvh' : 'vh';
      frame.style.height = 'clamp(' + MIN + 'px, calc(100' + unit + ' - ' + off + 'px), ' + MAX + 'px)';
    }
    frame.style.scrollMarginTop = sticky + 'px';
    el.appendChild(frame);
    size();
    var lastW = window.innerWidth;
    window.addEventListener('resize', function () {
      // phones fire resize as the address bar slides; only a real change re-fits
      if (window.innerWidth !== lastW) { lastW = window.innerWidth; size(); }
    });
    window.addEventListener('load', size);

    var keep = (o.storage || opt(el, 'storage', 'on')) !== 'off';
    var toDataLayer = (o.dataLayer || opt(el, 'datalayer', 'off')) === 'on';

    function send(msg) {
      msg.source = 'great-links-host';
      try { frame.contentWindow.postMessage(msg, ORIGIN); } catch (e) {}
    }
    function emit(name, params) {
      var detail = { name: name, params: params || {} };
      try { el.dispatchEvent(new CustomEvent('greatlinks', { detail: detail, bubbles: true })); } catch (e) {}
      if (toDataLayer && Array.isArray(window.dataLayer)) {
        var row = { event: 'great_links', gl_event: name };
        for (var k in detail.params) row['gl_' + k] = detail.params[k];
        window.dataLayer.push(row);
      }
    }

    window.addEventListener('message', function (e) {
      if (e.origin !== ORIGIN || e.source !== frame.contentWindow) return;
      var d = e.data;
      if (!d || d.source !== 'great-links') return;
      var ls = keep ? store() : null;
      if (d.type === 'load') {
        var state = null;
        try { state = ls ? JSON.parse(ls.getItem(KEY) || 'null') : null; } catch (err) {}
        send({ type: 'state', state: state });
      } else if (d.type === 'save') {
        var s = d.state;
        if (ls && s && CODE.test(s.code || '') && typeof s.token === 'string' && s.token.length <= 200) {
          try { ls.setItem(KEY, JSON.stringify({ code: s.code, token: s.token, name: String(s.name || '').slice(0, 40) })); } catch (err) {}
        }
      } else if (d.type === 'ready') {
        emit('ready');
      } else if (d.type === 'event' && typeof d.name === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(d.name)) {
        // a round is starting: bring the whole board on screen
        if (d.name === 'level_start') {
          var r = frame.getBoundingClientRect();
          if (r.top < sticky - 4 || r.bottom > window.innerHeight + 4) {
            try { frame.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (err) { frame.scrollIntoView(true); }
          }
        }
        emit(d.name, d.params && typeof d.params === 'object' ? d.params : {});
      }
    });
    return frame;
  }

  function auto() {
    var els = document.querySelectorAll('[data-great-links], #great-links');
    if (!els.length && script && script.parentNode && !script.getAttribute('data-manual')) {
      var div = document.createElement('div');
      div.setAttribute('data-great-links', '');
      script.parentNode.insertBefore(div, script);
      els = [div];
    }
    for (var i = 0; i < els.length; i++) mount(els[i]);
  }

  window.GreatLinks = window.GreatLinks || { mount: mount, origin: ORIGIN };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto);
  else auto();
})();
