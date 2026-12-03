import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import Home from '../app/page';

it('renders a labeled synthetic invoice and preserves the missing due date', () => {
  const html = renderToStaticMarkup(createElement(Home));
  expect(html).toContain('Synthetic demo');
  expect(html).toContain('INV-001');
  expect(html).toContain('Unknown');
});
