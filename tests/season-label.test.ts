import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { formatSeasonLabel } from '../src/lib/season-label.ts';

describe('シーズンの表示名', () => {
  it('M-<数字> を「シーズン<数字>」にする', () => {
    assert.equal(formatSeasonLabel('M-8'), 'シーズン8');
    assert.equal(formatSeasonLabel('M-10'), 'シーズン10');
  });

  it('OP.GG の小文字 id(m-9)も同じ表示にする', () => assert.equal(formatSeasonLabel('m-9'), 'シーズン9'));

  it('先頭の0は数値として落とす', () => assert.equal(formatSeasonLabel('M-08'), 'シーズン8'));

  it('レギュレーション名や想定外の値はそのまま返す', () => {
    for (const value of ['M-A', 'M-B', 'M-', 'M-8a', 'S-8', '検証S1', 'all', '']) {
      assert.equal(formatSeasonLabel(value), value);
    }
  });
});
