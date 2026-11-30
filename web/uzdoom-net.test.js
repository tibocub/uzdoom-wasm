// node web/uzdoom-net.test.js
const assert = require('node:assert');
const { validGame, match, engineArgs } = require('./uzdoom-net.js');

const hash = 'a'.repeat(64);
const game = { id: 'deadbeef01', mode: 'deathmatch', skill: 3, map: 'MAP01', build: 'x', players: 1, files: [{ name: 'doom2.wad', hash }] };
assert(validGame(game));
// nothing from a peer may become another argument
for (const bad of [{ map: '-file x' }, { skill: '3' }, { skill: 9 }, { mode: 'x' }, { files: [] }, { files: [{ name: 'x', hash: 'bundled:../etc' }] }, { id: '../x' }]) {
  assert(!validGame(Object.assign({}, game, bad)), JSON.stringify(bad));
}
const have = [{ hash: 'b', name: 'mod' }, { hash: 'a', name: 'iwad' }];
assert.deepStrictEqual(match([{ hash: 'a', name: 'doom2' }, { hash: 'b', name: 'mod' }], have), { files: [have[1], have[0]], missing: [] });
assert.deepStrictEqual(match([{ hash: 'c', name: 'other.wad' }], have).missing, ['other.wad']);
assert.deepStrictEqual(engineArgs(game, 1, 2, 7), ['-webnet', '1', '2', '-rngseed', '7', '-skill', '3', '-noautoload', '-deathmatch', '+map', 'MAP01']);
console.log('ok');
