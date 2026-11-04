// WCAG contrast measured in the page under test (docs/accessibility.md's ratio table): the colours
// the browser computes for an element and for what lies under it, each painted over the last on a
// 1×1 canvas (so alpha, opacity and oklch come out as the screen shows them), then WCAG 2.1's
// (L1 + 0.05) / (L2 + 0.05). Side effect free, so a component spec may import it.

/** The root layout's <body>: a component test wraps what it measures in this, as every page is. */
export const PAGE = 'bg-white p-2 text-[14px] text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100';

/** What is measured against what lies under it: text, a placeholder, a border, an outline, a background. */
export type Paint = 'text' | 'placeholder' | 'border' | 'outline' | 'background';

interface Layer {
  color: string;
  alpha: number;
}

type Rgb = readonly [number, number, number];

/** Paints each colour over the last on a 1×1 canvas: its pixel is what the screen shows. */
function painted(doc: Document, layers: readonly Layer[]): Rgb {
  const canvas = doc.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (ctx === null) throw new Error('No 2D canvas');
  for (const { color, alpha } of layers) {
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
  }
  const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

function style(el: Element, pseudo?: string): CSSStyleDeclaration {
  const win = el.ownerDocument.defaultView;
  if (win === null) throw new Error('The element is in no window');
  return win.getComputedStyle(el, pseudo);
}

/** The elements from `page` down to `el`, outermost first. */
function lineage(el: Element, page: Element): Element[] {
  const chain: Element[] = [];
  for (let e: Element | null = el; e !== null; e = e.parentElement) {
    chain.unshift(e);
    if (e === page) break;
  }
  return chain;
}

/** Each element's background from the page down, at the opacity it is painted at. */
function backgrounds(chain: readonly Element[]): Layer[] {
  let alpha = 1;
  return chain.map((e) => {
    const own = style(e);
    alpha *= Number(own.opacity);
    return { color: own.backgroundColor, alpha };
  });
}

const opacityOf = (chain: readonly Element[]): number => chain.reduce((a, e) => a * Number(style(e).opacity), 1);

/**
 * Per paint, the colour measured and what lies under it: text and a placeholder over the element's
 * own background; a border, an outline and a background (a bar's fill) over what is outside it.
 */
const PAINTS: Record<Paint, (el: Element, chain: readonly Element[]) => { fg: string; bg: Layer[] }> = {
  text: (el, chain) => ({ fg: style(el).color, bg: backgrounds(chain) }),
  placeholder: (el, chain) => ({ fg: style(el, '::placeholder').color, bg: backgrounds(chain) }),
  border: (el, chain) => ({ fg: style(el).borderTopColor, bg: backgrounds(chain.slice(0, -1)) }),
  outline: (el, chain) => ({ fg: style(el).outlineColor, bg: backgrounds(chain.slice(0, -1)) }),
  background: (el, chain) => ({ fg: style(el).backgroundColor, bg: backgrounds(chain.slice(0, -1)) }),
};

const linear = (channel: number): number => {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: Rgb): number => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const hex = (rgb: Rgb): string => `#${rgb.map((c) => c.toString(16).padStart(2, '0')).join('')}`;

export interface Contrast {
  /** The colour measured and the one under it, as painted (#rrggbb). */
  fg: string;
  bg: string;
  ratio: number;
}

/** The contrast of `el`'s paint against what lies under it, down to `page` (which must be opaque). */
export function contrastOf(el: Element, page: Element, kind: Paint): Contrast {
  const chain = lineage(el, page);
  const { fg, bg } = PAINTS[kind](el, chain);
  const back = painted(el.ownerDocument, bg);
  const front = painted(el.ownerDocument, [...bg, { color: fg, alpha: opacityOf(chain) }]);
  const [a, b] = [luminance(front), luminance(back)];
  return { fg: hex(front), bg: hex(back), ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
}
