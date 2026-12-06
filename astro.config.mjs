// @ts-check
import fs from 'node:fs';
import { defineConfig } from 'astro/config';

import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';

const comingSoonUrls = new Set(
  fs.readdirSync('./src/content/blog')
    .filter((file) => file.endsWith('.md'))
    .filter((file) => /^comingSoon:\s*true\b/m.test(fs.readFileSync(`./src/content/blog/${file}`, 'utf8')))
    .map((file) => `https://tech-lessons.in/en/blog/${file.replace(/\.md$/, '')}/`)
);

import remarkDirective from 'remark-directive';
import { remarkHighlight } from './src/plugins/remark-highlight.mjs';
import { remarkMermaid } from './src/plugins/remark-mermaid.mjs';
import { unibasicGrammar } from './src/plugins/unibasic-grammar.mjs';
import {
  transformerNotationDiff,
  transformerNotationHighlight,
  transformerNotationWordHighlight,
  transformerNotationErrorLevel,
  transformerNotationFocus,
} from '@shikijs/transformers';

// https://astro.build/config
export default defineConfig({
  site: 'https://tech-lessons.in',
  integrations: [
    react(),
    mdx({
      remarkPlugins: [remarkDirective, remarkHighlight, remarkMermaid],
    }),
    sitemap({
      filter: (page) => !comingSoonUrls.has(page),
    }),
  ],

  markdown: {
    remarkPlugins: [remarkDirective, remarkHighlight, remarkMermaid],
    shikiConfig: {
      langs: [unibasicGrammar],
      transformers: [
        transformerNotationDiff(),
        transformerNotationHighlight(),
        transformerNotationWordHighlight(),
        transformerNotationErrorLevel(),
        transformerNotationFocus(),
      ],
    },
  },

  vite: {
    plugins: [tailwindcss()]
  }
});