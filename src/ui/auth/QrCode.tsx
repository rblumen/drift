// Shows the TOTP enrollment QR code (#272). Supabase returns it as an SVG data
// URI, but the CSP's `img-src 'self'` (vercel.json) rightly blocks data: images.
// Rather than loosen the CSP, this parses the SVG and rebuilds it as React
// elements from a short allowlist of shape elements and attributes, so nothing
// else in the markup (scripts, links, event handlers, styles) can come through.
// If it can't be read, the caller's secret text is the fallback.

import { createElement, type ReactNode } from 'react';

const ELEMENTS = new Set(['svg', 'g', 'rect', 'path']);
const ATTRS: Record<string, string> = {
  viewBox: 'viewBox', width: 'width', height: 'height', x: 'x', y: 'y', d: 'd',
  fill: 'fill', stroke: 'stroke', 'stroke-width': 'strokeWidth', transform: 'transform',
  'shape-rendering': 'shapeRendering',
};
const COLOR = /^(#[0-9a-f]{3,8}|[a-z]+)$/i;
const SAFE_VALUE = /^[-0-9a-z.,\s#()]*$/i;

/** The SVG markup inside a data URI, or null. */
export function svgFromDataUri(uri: string): string | null {
  const m = /^data:image\/svg\+xml([^,]*),(.*)$/s.exec(uri);
  if (!m) return null;
  try {
    if (/;base64/i.test(m[1])) return atob(m[2]);
    try { return decodeURIComponent(m[2]); } catch { return m[2]; }
  } catch {
    return null;
  }
}

function styleColors(style: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (style ?? '').split(';')) {
    const [k, v] = part.split(':').map(s => s?.trim());
    if ((k === 'fill' || k === 'stroke') && v && COLOR.test(v)) out[k] = v;
  }
  return out;
}

function rebuild(el: Element, key: number, isRoot = false): ReactNode {
  const name = el.localName;
  if (!ELEMENTS.has(name)) return null;
  const props: Record<string, string | number> = { key };
  for (const attr of Array.from(el.attributes)) {
    const prop = ATTRS[attr.name];
    if (prop && SAFE_VALUE.test(attr.value)) props[prop] = attr.value;
  }
  // Scale to the container: an outer <svg> sized in pixels needs a viewBox.
  if (isRoot && !props.viewBox) {
    const w = parseFloat(String(props.width ?? '')), h = parseFloat(String(props.height ?? ''));
    if (w > 0 && h > 0) props.viewBox = `0 0 ${w} ${h}`;
  }
  const fromStyle = styleColors(el.getAttribute('style'));
  if (fromStyle.fill) props.fill = fromStyle.fill;
  if (fromStyle.stroke) props.stroke = fromStyle.stroke;
  const children = Array.from(el.children).map((child, i) => rebuild(child, i));
  return createElement(name, props, ...children);
}

/** React elements for a QR-code SVG data URI, or null if it isn't one. */
export function qrElements(dataUri: string): ReactNode {
  const markup = svgFromDataUri(dataUri);
  if (!markup || typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return null;
  return rebuild(root, 0, true);
}

export function QrCode({ dataUri, label }: { dataUri: string; label: string }) {
  const svg = qrElements(dataUri);
  if (!svg) return null;
  return (
    <div role="img" aria-label={label} className="mx-auto w-48 max-w-full bg-white p-2 [&>svg]:h-auto [&>svg]:w-full">
      {svg}
    </div>
  );
}
