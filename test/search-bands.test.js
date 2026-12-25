import test from 'node:test';
import assert from 'node:assert/strict';
import { createSelection, sizeBands } from '../src/search-options.js';

test('超大目录：最大 50 个文件不扫描小文件，完整处理边界并列项', () => {
  const input = {type:'file', sortBy:'size', sortOrder:'desc', limit:50, includeMetadata:true};
  const selection = createSelection(input);
  const rows = Array.from({length:20000}, (_, i) => ({path:`item-${String(i).padStart(5,'0')}`, size:i < 60 ? 2**29 : 10}));
  let visited = 0;
  for (const {min, max} of sizeBands(input)) {
    for (const row of rows.slice().reverse()) {
      if (row.size < min || row.size > max) continue;
      selection.accept(row.path, {size:row.size,mtimeMs:1,isDirectory:()=>false});
      visited++;
    }
    if (selection.canStopAt(min)) break;
  }
  assert.equal(visited,60);
  const r = selection.finish();
  assert.equal(r.metadata.truncated,true);
  assert.deepEqual(r.content.split('\n').map(x=>JSON.parse(x).path), rows.slice(0,50).map(x=>x.path));
});

test('大小分段无重叠或缺口，精确满额和索引过期时继续验证', () => {
  for (const [minSize,maxSize] of [[0,0],[0,1024],[1023,1024],[1,2**32],[2**32,2**33]]) {
    const bands=[...sizeBands({minSize,maxSize})];
    assert.equal(bands[0].max,maxSize);
    assert.equal(bands.at(-1).min,minSize);
    for(let i=1;i<bands.length;i++) assert.equal(bands[i].max,bands[i-1].min-1);
  }
  const s=createSelection({limit:1,type:'file',sortBy:'size',sortOrder:'desc'});
  s.accept('one',{size:5,mtimeMs:0});
  assert.equal(s.canStopAt(5),false);
  s.accept('two',{size:2,mtimeMs:0});
  assert.equal(s.canStopAt(6),false);
  assert.equal(s.canStopAt(5),true);
});
