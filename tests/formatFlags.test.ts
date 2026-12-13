import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keepIfSameFlags } from '../src/renderer/utils/formatFlags';

const none = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  list: false,
  checklist: false,
};

test('keepIfSameFlags keeps the previous object when nothing changed', () => {
  assert.equal(keepIfSameFlags(none, { ...none }), none);
  const bold = { ...none, bold: true };
  assert.equal(keepIfSameFlags(none, bold), bold);
  const checklist = { ...none, checklist: true };
  assert.equal(keepIfSameFlags(none, checklist), checklist);
});
