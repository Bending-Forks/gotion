import assert from 'node:assert/strict';
import { test } from 'node:test';
import { visibleVideo } from '../docs/assets/demo.mjs';

test('only a demo at least halfway in view can play, preferring the centre on ties', () => {
  const video = (top, bottom) => ({ getBoundingClientRect: () => ({ top, bottom }) });
  const first = video(-50, 150);
  const second = video(260, 460);
  const third = video(560, 760);
  assert.equal(visibleVideo([first, second, third], 56, 800), second);
  assert.equal(visibleVideo([first, second], 56, 370), second);
  assert.equal(visibleVideo([first, second], 56, 350), undefined);
  assert.equal(visibleVideo([first], 50, 300), first);
  const tall = video(-100, 900);
  assert.equal(visibleVideo([tall], 56, 400), tall);
});
