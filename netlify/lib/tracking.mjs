// Every signal the game sends, in one place. Pure data, no imports: the
// Backroom's Tracking page imports a verbatim copy (staged into
// public/backroom/js/tracking.mjs by tools/stage.mjs), and
// tools/backroom-smoke.mjs checks each entry against the code it points at —
// so the documentation can't drift from what actually fires.
//
// Entry shape:
//   id        stable key
//   area      'Play' | 'Social' | 'Content & sponsors' | 'Reliability'
//   label     human name of the signal
//   when      when it fires, in plain words
//   where     { file, fn } — fn is a string that appears verbatim in file
//   internal  events.kind sent to /api/event, 'rounds table' (arrives with the
//             round via /api/sync), a 'neterr_*' family, or null
//   ga4       { name, params[], auto? } sent to GA4 (when a Measurement ID is set), or
//             null; auto = gtag sends it itself
//   reports   where the signal is used: 'Page · Metric'
//   notes     optional detail

export const AREAS = ['Play', 'Social', 'Content & sponsors', 'Reliability'];

export const TRACKING = [
  // ── Play ──────────────────────────────────────────────────────────────────
  {
    id: 'app_open', area: 'Play', label: 'App opened',
    when: 'First launch of the day on this device, 1.2 s after the first paint.',
    where: { file: 'index.html', fn: 'trackOpen' },
    internal: 'open',
    ga4: { name: 'session_start', params: [], auto: true },
    reports: ['GA4 · Users', 'GA4 · Sessions'],
    notes: 'The internal beacon fires once per day per device (links.pinged). GA4 sends session_start on its own with the first event of a session; nothing extra is fired for it.',
  },
  {
    id: 'tab_view', area: 'Play', label: 'Tab viewed',
    when: 'The player switches to Today, Club or You (and once at boot for Today). A re-tap of the open tab is not a second view.',
    where: { file: 'index.html', fn: 'goTab' },
    internal: null,
    ga4: { name: 'page_view', params: ['page_title', 'page_location'] },
    reports: ['GA4 · Pages and screens'],
    notes: 'Virtual page views: /#today, /#club, /#you. Starting a round also sends /#play from startCourse, so in-round events are attributed to the play screen.',
  },
  {
    id: 'round_start', area: 'Play', label: 'Round started',
    when: 'A counting round of a day is started fresh.',
    where: { file: 'index.html', fn: 'startCourse' },
    internal: 'round_start',
    ga4: { name: 'level_start', params: ['level_name', 'day', 'mode'] },
    reports: ['Dashboard · Completion', 'Analytics · Starts', 'Analytics · Completion'],
    notes: 'mode = daily. level_name is the course name.',
  },
  {
    id: 'round_resume', area: 'Play', label: 'Round resumed',
    when: 'A counting round left mid-way is picked back up.',
    where: { file: 'index.html', fn: 'startCourse' },
    internal: 'round_resume',
    ga4: { name: 'level_start', params: ['level_name', 'day', 'mode'] },
    reports: ['GA4 · Events'],
    notes: 'mode = resume. Not counted as a start in completion.',
  },
  {
    id: 'practice_start', area: 'Play', label: 'Practice or demo started',
    when: 'A replay of a finished day, or the newsroom demo, is started.',
    where: { file: 'index.html', fn: 'startCourse' },
    internal: 'practice_start',
    ga4: { name: 'level_start', params: ['level_name', 'day', 'mode'] },
    reports: ['GA4 · Events'],
    notes: 'mode = practice, or demo for the newsroom demo (which has no day).',
  },
  {
    id: 'hole_complete', area: 'Play', label: 'Hole finished',
    when: 'The last word of a hole is solved and the hole card opens.',
    where: { file: 'index.html', fn: 'endHole' },
    internal: 'rounds table',
    ga4: { name: 'hole_complete', params: ['day', 'hole_number', 'strokes', 'par', 'result', 'mode'] },
    reports: ['Day · Hole stats'],
    notes: 'Internally each hole lives in rounds.marks and reaches the server with the finished round. result is albatross, eagle, birdie, par, bogey, double_bogey or triple_bogey_plus.',
  },
  {
    id: 'round_complete', area: 'Play', label: 'Round finished',
    when: 'The scorecard opens at the end of a course (counting, practice or demo).',
    where: { file: 'index.html', fn: 'endCourse' },
    internal: 'rounds table',
    ga4: { name: 'level_end', params: ['level_name', 'day', 'success', 'score', 'strokes', 'par', 'mode'] },
    reports: ['Dashboard · Rounds played', 'Dashboard · Rounds today', 'Dashboard · Completion', 'Analytics · Plays', 'Analytics · Completion', 'Day · Plays'],
    notes: 'score is strokes minus par. The counting round is stored in rounds via /api/sync (first round of the day wins).',
  },
  {
    id: 'score_posted', area: 'Play', label: 'Score posted',
    when: 'A counting round is saved for the first time (not replays or the demo).',
    where: { file: 'index.html', fn: 'endCourse' },
    internal: 'rounds table',
    ga4: { name: 'post_score', params: ['score', 'level'] },
    reports: ['GA4 · Events'],
    notes: 'score is total strokes; level is the day.',
  },
  {
    id: 'buy_letter', area: 'Play', label: 'Letter bought',
    when: 'The player pays a stroke to reveal the next letter.',
    where: { file: 'index.html', fn: "$('#buy').onclick" },
    internal: null,
    ga4: { name: 'buy_letter', params: ['day', 'hole_number', 'mode'] },
    reports: ['GA4 · Events'],
    notes: 'Totals per player also live in rounds.marks (b).',
  },
  {
    id: 'guess_miss', area: 'Play', label: 'Wrong guess',
    when: 'A full-length guess is wrong (a free letter is gifted if one is left).',
    where: { file: 'index.html', fn: 'reject' },
    internal: null,
    ga4: { name: 'guess_miss', params: ['day', 'hole_number', 'mode'] },
    reports: ['GA4 · Events'],
    notes: 'The guess itself is never sent.',
  },
  {
    id: 'typo_prompt', area: 'Play', label: 'Typo check',
    when: 'A wrong guess is not in the dictionary: the "is that a word?" sheet opens, then the player fixes it or submits anyway.',
    where: { file: 'index.html', fn: 'askWord' },
    internal: null,
    ga4: { name: 'typo_prompt', params: ['action'] },
    reports: ['GA4 · Events'],
    notes: 'action = shown, fixed or submitted. The word is never sent.',
  },
  {
    id: 'streak', area: 'Play', label: 'Streak shown',
    when: 'A streak of one day or more is drawn (Today, Club or the scorecard). Once per day per device.',
    where: { file: 'index.html', fn: 'streakHTML' },
    internal: null,
    ga4: { name: 'streak', params: ['length'] },
    reports: ['GA4 · Events'],
  },
  {
    id: 'notifications', area: 'Play', label: 'Daily reminder toggled',
    when: 'The player turns the 9 a.m. reminder on (after permission is granted and saved) or off.',
    where: { file: 'index.html', fn: 'toggleRemind' },
    internal: null,
    ga4: { name: 'notifications', params: ['enabled'] },
    reports: ['GA4 · Events'],
    notes: 'The subscription itself is stored in push_subs.',
  },

  // ── Social ────────────────────────────────────────────────────────────────
  {
    id: 'share_card', area: 'Social', label: 'Scorecard shared',
    when: 'Copy to clipboard or the share sheet on the scorecard share sheet.',
    where: { file: 'index.html', fn: "$('#share-copy').onclick" },
    internal: 'share_card',
    ga4: { name: 'share', params: ['method', 'content_type', 'item_id'] },
    reports: ['GA4 · Events'],
    notes: "Also $('#share-native').onclick. method = copy or native; content_type = scorecard; item_id is the day.",
  },
  {
    id: 'share_code', area: 'Social', label: 'Friend code shared',
    when: 'The copy-code button or Invite a friend on the Club tab.',
    where: { file: 'index.html', fn: 'renderClub' },
    internal: 'share_code',
    ga4: { name: 'share', params: ['method', 'content_type'] },
    reports: ['GA4 · Events'],
    notes: 'content_type = invite. The code itself is never sent.',
  },
  {
    id: 'join_group', area: 'Social', label: 'Friend added',
    when: 'A friend code is added on the Club tab, or an invite link adds one at boot.',
    where: { file: 'index.html', fn: 'renderClub' },
    internal: null,
    ga4: { name: 'join_group', params: ['group_id', 'method'] },
    reports: ['GA4 · Events'],
    notes: "group_id = club; method = code or invite_link (afterBoot). Friendships themselves live in the friendships table.",
  },
  {
    id: 'nudge', area: 'Social', label: 'Nudge sent',
    when: 'The player taps a nudge on a friend who has not played today (opens the SMS composer).',
    where: { file: 'index.html', fn: 'renderClub' },
    internal: 'nudge',
    ga4: { name: 'nudge', params: [] },
    reports: ['GA4 · Events'],
  },
  {
    id: 'drill_down', area: 'Social', label: 'Club day opened',
    when: 'A day in the Club scorecard grid is opened.',
    where: { file: 'index.html', fn: 'renderClub' },
    internal: 'drill_down',
    ga4: { name: 'select_content', params: ['content_type', 'content_id'] },
    reports: ['GA4 · Events'],
    notes: 'content_type = club_day; content_id is the day.',
  },
  {
    id: 'sign_up', area: 'Social', label: 'Email claimed',
    when: 'The player saves an email so the card follows them (You tab or the name sheet).',
    where: { file: 'index.html', fn: 'renderYou' },
    internal: null,
    ga4: { name: 'sign_up', params: ['method'] },
    reports: ['GA4 · Events'],
    notes: "Also $('#me-save').onclick. method = email; the address is never sent.",
  },
  {
    id: 'login', area: 'Social', label: 'Signed in',
    when: 'The player signs in on another device with email and code.',
    where: { file: 'index.html', fn: 'renderYou' },
    internal: null,
    ga4: { name: 'login', params: ['method'] },
    reports: ['GA4 · Events'],
    notes: 'method = email.',
  },

  // ── Content & sponsors ────────────────────────────────────────────────────
  {
    id: 'nod_click', area: 'Content & sponsors', label: 'Nod clicked',
    when: 'The player opens a newsroom nod on a hole card.',
    where: { file: 'index.html', fn: 'endHole' },
    internal: 'nod_click',
    ga4: { name: 'select_content', params: ['content_type', 'content_id', 'hole_number', 'nod_type'] },
    reports: ['Dashboard · Nod clicks', 'Analytics · Nod clicks'],
    notes: 'content_type = nod; content_id is the day; nod_type = listen, read or watch.',
  },
  {
    id: 'sponsor_view', area: 'Content & sponsors', label: 'Sponsor logo seen',
    when: "The day's sponsor logo loads on the Today card. Once per day per device.",
    where: { file: 'index.html', fn: 'showSponsor' },
    internal: 'sponsor_view',
    ga4: { name: 'view_promotion', params: ['promotion_id', 'promotion_name', 'creative_slot', 'item_id', 'items'] },
    reports: ['Sponsors · Views', 'Sponsors · CTR'],
    notes: 'promotion_id is the sponsor id; creative_slot = home; item_id is the day; items carries one entry with the same fields for GA4 promotion reports.',
  },
  {
    id: 'sponsor_click', area: 'Content & sponsors', label: 'Sponsor logo clicked',
    when: 'The player taps the sponsor logo (when it has a link).',
    where: { file: 'index.html', fn: 'showSponsor' },
    internal: 'sponsor_click',
    ga4: { name: 'select_promotion', params: ['promotion_id', 'promotion_name', 'creative_slot', 'item_id', 'items'] },
    reports: ['Sponsors · Clicks', 'Sponsors · CTR'],
  },

  // ── Reliability ───────────────────────────────────────────────────────────
  {
    id: 'net_error', area: 'Reliability', label: 'Network failure reported',
    when: 'A request timed out or found the phone offline; reported on the next successful sync (last five kept).',
    where: { file: 'index.html', fn: 'NET.sync' },
    internal: 'neterr_*',
    ga4: { name: 'exception', params: ['description', 'fatal'] },
    reports: ['GA4 · Events'],
    notes: 'kind / description = neterr_<timeout|offline>_<op>, e.g. neterr_timeout_sync; fatal = false.',
  },
];

// The Backroom's own reports and exactly what feeds them.
// metrics: { name, def, src } — src is the table or event the number reads.
export const REPORTS = [
  {
    id: 'dashboard', name: 'Dashboard', href: '#/',
    sources: ['players', 'rounds', 'events'],
    metrics: [
      { name: 'Players', def: 'Every player profile ever created.', src: 'players' },
      { name: 'Active players', def: 'Players whose last sync was in the last 7 days.', src: 'players.seen_at' },
      { name: 'Rounds today', def: 'Finished rounds for today’s puzzle (US Eastern).', src: 'rounds' },
      { name: 'Rounds', def: 'Finished rounds for the last 7 puzzle days.', src: 'rounds' },
      { name: 'Completion', def: 'Rounds ÷ round_start events, last 7 puzzle days, capped at 100%. Resumes and practice rounds are not starts.', src: 'rounds, events' },
      { name: 'Nod clicks', def: 'nod_click events in the last 7 days.', src: 'events' },
      { name: 'Rounds played chart', def: 'Finished rounds per puzzle day, last 14 days.', src: 'rounds' },
    ],
  },
  {
    id: 'analytics', name: 'Analytics', href: '#/analytics',
    sources: ['rounds', 'events'],
    metrics: [
      { name: 'Plays', def: 'Finished rounds per puzzle day in the range.', src: 'rounds' },
      { name: 'Players', def: 'Distinct players with a finished round in the range.', src: 'rounds.player_id' },
      { name: 'Starts', def: 'round_start events per puzzle day.', src: 'events' },
      { name: 'Completion rate', def: 'Plays ÷ starts for the same days, capped at 100%.', src: 'rounds, events' },
      { name: 'Average vs par', def: 'Mean of strokes − par across finished rounds.', src: 'rounds' },
      { name: 'Under par', def: 'Finished rounds where strokes < par.', src: 'rounds' },
      { name: 'Nod clicks', def: 'nod_click events, counted by puzzle day.', src: 'events' },
      { name: 'Nod click rate', def: 'Nod clicks ÷ plays.', src: 'events, rounds' },
    ],
  },
  {
    id: 'sponsors', name: 'Sponsors report', href: '#/sponsors',
    sources: ['events', 'sponsorships'],
    metrics: [
      { name: 'Views', def: 'sponsor_view events on days this placement won the home slot. The game sends one per device per day.', src: 'events' },
      { name: 'Clicks', def: 'sponsor_click events on those same days.', src: 'events' },
      { name: 'CTR', def: 'Clicks ÷ views.', src: 'events' },
      { name: 'Days won', def: 'Days in the run where this placement was the one shown.', src: 'sponsorships' },
    ],
  },
  {
    id: 'day', name: 'Day stats', href: '#/calendar',
    sources: ['rounds'],
    metrics: [
      { name: 'Plays', def: 'Finished rounds for that puzzle day.', src: 'rounds' },
      { name: 'Average vs par', def: 'Mean of strokes − par for that day.', src: 'rounds' },
      { name: 'Hole stats', def: 'Per hole, average and worst strokes (guesses + bought letters) from each round’s marks.', src: 'rounds.marks' },
    ],
  },
];
