// Docusaurus configuration for Mnema documentation.
import { themes as prismThemes } from 'prism-react-renderer';

function normalizeBaseUrl(value) {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return '/';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

const siteUrl = process.env.DOCS_SITE_URL?.trim() || 'https://alphaartrem.github.io';
const baseUrl = normalizeBaseUrl(process.env.DOCS_BASE_URL || '/mnema/');
const repoUrl = (process.env.DOCS_REPO_URL?.trim() || 'https://github.com/AlphaArtrem/mnema').replace(/\/+$/, '');

/** @type {import('@docusaurus/types').Config} */
const config = {
  title: 'Mnema',
  tagline: 'Git-native, evidence-verified project memory, active tool guard, and compaction-proof context ledger for AI coding agents',
  url: siteUrl,
  baseUrl,
  trailingSlash: false,
  // Serve the single walkthrough source (docs/public) at /walkthrough.html.
  staticDirectories: ['static', '../docs/public'],

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',

  markdown: {
    format: 'detect',
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: 'throw',
      onBrokenMarkdownImages: 'throw',
    },
  },

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  presets: [
    [
      'classic',
      /** @type {import('@docusaurus/preset-classic').Options} */
      ({
        docs: {
          path: '../docs',
          routeBasePath: '/',
          sidebarPath: './sidebars.js',
          editUrl: `${repoUrl}/edit/main/docs/`,
        },
        blog: false,
        pages: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      }),
    ],
  ],

  themes: [
    '@docusaurus/theme-mermaid',
    [
      '@easyops-cn/docusaurus-search-local',
      /** @type {import('@easyops-cn/docusaurus-search-local').PluginOptions} */
      ({
        hashed: true,
        indexBlog: false,
        indexPages: false,
        docsDir: '../docs',
        docsRouteBasePath: '/',
        language: ['en'],
        highlightSearchTermsOnTargetPage: true,
        explicitSearchResultPath: true,
        ignoreFiles: [/design\/project-memory-system-plan/],
      }),
    ],
  ],

  themeConfig:
    /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
    ({
      colorMode: {
        respectPrefersColorScheme: true,
      },
      navbar: {
        title: 'Mnema',
        logo: {
          alt: 'Mnema logo',
          src: 'img/logo.svg',
        },
        items: [
          { type: 'docSidebar', sidebarId: 'docs', position: 'left', label: 'Docs' },
          { type: 'docSidebar', sidebarId: 'harnesses', position: 'left', label: 'Harnesses & MCP' },
          { type: 'docSidebar', sidebarId: 'reference', position: 'left', label: 'Reference' },
          { href: 'pathname:///walkthrough.html', label: 'Walkthrough', position: 'left' },
          { href: repoUrl, label: 'GitHub', position: 'right' },
        ],
      },
      footer: {
        style: 'dark',
        links: [
          {
            title: 'Getting Started',
            items: [
              { label: 'Overview', to: '/' },
              { label: 'Installation (Mac / Windows / Linux)', to: '/installation' },
              { label: 'Quickstart', to: '/quickstart' },
              { label: 'Interactive Walkthrough', href: 'pathname:///walkthrough.html' },
            ],
          },
          {
            title: 'Harnesses & MCP',
            items: [
              { label: 'Supported Harnesses', to: '/harnesses' },
              { label: 'Claude Code', to: '/harnesses/claude-code' },
              { label: 'Codex CLI', to: '/harnesses/codex' },
              { label: 'Cursor', to: '/harnesses/cursor' },
              { label: 'Antigravity', to: '/harnesses/antigravity' },
              { label: 'Connect Any App via MCP', to: '/mcp' },
            ],
          },
          {
            title: 'Reference',
            items: [
              { label: 'CLI Commands', to: '/memory-cli' },
              { label: 'MCP Tools', to: '/memory-mcp-tools' },
              { label: 'Policy & Configuration', to: '/memory-config' },
              { label: 'Hooks & Active Guard', to: '/hooks-and-guard' },
              { label: 'Troubleshooting', to: '/troubleshooting' },
            ],
          },
        ],
        copyright: 'Mnema — Git-Native Project Memory for AI Coding Agents.',
      },
      prism: {
        theme: prismThemes.github,
        darkTheme: prismThemes.dracula,
        additionalLanguages: ['bash', 'powershell', 'toml', 'json', 'yaml'],
      },
    }),
};

export default config;
