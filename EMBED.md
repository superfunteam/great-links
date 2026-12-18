# Putting Great Links on your site or in your app

Great Links is embedded as an **iframe that a small script writes for you**. The script sizes
the game to the screen, keeps players' streaks safe, and tells your page what players do.

`GAME` below is the game's address. Today that is `https://great-links.superfun.games`.

## On a web page

Paste this where the game should appear (in Grove, an HTML embed module):

```html
<div data-great-links></div>
<script async src="https://great-links.superfun.games/embed.js"></script>
```

That is the whole integration. A demo host page is at `GAME/embed-demo.html`.

Give the game a page of its own, or a spot near the top of one. It is a full-screen game with
its own keyboard, so it takes about one screen of height.

### Options

Set these as attributes on the `<div>`:

| Attribute | Default | What it does |
|---|---|---|
| `data-height` | `fit` | `fit` gives the game the screen height left under your header (between 560 and 920 pixels). Or set a fixed height in pixels, such as `760`. |
| `data-top-offset` | `0` | Height in pixels of a sticky header on your page, so the game is never hidden under it. |
| `data-max-width` | `640px` | Widest the game gets. `none` fills its container. |
| `data-share-url` | this page | The address that shared scores and invites send people to. Defaults to the page's canonical link. |
| `data-datalayer` | `off` | `on` pushes each game event to `window.dataLayer` (Google Tag Manager) as `{event: 'great_links', gl_event: …}`. |
| `data-storage` | `on` | `off` stops the script keeping a copy of the player's account on your page (see Streaks below). |
| `data-title` | Great Links, a daily word game | The frame's accessible name. |

### Events

The `<div>` fires a `greatlinks` event for everything a player does. It bubbles, so you can
listen on `document`:

```js
document.addEventListener('greatlinks', (e) => {
  // e.detail = { name: 'level_end', params: { level_name, day, score, strokes, par, … } }
});
```

Useful names: `ready`, `level_start` (round begun), `level_end` (round finished), `share`,
`sign_up`, `view_promotion` and `select_promotion` (sponsor shown and clicked). The full list
is on the Tracking page of the Backroom. Parameters never contain an email address.

### Invite links

A player's invite link is your page's address with `?gl=CODE` added. The script reads that
and hands the code to the game, so there is nothing to do, as long as your page keeps query
parameters when it loads.

### If your CMS strips scripts

A plain iframe also works:

```html
<iframe src="https://great-links.superfun.games/?embed=1&host=https%3A%2F%2Fwww.example.org%2Fgreat-links"
        title="Great Links, a daily word game" allow="web-share; clipboard-write"
        style="width:100%;max-width:640px;height:760px;border:0;display:block;margin:0 auto"></iframe>
```

`host` is the address of your page, URL-encoded; shared scores link to it. Without the script
there are no events, no automatic sizing and no streak backup.

## Streaks, and why a subdomain is better

Browsers treat a frame from another site as a third party. Safari, on iPhone and Mac, keeps a
third party's saved data only until the browser is closed. Left alone, an iPhone player would
lose their streak and their club most days.

Two things prevent that:

1. **The script keeps a copy of the player's account on your page** (in your site's own
   `localStorage`, under `great-links:account`: a four-character player code, a device token
   and a display name). When the game starts empty-handed it asks for the copy and the
   player's rounds come back from our server. This works today, with no setup. The token only
   lets that device post that player's scores; it is not a login to anything else.
2. **Better: serve the game from your own domain**, for example `games.michiganpublic.org`.
   A subdomain of your site is first-party, so nothing is cleared or partitioned and no copy
   is needed. It takes one DNS record on your side (a CNAME to `great-links.netlify.app`) and
   a domain alias on ours. Then use that address in place of `great-links.superfun.games` in
   the snippet. Tell us before switching: players' saved data does not move between addresses
   by itself, so switch before launch, not after.

## In a mobile app

Open the game **as its own page in a web view**. Do not put it in an iframe inside a web view.

```
https://great-links.superfun.games/?embed=1
```

- Loaded this way the game is first-party, so streaks are kept like any website's data.
- **iOS (WKWebView):** use the default, persistent data store (not `nonPersistent()`).
- **Android (WebView):** call `settings.setDomStorageEnabled(true)` and
  `settings.setJavaScriptEnabled(true)`.
- Add `&host=` with a URL-encoded public address (for example your web page for the game) so
  shared scores link somewhere a friend can open.
- Daily reminder notifications are offered only where the browser supports them, so they do
  not appear in a web view or in a frame. Use your app's own notifications for that.
- If the app shows your normal website in a web view, the web page snippet above just works.

## What the frame can and cannot do

- It cannot read or change anything on your page, and your page's styles and scripts cannot
  affect it.
- It asks the browser for two permissions only: the share sheet and copy to clipboard.
- It does not ask for notifications when framed, and registers no service worker there.
- If Google Analytics is switched on for the game, it runs inside the frame under the game's
  own measurement ID. Your analytics get the events above.

## Who may embed

The game refuses to load in a frame on a site that is not on its list. The list is the
`frame-ancestors` line in `netlify.toml`: Michigan Public's site, the Grove CMS (for editor
previews), `*.superfun.games`, and `localhost` for developers. If your page sets a
Content-Security-Policy of its own, allow the game's address in `script-src` and `frame-src`.
