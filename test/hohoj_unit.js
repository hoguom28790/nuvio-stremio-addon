// HoHoJ list parsing: the card is `class="video-item"` since 2026-12 (before: `class="video-item col-3"`): node test/hohoj_unit.js
const assert = require('assert');
const h = require('../src/scrapers/hohoj');

const NEW = `<div class="video-list"><div class="video-item"> <a href="/lang_en/video?id=44775"> <div class="hh-thumb"> <img src="https://cdn-1.ggjav.com/media/video/small_306814.jpg" alt="" onerror="this.onerror=null;" decoding="async"> <div class="video-item-badge video-item-badge--sub">Chinese Sub</div> </div> <div class="video-item-title">VENX-356 A climax &amp; more </div> <div class="video-item-rating"> <span><i class="fa-regular fa-eye"></i><span>957.5 k</span></span> </div> </a> </div><div class="video-item"> <a href="/lang_en/video?id=8027"> <div class="hh-thumb"><img src="https://cdn-1.ggjav.com/media/video/small_111.jpg" alt=""></div> <div class="video-item-title">HOKS-092 Mom </div> </a> </div></div>`;
const OLD = `<div class="video-item col-3"><a href="/video?id=5000"><img src="https://cdn-1.ggjav.com/media/video/small_9.jpg" alt="T"><div class="video-item-title">Old title</div></a></div>`;

const a = h.parseList(NEW);
assert.deepStrictEqual(a.map(i => [i.id, i.title, i.poster]), [
    ['44775', 'VENX-356 A climax & more', 'https://cdn-1.ggjav.com/media/video/large_306814.jpg'],
    ['8027', 'HOKS-092 Mom', 'https://cdn-1.ggjav.com/media/video/large_111.jpg']
]);
assert.deepStrictEqual(h.parseList(OLD).map(i => [i.id, i.title]), [['5000', 'Old title']]);
assert.deepStrictEqual(h.parseList('<html>nothing</html>'), []);
console.log('hohoj_unit OK');
