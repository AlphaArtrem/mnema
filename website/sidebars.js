/** @type {import('@docusaurus/plugin-content-docs').SidebarsConfig} */
const sidebars = {
  docs: [
    'index',
    'installation',
    'quickstart',
    {
      type: 'category',
      label: 'Guides',
      collapsed: false,
      items: [
        'memory-and-docs',
        'hooks-and-guard',
        'project-memory-adoption',
        'project-memory-maintenance',
        'ai-providers',
        'federation',
        'troubleshooting',
      ],
    },
    {
      type: 'category',
      label: 'Background reading',
      collapsed: true,
      items: [
        'design/adoption-and-ranking',
        'design/adoption-benchmark-report',
        'design/project-memory-system-plan',
      ],
    },
  ],
  harnesses: [
    'harnesses/index',
    'harnesses/claude-code',
    'harnesses/codex',
    'harnesses/cursor',
    'harnesses/antigravity',
    'harnesses/other-apps',
    'mcp/index',
    'project-memory-mcp',
  ],
  reference: [
    'memory-cli',
    'memory-mcp-tools',
    'memory-config',
    'scaffold-template',
  ],
};

export default sidebars;
