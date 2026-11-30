// Multiplayer over HyperBrowser's live rooms (hyper.room): a lobby that agrees on files and rules, then carries
// the engine's packets. Elsewhere (no hyper.room) the panel stays hidden.
(function (root) {
  'use strict';

  const MAX_PLAYERS = 8;
  const RE_ID = /^[a-z0-9]{8,16}$/;
  const RE_HASH = /^(bundled:freedoom[12]\.wad|[0-9a-f]{64})$/;
  const RE_MAP = /^[A-Za-z0-9_]{0,8}$/;

  // ---- What peers say is untrusted, and ends up on the command line -------

  function validGame(m) {
    return !!m && RE_ID.test(m.id) && (m.mode === 'coop' || m.mode === 'deathmatch') &&
      Number.isInteger(m.skill) && m.skill >= 1 && m.skill <= 5 && typeof m.map === 'string' && RE_MAP.test(m.map) &&
      typeof m.build === 'string' && Number.isInteger(m.players) && m.players >= 1 && m.players <= MAX_PLAYERS &&
      Array.isArray(m.files) && m.files.length >= 1 && m.files.length <= 32 &&
      m.files.every((f) => !!f && typeof f.name === 'string' && f.name.length <= 128 && RE_HASH.test(f.hash));
  }

  // The player's own files in the host's order; the ones they haven't picked are `missing`.
  function match(wanted, have) {
    const found = wanted.map((w) => have.find((h) => h.hash === w.hash));
    return { files: found, missing: wanted.filter((w, i) => !found[i]).map((w) => w.name) };
  }

  function engineArgs(game, you, count, seed) {
    const args = ['-webnet', String(you), String(count), '-rngseed', String(seed), '-skill', String(game.skill), '-noautoload'];
    if (game.mode === 'deathmatch') args.push('-deathmatch');
    if (game.map) args.push('+map', game.map);
    return args;
  }

  if (typeof module !== 'undefined') { module.exports = { validGame, match, engineArgs }; return; }

  const hyper = root.hyper;
  const launcher = root.UZDoomLauncher;
  const $ = (id) => document.getElementById(id);
  if (!hyper || !hyper.room || !launcher) return;
  $('netPanel').hidden = false;

  const encode = (m) => new TextEncoder().encode(JSON.stringify(m));
  const decode = (d) => { try { return JSON.parse(new TextDecoder().decode(d)); } catch (e) { return null; } };
  const say = (text) => { $('netStatus').textContent = text; };
  const quiet = (p) => p.catch((e) => say(e.message || String(e)));

  const games = new Map(); // host device -> what it offers
  let lobby = null;
  let build = '';
  let hosting = null; // { game, files, guests: [device], room }
  let joined = null;  // { host: device, game, files, room }
  let match_ = null;  // once started: { room, players: [device], you }

  async function sha256(data) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function chosenFiles() {
    const out = [];
    const { iwad, mods } = launcher.chosen();
    for (const f of [iwad, ...mods]) {
      if (!f) continue;
      if (f.bundled) out.push({ name: f.bundled, hash: 'bundled:' + f.bundled, file: f });
      else if (f.data) out.push({ name: f.name, hash: f.hash || (f.hash = await sha256(f.data)), file: f });
      else throw new Error('Pick ' + f.name + ' with the file tiles to play it with others.');
    }
    return out;
  }

  // ---- Lobby ---------------------------------------------------------------

  async function open() {
    if (lobby) return;
    $('netOpenBtn').disabled = true;
    try {
      const wasm = await (await fetch('uzdoom.wasm')).arrayBuffer();
      build = (await sha256(wasm)).slice(0, 16);
      lobby = hyper.room('lobby', onLobby);
      await lobby.joined;
    } catch (e) {
      lobby = null;
      $('netOpenBtn').disabled = false;
      throw e;
    }
    $('netOpenBtn').hidden = true;
    $('netControls').hidden = false;
    say('In the lobby. Pick your game files above, then host or join.');
    render();
  }

  function offer(to) {
    if (!hosting) return;
    const g = Object.assign({ t: 'game', players: hosting.guests.length + 1 }, hosting.game);
    quiet(lobby.send(encode(g), to));
  }

  function onLobby(e) {
    if (e.type === 'join') { offer(e.device); return; }
    if (e.type === 'leave') { games.delete(e.device); drop(e.device); render(); return; }
    const m = decode(e.data);
    if (!m) return;
    if (m.t === 'game' && validGame(m)) { games.set(e.device, m); render(); }
    if (m.t === 'closed') {
      games.delete(e.device);
      if (joined && joined.host === e.device && !match_) { leaveGame(); say('The host closed that game.'); }
      render();
    }
    if (m.t === 'join' && hosting && !match_ && m.id === hosting.game.id && !hosting.guests.includes(e.device)) {
      if (hosting.guests.length + 1 >= MAX_PLAYERS) return;
      hosting.guests.push(e.device);
      offer();
      render();
    }
    if (m.t === 'leave' && hosting && !match_) drop(e.device);
    if (m.t === 'start' && joined && e.device === joined.host && !match_) onStart(m);
  }

  function drop(device) {
    if (!hosting || match_ || !hosting.guests.includes(device)) return;
    hosting.guests = hosting.guests.filter((d) => d !== device);
    offer();
    render();
  }

  async function host() {
    const files = await chosenFiles();
    if (!files.length) throw new Error('Pick the game files first (or "Use bundled Freedoom").');
    const map = $('netMap').value.trim();
    if (!RE_MAP.test(map)) throw new Error('A map name is like MAP01 or E1M1.');
    const game = {
      id: Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join(''),
      mode: $('netMode').value, skill: Number($('netSkill').value), map, build,
      files: files.map(({ name, hash }) => ({ name, hash }))
    };
    leaveGame();
    const room = hyper.room('game-' + game.id, onGame);
    await room.joined;
    hosting = { game, files, guests: [], room };
    offer();
    say('Hosting. Start when everyone is in.');
    render();
  }

  async function join(device) {
    const game = games.get(device);
    if (!game) return;
    if (game.build !== build) throw new Error('That game runs another version of this app. Reload both.');
    const m = match(game.files, await chosenFiles());
    if (m.missing.length) throw new Error('First pick these files above (the same versions): ' + m.missing.join(', '));
    leaveGame();
    const room = hyper.room('game-' + game.id, onGame);
    await room.joined;
    joined = { host: device, game, files: m.files, room };
    await lobby.send(encode({ t: 'join', id: game.id }), device);
    say('Joined. Waiting for the host to start.');
    render();
  }

  function leaveGame() {
    if (hosting) { quiet(lobby.send(encode({ t: 'closed' }))); hosting.room.leave(); }
    if (joined) { quiet(lobby.send(encode({ t: 'leave' }), joined.host)); joined.room.leave(); }
    hosting = joined = null;
  }

  // ---- Start and play ------------------------------------------------------

  async function start() {
    if (!hosting || !hosting.guests.length || match_) return;
    const { game, files, guests, room } = hosting;
    const seed = crypto.getRandomValues(new Uint32Array(1))[0] >>> 1;
    const count = guests.length + 1;
    match_ = { room, players: [null, ...guests], you: 0 };
    await Promise.all(guests.map((d, i) => lobby.send(encode({ t: 'start', id: game.id, you: i + 1, seed, players: match_.players }), d)));
    quiet(lobby.send(encode({ t: 'closed' })));
    play(game, files, 0, count, seed);
  }

  function onStart(m) {
    const p = m.players;
    if (m.id !== joined.game.id || !Array.isArray(p) || p.length < 2 || p.length > MAX_PLAYERS) return;
    if (!Number.isInteger(m.you) || m.you < 1 || m.you >= p.length || !Number.isInteger(m.seed) || m.seed < 0) return;
    if (!p.slice(1).every((d) => typeof d === 'string')) return;
    // we know the host as the one who sent this
    match_ = { room: joined.room, players: [joined.host, ...p.slice(1)], you: m.you };
    play(joined.game, joined.files, m.you, p.length, m.seed);
  }

  const early = []; // packets that arrived before the engine ran
  let running = false;

  function deliver(player, data) {
    root.Module.ccall('uzdoom_net_packet', null, ['number', 'array', 'number'], [player, data, data.length]);
  }

  function receive(player, data) {
    if (running) deliver(player, data);
    else if (early.length < 4096) early.push([player, data]);
  }

  function onGame(e) {
    if (!match_) return;
    const player = match_.players.indexOf(e.device);
    if (player < 0 || player === match_.you) return;
    if (e.type === 'message' && e.data.length) receive(player, e.data);
    if (e.type === 'leave') receive(player, new Uint8Array([0x80])); // the engine's "this player quit"
  }

  function play(game, files, you, count, seed) {
    root.Module.netSend = (player, data) => {
      const device = match_.players[player];
      if (device) match_.room.send(data, device).catch(() => {}); // a lost packet is the netcode's to resend
    };
    root.Module.netStarted = () => {
      running = true;
      for (const [player, data] of early.splice(0)) deliver(player, data);
    };
    say('Starting…');
    launcher.launch(files.map((f) => f.file), engineArgs(game, you, count, seed));
  }

  // ---- Page ----------------------------------------------------------------

  function button(text, onclick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn';
    b.textContent = text;
    b.addEventListener('click', () => quiet(Promise.resolve().then(onclick)));
    return b;
  }

  function render() {
    const list = $('netGames');
    list.replaceChildren();
    const row = (text, ...buttons) => {
      const div = document.createElement('div');
      div.className = 'btn-row';
      const span = document.createElement('span');
      span.textContent = text;
      div.append(span, ...buttons);
      list.append(div);
    };
    const describe = (g, players) => (g.mode === 'coop' ? 'Co-op' : 'Deathmatch') + ', skill ' + g.skill +
      (g.map ? ', ' + g.map : '') + ', ' + g.files.map((f) => f.name).join(' + ') + ', ' + players + ' player(s)';
    if (hosting) {
      const go = button('Start', start);
      go.disabled = !hosting.guests.length;
      row('Your game: ' + describe(hosting.game, hosting.guests.length + 1), go, button('Cancel', () => { leaveGame(); say('Cancelled.'); render(); }));
    }
    for (const [device, g] of games) {
      const mine = joined && joined.host === device;
      row(describe(g, g.players), mine
        ? button('Leave', () => { leaveGame(); say('Left.'); render(); })
        : button('Join', () => join(device)));
    }
    if (!hosting && !games.size) row('No games yet.');
  }

  $('netOpenBtn').addEventListener('click', () => quiet(open()));
  $('netHostBtn').addEventListener('click', () => quiet(host()));
})(typeof window !== 'undefined' ? window : globalThis);
