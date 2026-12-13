import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  fromSemantic,
  htmlToPlain,
  normalizedHash,
  subjectFromPlain,
  toSemantic,
} from '../src/main/sync/mapping';

// Captured 2026-12-12 from Graph after editing the probe's own test note in Windows Sticky Notes.
const WINDOWS_EDITED = `<html><head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8"><style>\r\n<!--\r\nul\r\n\t{list-style:none}\r\nhtml, body, div, span, h1, h2, h3, h4, h5, h6, p, ul, li\r\n\t{margin:0;\r\n\tpadding:0;\r\n\tborder:0;\r\n\toutline:0;\r\n\tfont-size:100%;\r\n\tvertical-align:baseline}\r\n-->\r\n</style></head><body id="NotesClientContent"><div><p><span style="font-weight:bold">Windows </span>test back</p><p>Linux sync test — edit me on Windows</p><p>Plain line with <span style="font-style:italic">italic</span> and underline and a link</p><ul style="padding:0px 20px"><li style="list-style-type:disc"><p>bullet one</p></li><li style="list-style-type:disc"><p><span style="text-decoration:underline">bullet two</span></p></li><li style="list-style-type:disc"><p>checked task</p></li><li style="list-style-type:disc"><p><span style="text-decoration:line-through">open task</span></p></li><li style="list-style-type:disc"><p><br></p></li></ul></div></body></html>`;

// Captured 2026-12-12: Graph's copy of a task list the probe pushed in editor HTML.
const GRAPH_TASK_LIST = `<html><head>\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body><ul class="task-list" data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"><span></span></label> <div><p>done</p></div></li><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label> <div><p>todo</p></div></li></ul></body></html>`;

test('toSemantic turns the Windows span dialect into editor tags and drops the document shell', () => {
  assert.equal(
    toSemantic(WINDOWS_EDITED),
    '<p><strong>Windows </strong>test back</p><p>Linux sync test — edit me on Windows</p>' +
      '<p>Plain line with <em>italic</em> and underline and a link</p>' +
      '<ul><li><p>bullet one</p></li><li><p><u>bullet two</u></p></li><li><p>checked task</p></li>' +
      '<li><p><s>open task</s></p></li><li><p><br></p></li></ul>'
  );
});

test('toSemantic handles combined styles, numeric weights and plain-text bodies', () => {
  assert.equal(
    toSemantic(
      '<p><span style="font-weight: 700; text-decoration: underline line-through">x</span></p>'
    ),
    '<p><strong><u><s>x</s></u></strong></p>'
  );
  assert.equal(toSemantic('<p><span style="font-weight:400">x</span></p>'), '<p>x</p>');
  assert.equal(toSemantic('a < b\n\nnext', 'text'), '<p>a &lt; b</p><p></p><p>next</p>');
});

test('toSemantic turns legacy ☐/☑ bullet lists into task lists', () => {
  const tasks = toSemantic(
    '<ul style="padding:0px 20px"><li style="list-style-type:disc"><p>☑ done</p></li><li><p>☐ todo</p></li></ul>'
  );
  assert.equal(
    tasks,
    '<ul class="task-list" data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"><span></span></label><div><p>done</p></div></li>' +
      '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>todo</p></div></li></ul>'
  );
});

test('a bullet added to a checklist on Windows without a marker stays in the checklist, unticked', () => {
  const out = toSemantic(
    '<ul style="padding:0px 20px"><li><p>[x] done</p></li><li><p>added on Windows</p></li><li><p>[ ] todo</p></li></ul>'
  );
  assert.match(out, /^<ul class="task-list" data-type="taskList">/);
  assert.deepEqual(
    [...out.matchAll(/data-checked="(true|false)"[^]*?<p>([^<]*)<\/p>/g)].map((m) => [m[1], m[2]]),
    [
      ['true', 'done'],
      ['false', 'added on Windows'],
      ['false', 'todo'],
    ]
  );
  // A bullet list with no markers at all stays a bullet list.
  assert.equal(
    toSemantic('<ul><li><p>one</p></li><li><p>two</p></li></ul>'),
    '<ul><li><p>one</p></li><li><p>two</p></li></ul>'
  );
});

test('toSemantic never lets unsafe markup through', () => {
  const out = toSemantic(
    '<p onclick="x()">hi<script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">l</a></p>'
  );
  assert.equal(out, '<p>hi<a>l</a></p>');
});

test('fromSemantic writes the Windows dialect: span styles, [ ]/[x] bullets and visible URLs', () => {
  const out = fromSemantic(
    '<p><strong>b</strong> <em>i</em> <u>u</u> <s>s</s> <a href="https://example.com/a?b=1&amp;c=2">site</a> <a href="https://x.org/">https://x.org</a></p>' +
      '<ul class="task-list" data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"><span></span></label><div><p>done</p></div></li></ul>' +
      '<ul><li><p>bullet</p></li></ul>'
  );
  assert.equal(
    out,
    '<p><span style="font-weight:bold">b</span> <span style="font-style:italic">i</span> ' +
      '<span style="text-decoration:underline">u</span> <span style="text-decoration:line-through">s</span> ' +
      'site (https://example.com/a?b=1&amp;c=2) https://x.org</p>' +
      '<ul style="padding:0px 20px"><li style="list-style-type:disc"><p>[x] done</p></li></ul>' +
      '<ul style="padding:0px 20px"><li style="list-style-type:disc"><p>bullet</p></li></ul>'
  );
});

test('editor HTML survives fromSemantic → toSemantic unchanged (except links become text)', () => {
  const editor =
    '<p><strong>Plan</strong> <em>soon</em></p><ul class="task-list" data-type="taskList">' +
    '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>buy milk</p></div></li></ul>' +
    '<ul><li><p>one</p></li><li><p>two</p></li></ul><p></p><p>line<br>break</p>';
  assert.equal(toSemantic(fromSemantic(editor)), editor);
});

test('normalizedHash ignores Graph whitespace and wrapping but sees text changes', () => {
  const pushed =
    '<html><head>\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body><ul class="task-list" data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked="checked"><span></span></label><div><p>done</p></div></li><li data-type="taskItem" data-checked="false"><label><input type="checkbox"><span></span></label><div><p>todo</p></div></li></ul></body></html>';
  assert.equal(normalizedHash(GRAPH_TASK_LIST), normalizedHash(pushed));
  assert.equal(
    normalizedHash('<p>a</p>'),
    normalizedHash('<div><p><span style="font-weight:normal">a</span></p></div>')
  );
  assert.notEqual(normalizedHash('<p>a</p>'), normalizedHash('<p>b</p>'));
  assert.notEqual(normalizedHash('<p>a</p>'), normalizedHash('<p><strong>a</strong></p>'));
});

test('htmlToPlain matches the editor: one line per block, blank paragraphs kept', () => {
  assert.equal(
    htmlToPlain(toSemantic(WINDOWS_EDITED)),
    'Windows test back\nLinux sync test — edit me on Windows\nPlain line with italic and underline and a link\nbullet one\nbullet two\nchecked task\nopen task'
  );
  assert.equal(htmlToPlain('<p>Hello</p><p></p><p>World</p><p>a<br>b</p>'), 'Hello\n\nWorld\na\nb');
  assert.equal(htmlToPlain(toSemantic(GRAPH_TASK_LIST)), 'done\ntodo');
});

test('subjectFromPlain uses the first non-empty line, capped at 255 characters', () => {
  assert.equal(subjectFromPlain('\n  First line  \nsecond'), 'First line');
  assert.equal(subjectFromPlain(''), '');
  assert.equal(subjectFromPlain('x'.repeat(300)).length, 255);
});

test('deeply nested markup is flattened instead of overflowing the stack', () => {
  const deep = '<div>'.repeat(5000) + 'bottom' + '</div>'.repeat(5000);
  assert.match(toSemantic(deep), /bottom/);
  assert.match(fromSemantic(deep), /bottom/);
  assert.equal(htmlToPlain(deep), 'bottom');
});

test('toSemantic reads [ ]/[x]/[X] bullets and emoji-style ☑️ as task items', () => {
  const tasks = toSemantic(
    '<ul><li><p>[ ] a</p></li><li><p>[x] b</p></li><li><p>[X] c</p></li><li><p>\u2611\uFE0F d</p></li></ul>'
  );
  assert.deepEqual(
    [...tasks.matchAll(/data-checked="(true|false)"/g)].map((m) => m[1]),
    ['false', 'true', 'true', 'true']
  );
  assert.doesNotMatch(tasks, /\[|\]|☑|\uFE0F/);
  assert.match(tasks, /<p>a<\/p>.*<p>b<\/p>.*<p>c<\/p>.*<p>d<\/p>/);
  // A bracket that is not a checkbox marker leaves the list alone.
  assert.equal(toSemantic('<ul><li><p>[1] ref</p></li></ul>'), '<ul><li><p>[1] ref</p></li></ul>');
});
