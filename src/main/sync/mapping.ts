/**
 * Converts note bodies between the editor's semantic HTML (Tiptap subset) and the span-style
 * dialect Windows Sticky Notes writes to Microsoft Graph. Findings behind these rules are in
 * docs/specs/microsoft-sticky-notes-sync.md §3.2–3.3.
 *
 * - Windows marks bold/italic/underline/strike as <span style="...">; the sanitizer strips style,
 *   so toSemantic() turns those spans into <strong>/<em>/<u>/<s> first.
 * - Windows has no checklists or links. fromSemantic() writes task items as "[ ] " / "[x] "
 *   bullets and links as "text (url)"; toSemantic() turns those bullet lists back into task
 *   lists. It also reads ☐/☑/☒, which earlier builds wrote.
 */
import crypto from 'node:crypto';
import { type DefaultTreeAdapterTypes, parseFragment } from 'parse5';
import { parseSafeExternalUrl, sanitizeNoteHtmlMain } from '../htmlSanitizer';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

/** Deeper markup than this is flattened to text. Real notes are a few levels deep. */
const MAX_DEPTH = 64;
/** Bodies larger than this are not synced (the size guard in spec §7.4). */
export const MAX_SYNC_BODY_CHARS = 1_000_000;

// Plain ASCII so Windows shows both states alike (☑ renders as a colour emoji, ☐ does not).
const UNCHECKED = '[ ]';
const CHECKED = '[x]';
/** "[ ]", "[x]", "[X]", or the ☐/☑/☒ (optionally with a variation selector) older builds wrote. */
const CHECKBOX_PREFIX = /^\s*(\[ \]|\[[xX]\]|[☐☑☒]\uFE0F?)\s?/u;
const isCheckedMarker = (marker: string): boolean => marker !== UNCHECKED && marker !== '☐';
const DROPPED_TAGS = new Set([
  'head',
  'style',
  'script',
  'title',
  'meta',
  'link',
  'template',
  'noscript',
]);
const VOID_TAGS = new Set([
  'br',
  'input',
  'img',
  'hr',
  'meta',
  'link',
  'wbr',
  'col',
  'area',
  'source',
]);
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
]);

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;');
}

function isElement(node: ChildNode): node is Element {
  return 'tagName' in node;
}

function attr(element: Element, name: string): string | undefined {
  return element.attrs.find((a) => a.name.toLowerCase() === name)?.value;
}

/** All text under a node. Iterative, so arbitrarily deep markup keeps its text. */
function textContent(root: ChildNode | ParentNode): string {
  const parts: string[] = [];
  const stack: (ChildNode | ParentNode)[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeName === '#text') {
      parts.push((node as DefaultTreeAdapterTypes.TextNode).value);
    } else if (
      'childNodes' in node &&
      !(isElement(node as ChildNode) && DROPPED_TAGS.has((node as Element).tagName))
    ) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
    }
  }
  return parts.join('');
}

function elementChildren(node: ParentNode): Element[] {
  return node.childNodes.filter(isElement);
}

interface SpanMarks {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
}

function readSpanMarks(style: string | undefined): SpanMarks {
  const marks: SpanMarks = { bold: false, italic: false, underline: false, strike: false };
  if (!style) return marks;
  for (const declaration of style.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration
      .slice(colon + 1)
      .trim()
      .toLowerCase();
    if (property === 'font-weight') {
      marks.bold =
        value === 'bold' || value === 'bolder' || (/^\d+$/.test(value) && Number(value) >= 600);
    } else if (property === 'font-style') {
      marks.italic = value === 'italic' || value === 'oblique';
    } else if (property === 'text-decoration' || property === 'text-decoration-line') {
      if (value.includes('underline')) marks.underline = true;
      if (value.includes('line-through')) marks.strike = true;
    }
  }
  return marks;
}

/**
 * A list with at least one checkbox marker is a checklist. A bullet added on Windows without a
 * marker then becomes an unticked item instead of flattening the whole checklist on Linux.
 */
function isChecklist(list: Element): boolean {
  return elementChildren(list)
    .filter((child) => child.tagName === 'li')
    .some((item) => CHECKBOX_PREFIX.test(textContent(item).trim()));
}

// ---------------------------------------------------------------------------------------------
// Graph (Windows dialect or our own pushes) -> editor HTML

interface InboundContext {
  /** Strip a leading checkbox marker from the next non-blank text node. */
  stripCheckbox: boolean;
}

function emitInbound(node: ChildNode, out: string[], ctx: InboundContext, depth: number): void {
  if (node.nodeName === '#text') {
    let value = (node as DefaultTreeAdapterTypes.TextNode).value;
    if (ctx.stripCheckbox && value.trim()) {
      value = value.replace(CHECKBOX_PREFIX, '');
      ctx.stripCheckbox = false;
    }
    out.push(escapeText(value));
    return;
  }
  if (!isElement(node)) return;
  const tag = node.tagName.toLowerCase();
  if (DROPPED_TAGS.has(tag)) return;
  if (depth > MAX_DEPTH) {
    out.push(escapeText(textContent(node)));
    return;
  }

  if (tag === 'span') {
    const marks = readSpanMarks(attr(node, 'style'));
    const wrappers = [
      marks.bold && 'strong',
      marks.italic && 'em',
      marks.underline && 'u',
      marks.strike && 's',
    ].filter((wrapper): wrapper is string => Boolean(wrapper));
    for (const wrapper of wrappers) out.push(`<${wrapper}>`);
    for (const child of node.childNodes) emitInbound(child, out, ctx, depth + 1);
    for (const wrapper of [...wrappers].reverse()) out.push(`</${wrapper}>`);
    return;
  }

  if (tag === 'ul' && attr(node, 'data-type') !== 'taskList' && isChecklist(node)) {
    out.push('<ul data-type="taskList" class="task-list">');
    for (const item of elementChildren(node).filter((child) => child.tagName === 'li')) {
      const checked = isCheckedMarker(
        CHECKBOX_PREFIX.exec(textContent(item).trim())?.[1] ?? UNCHECKED
      );
      out.push(
        `<li data-type="taskItem" data-checked="${checked}"><label><input type="checkbox"${
          checked ? ' checked="checked"' : ''
        }><span></span></label><div>`
      );
      const hasBlock = elementChildren(item).some((child) => BLOCK_TAGS.has(child.tagName));
      if (!hasBlock) out.push('<p>');
      const itemCtx: InboundContext = { stripCheckbox: true };
      for (const child of item.childNodes) emitInbound(child, out, itemCtx, depth + 2);
      if (!hasBlock) out.push('</p>');
      out.push('</div></li>');
    }
    out.push('</ul>');
    return;
  }

  // Keep the element; the sanitizer decides which tags and attributes survive.
  const keptAttrs = node.attrs
    .filter((a) => a.name !== 'style' && a.name !== 'id')
    .map((a) => ` ${a.name}="${escapeAttr(a.value)}"`)
    .join('');
  out.push(`<${tag}${keptAttrs}>`);
  if (VOID_TAGS.has(tag)) return;
  for (const child of node.childNodes) emitInbound(child, out, ctx, depth + 1);
  out.push(`</${tag}>`);
}

/** Windows wraps the whole note in one <div>. Unwrap it so the editor sees plain blocks. */
function unwrapSingleDiv(nodes: ChildNode[]): ChildNode[] {
  const meaningful = nodes.filter(
    (node) =>
      !(node.nodeName === '#text' && !(node as DefaultTreeAdapterTypes.TextNode).value.trim()) &&
      !(isElement(node) && DROPPED_TAGS.has(node.tagName))
  );
  if (meaningful.length === 1 && isElement(meaningful[0]) && meaningful[0].tagName === 'div') {
    return unwrapSingleDiv(meaningful[0].childNodes);
  }
  return meaningful;
}

/** Converts a Graph note body (full HTML document or fragment) to sanitized editor HTML. */
export function toSemantic(remoteHtml: string, contentType: 'html' | 'text' = 'html'): string {
  if (contentType === 'text') {
    return remoteHtml
      .split(/\r?\n/)
      .map((line) => (line ? `<p>${escapeText(line)}</p>` : '<p></p>'))
      .join('');
  }
  const fragment = parseFragment(remoteHtml);
  const out: string[] = [];
  const ctx: InboundContext = { stripCheckbox: false };
  for (const node of unwrapSingleDiv(fragment.childNodes)) emitInbound(node, out, ctx, 0);
  return sanitizeNoteHtmlMain(out.join('')).trim();
}

// ---------------------------------------------------------------------------------------------
// Editor HTML -> Windows dialect for Graph

const MARK_STYLES: Record<string, string> = {
  strong: 'font-weight:bold',
  b: 'font-weight:bold',
  em: 'font-style:italic',
  i: 'font-style:italic',
  u: 'text-decoration:underline',
  s: 'text-decoration:line-through',
  strike: 'text-decoration:line-through',
  del: 'text-decoration:line-through',
};
const LIST_OPEN = '<ul style="padding:0px 20px">';
const ITEM_OPEN = '<li style="list-style-type:disc">';

interface OutboundContext {
  /** Prefix ("[ ] " or "[x] ") for the first paragraph or text of a task item. */
  prefix: string | null;
}

function takePrefix(ctx: OutboundContext): string {
  const prefix = ctx.prefix ?? '';
  ctx.prefix = null;
  return escapeText(prefix);
}

function emitOutbound(node: ChildNode, out: string[], ctx: OutboundContext, depth: number): void {
  if (node.nodeName === '#text') {
    const value = (node as DefaultTreeAdapterTypes.TextNode).value;
    out.push(value.trim() ? takePrefix(ctx) + escapeText(value) : escapeText(value));
    return;
  }
  if (!isElement(node)) return;
  const tag = node.tagName.toLowerCase();
  if (depth > MAX_DEPTH) {
    out.push(escapeText(textContent(node)));
    return;
  }
  const children = (target: ParentNode, nextDepth = depth + 1) => {
    for (const child of target.childNodes) emitOutbound(child, out, ctx, nextDepth);
  };

  if (Object.hasOwn(MARK_STYLES, tag)) {
    out.push(`<span style="${MARK_STYLES[tag]}">`);
    children(node);
    out.push('</span>');
    return;
  }
  switch (tag) {
    case 'a': {
      children(node);
      const href = parseSafeExternalUrl(attr(node, 'href') ?? '');
      const text = textContent(node).trim();
      const plainHref = href?.replace(/^mailto:/, '').replace(/\/$/, '');
      if (href && text !== href && text !== plainHref) out.push(escapeText(` (${href})`));
      return;
    }
    case 'ul':
    case 'ol': {
      const isTaskList = attr(node, 'data-type') === 'taskList';
      out.push(LIST_OPEN);
      for (const item of elementChildren(node).filter((child) => child.tagName === 'li')) {
        out.push(ITEM_OPEN);
        if (isTaskList || attr(item, 'data-type') === 'taskItem') {
          const checked = attr(item, 'data-checked') === 'true';
          const itemCtx: OutboundContext = { prefix: `${checked ? CHECKED : UNCHECKED} ` };
          const content = elementChildren(item).find((child) => child.tagName === 'div') ?? item;
          for (const child of content.childNodes) {
            if (isElement(child) && (child.tagName === 'label' || child.tagName === 'input'))
              continue;
            emitOutbound(child, out, itemCtx, depth + 2);
          }
          if (itemCtx.prefix) out.push(`<p>${takePrefix(itemCtx)}</p>`);
        } else {
          children(item, depth + 2);
        }
        out.push('</li>');
      }
      out.push('</ul>');
      return;
    }
    case 'p':
      out.push(`<p>${ctx.prefix ? takePrefix(ctx) : ''}`);
      children(node);
      out.push('</p>');
      return;
    case 'br':
      out.push('<br>');
      return;
    case 'div':
      out.push('<div>');
      children(node);
      out.push('</div>');
      return;
    case 'label':
    case 'input':
      return;
    default:
      children(node);
  }
}

/** Converts sanitized editor HTML to the span-style dialect Windows Sticky Notes displays. */
export function fromSemantic(localHtml: string): string {
  const fragment = parseFragment(localHtml);
  const out: string[] = [];
  const ctx: OutboundContext = { prefix: null };
  for (const node of fragment.childNodes) emitOutbound(node, out, ctx, 0);
  return out.join('');
}

// ---------------------------------------------------------------------------------------------
// Plain text, subject, hash

/** Plain text of editor HTML, one line per block, like Tiptap's getText({ blockSeparator: '\n' }). */
export function htmlToPlain(html: string): string {
  const lines: string[] = [];
  let current = '';
  const flush = () => {
    lines.push(current.replace(/\s+/g, ' ').trim());
    current = '';
  };
  const walk = (node: ChildNode, depth: number) => {
    if (node.nodeName === '#text') {
      current += (node as DefaultTreeAdapterTypes.TextNode).value;
      return;
    }
    if (!isElement(node)) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'label' || tag === 'input' || DROPPED_TAGS.has(tag)) return;
    if (depth > MAX_DEPTH) {
      current += textContent(node);
      return;
    }
    if (tag === 'br') {
      // A line break inside text starts a new line; a lone <br> in an empty paragraph does not.
      if (current.trim()) flush();
      return;
    }
    const block = tag === 'p' || tag === 'li' || /^h[1-6]$/.test(tag);
    if (block && current.trim()) flush();
    const linesBefore = lines.length;
    for (const child of node.childNodes) walk(child, depth + 1);
    if (!block) return;
    if (current.trim()) flush();
    // An empty paragraph is a blank line the user typed; wrapper blocks (li > p) add nothing.
    else if (tag === 'p' && lines.length === linesBefore) lines.push('');
    current = '';
  };
  for (const node of parseFragment(html).childNodes) walk(node, 0);
  if (current.trim()) flush();
  // Collapse the empty lines nested blocks produce, keeping single blank lines the user typed.
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Windows Sticky Notes sets subject to the note's first line. Do the same. */
export function subjectFromPlain(plain: string): string {
  return (
    plain
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  ).slice(0, 255);
}

/**
 * Hash of a remote body after conversion and whitespace normalization. Stable across Graph's
 * document wrapping, the whitespace it inserts between tags, and Windows' span dialect.
 */
export function normalizedHash(remoteHtml: string, contentType: 'html' | 'text' = 'html'): string {
  const normalized = toSemantic(remoteHtml, contentType)
    .replace(/>\s+</g, '><')
    .replace(/\s+/g, ' ')
    .trim();
  return crypto.createHash('sha256').update(normalized).digest('hex');
}
