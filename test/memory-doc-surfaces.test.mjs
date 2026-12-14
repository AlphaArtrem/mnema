import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectBuiltDocSurfaces, isProductDoc, isProductDocDir, productGlobMatches } from '../lib/memory/doc-surfaces.mjs';
import { defaultContextConfig, normalizeContextConfig, validateContextConfig } from '../lib/memory/context-config.mjs';
import { classifyToolCall, decideDocsAccess } from '../lib/memory/docs-access.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mnema-doc-surfaces-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function touch(root, relPath, content = '') {
  const full = join(root, relPath);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, content, 'utf8');
}

test('plain docs/*.md without any toolchain config is NOT detected as product_docs', async (t) => {
  const root = await fixture(t);
  await touch(root, 'docs/architecture.md', '# Architecture\n');
  await touch(root, 'docs/runbook.md', '# Runbook\n');
  await touch(root, 'README.md', '# Repo\n');

  const detected = await detectBuiltDocSurfaces(root);
  assert.deepEqual(detected, { globs: [], surfaces: [] });
});

test('detectBuiltDocSurfaces detects Docusaurus, Astro Starlight, Fumadocs, and Nextra', async (t) => {
  const docusaurusRoot = await fixture(t);
  await touch(docusaurusRoot, 'website/docusaurus.config.ts', 'export default {};\n');
  const docRes = await detectBuiltDocSurfaces(docusaurusRoot);
  assert.deepEqual(docRes.globs, ['website/docs/**', 'website/versioned_docs/**']);
  assert.equal(docRes.surfaces[0].kind, 'docusaurus');

  const starlightRoot = await fixture(t);
  await touch(starlightRoot, 'astro.config.mjs', "import starlight from '@astrojs/starlight';\nexport default { integrations: [starlight()] };\n");
  const starRes = await detectBuiltDocSurfaces(starlightRoot);
  assert.deepEqual(starRes.globs, ['src/content/docs/**']);
  assert.equal(starRes.surfaces[0].kind, 'starlight');

  const plainAstroRoot = await fixture(t);
  await touch(plainAstroRoot, 'astro.config.mjs', 'export default {};\n');
  assert.deepEqual((await detectBuiltDocSurfaces(plainAstroRoot)).globs, []);

  const fumadocsSourceRoot = await fixture(t);
  await touch(fumadocsSourceRoot, 'docs-site/source.config.ts', 'export const docs = {};\n');
  assert.deepEqual((await detectBuiltDocSurfaces(fumadocsSourceRoot)).globs, ['docs-site/content/docs/**']);

  const fumadocsNextRoot = await fixture(t);
  await touch(fumadocsNextRoot, 'next.config.mjs', "import { createMDX } from 'fumadocs-mdx/next';\n");
  assert.deepEqual((await detectBuiltDocSurfaces(fumadocsNextRoot)).globs, ['content/docs/**']);

  const nextraRoot = await fixture(t);
  await touch(nextraRoot, 'next.config.js', "const withNextra = require('nextra')({});\nmodule.exports = withNextra({});\n");
  assert.deepEqual((await detectBuiltDocSurfaces(nextraRoot)).globs, ['pages/**', 'content/**', 'docs/**']);
});

test('detectBuiltDocSurfaces detects VitePress, MkDocs, Sphinx/Breathe, mdBook, and Antora', async (t) => {
  const vpDefaultRoot = await fixture(t);
  await touch(vpDefaultRoot, '.vitepress/config.mts', 'export default { title: "Docs" };\n');
  assert.deepEqual((await detectBuiltDocSurfaces(vpDefaultRoot)).globs, ['docs/**']);

  const vpSrcDirRoot = await fixture(t);
  await touch(vpSrcDirRoot, 'site/.vitepress/config.js', "export default { srcDir: './guide' };\n");
  assert.deepEqual((await detectBuiltDocSurfaces(vpSrcDirRoot)).globs, ['site/guide/**']);

  const mkdocsRoot = await fixture(t);
  await touch(mkdocsRoot, 'mkdocs.yml', 'site_name: Demo\ndocs_dir: manual/en\n');
  assert.deepEqual((await detectBuiltDocSurfaces(mkdocsRoot)).globs, ['manual/en/**']);

  const sphinxRoot = await fixture(t);
  await touch(sphinxRoot, 'conf.py', "extensions = ['sphinx.ext.autodoc', 'breathe']\n");
  assert.deepEqual((await detectBuiltDocSurfaces(sphinxRoot)).globs, ['source/**', 'docs/**']);

  const sphinxSubRoot = await fixture(t);
  await touch(sphinxSubRoot, 'sphinx-docs/conf.py', "project = 'Demo'\n# Sphinx configuration\n");
  assert.deepEqual((await detectBuiltDocSurfaces(sphinxSubRoot)).globs, ['sphinx-docs/**']);

  const nonSphinxRoot = await fixture(t);
  await touch(nonSphinxRoot, 'conf.py', 'DEBUG = True\n');
  assert.deepEqual((await detectBuiltDocSurfaces(nonSphinxRoot)).globs, []);

  const mdbookRoot = await fixture(t);
  await touch(mdbookRoot, 'book.toml', '[book]\ntitle = "Book"\nsrc = "chapters"\n');
  assert.deepEqual((await detectBuiltDocSurfaces(mdbookRoot)).globs, ['chapters/**']);

  const antoraRoot = await fixture(t);
  await touch(antoraRoot, 'portal/antora.yml', 'name: demo\nversion: "1.0"\n');
  assert.deepEqual((await detectBuiltDocSurfaces(antoraRoot)).globs, ['portal/modules/*/pages/**', 'portal/modules/**']);
});

test('detectBuiltDocSurfaces detects DocFX, Sandcastle, Mintlify/Fern, TypeDoc, and Doxygen', async (t) => {
  const docfxRoot = await fixture(t);
  await touch(docfxRoot, 'docfx.json', '{}\n');
  assert.deepEqual((await detectBuiltDocSurfaces(docfxRoot)).globs, ['articles/**', 'api/**', 'docs/**']);

  const sandcastleRoot = await fixture(t);
  await touch(sandcastleRoot, 'Help.shfbproj', '<Project />\n');
  assert.deepEqual((await detectBuiltDocSurfaces(sandcastleRoot)).globs, ['Content/**', 'docs/**']);

  const mintRoot = await fixture(t);
  await touch(mintRoot, 'mint.json', '{"name":"API"}\n');
  assert.deepEqual((await detectBuiltDocSurfaces(mintRoot)).globs, ['docs/**']);

  const mintDocsJsonRoot = await fixture(t);
  await touch(mintDocsJsonRoot, 'docs.json', '{"$schema":"https://mintlify.com/docs.json"}\n');
  assert.deepEqual((await detectBuiltDocSurfaces(mintDocsJsonRoot)).globs, ['docs/**']);

  const unrelatedDocsJsonRoot = await fixture(t);
  await touch(unrelatedDocsJsonRoot, 'docs.json', '{"title":"notes"}\n');
  assert.deepEqual((await detectBuiltDocSurfaces(unrelatedDocsJsonRoot)).globs, []);

  const genericSchemaDocsJsonRoot = await fixture(t);
  await touch(genericSchemaDocsJsonRoot, 'docs.json', '{"$schema":"https://json-schema.org/draft/2020-12/schema","title":"notes"}\n');
  assert.deepEqual((await detectBuiltDocSurfaces(genericSchemaDocsJsonRoot)).globs, []);

  const mintNavThemeRoot = await fixture(t);
  await touch(mintNavThemeRoot, 'docs.json', '{"name":"Acme","navigation":[]}\n');
  assert.deepEqual((await detectBuiltDocSurfaces(mintNavThemeRoot)).globs, ['docs/**']);

  const plainDocsYmlRoot = await fixture(t);
  await touch(plainDocsYmlRoot, 'docs.yml', 'title: Notes\n');
  assert.deepEqual((await detectBuiltDocSurfaces(plainDocsYmlRoot)).globs, []);

  const fernDocsYmlKeysRoot = await fixture(t);
  await touch(fernDocsYmlKeysRoot, 'docs.yml', 'instances:\n  - url: docs.acme.com\n');
  assert.deepEqual((await detectBuiltDocSurfaces(fernDocsYmlKeysRoot)).globs, ['docs/**', 'fern/**']);

  const fernRoot = await fixture(t);
  await touch(fernRoot, 'fern/docs.yml', 'navigation: []\n');
  assert.deepEqual((await detectBuiltDocSurfaces(fernRoot)).globs, ['docs/**', 'fern/**']);

  const fernConfigRoot = await fixture(t);
  await touch(fernConfigRoot, 'api-docs/fern.config.json', '{"organization":"acme"}\n');
  assert.deepEqual((await detectBuiltDocSurfaces(fernConfigRoot)).globs, ['api-docs/**']);

  const typedocRoot = await fixture(t);
  await touch(typedocRoot, 'typedoc.json', '{"out":"./api-reference"}\n');
  assert.deepEqual((await detectBuiltDocSurfaces(typedocRoot)).globs, ['api-reference/**']);

  const doxygenRoot = await fixture(t);
  await touch(doxygenRoot, 'Doxyfile', 'PROJECT_NAME = Demo\nOUTPUT_DIRECTORY = build-docs\n');
  assert.deepEqual((await detectBuiltDocSurfaces(doxygenRoot)).globs, ['build-docs/**']);

  const doxygenDocsSubRoot = await fixture(t);
  await touch(doxygenDocsSubRoot, 'docs/Doxyfile', 'PROJECT_NAME = Demo\n');
  assert.deepEqual((await detectBuiltDocSurfaces(doxygenDocsSubRoot)).globs, ['docs/**']);
});

test('detectBuiltDocSurfaces detects OpenAPI/Swagger/Redoc/Scalar, Storybook, and Widgetbook', async (t) => {
  const apiRoot = await fixture(t);
  await touch(apiRoot, 'openapi.yaml', 'openapi: 3.1.0\n');
  await touch(apiRoot, 'docs/swagger.json', '{"swagger":"2.0"}\n');
  await touch(apiRoot, 'redocly.yaml', 'apis: {}\n');
  await touch(apiRoot, 'scalar.config.json', '{}\n');
  const apiRes = await detectBuiltDocSurfaces(apiRoot);
  assert.ok(apiRes.globs.includes('openapi.yaml'));
  assert.ok(apiRes.globs.includes('docs/swagger.json'));
  assert.ok(apiRes.globs.includes('docs/**'));
  assert.ok(apiRes.globs.includes('redocly.yaml'));
  assert.ok(apiRes.globs.includes('scalar.config.json'));

  const sbRoot = await fixture(t);
  await touch(sbRoot, 'packages/ui/.storybook/main.ts', 'export default {};\n');
  const sbRes = await detectBuiltDocSurfaces(sbRoot);
  assert.deepEqual(sbRes.globs, ['packages/ui/.storybook/**', 'packages/ui/**/*.stories.*', 'packages/ui/**/*.mdx']);

  const sbRootLevel = await fixture(t);
  await touch(sbRootLevel, '.storybook/main.ts', 'export default {};\n');
  const sbRootRes = await detectBuiltDocSurfaces(sbRootLevel);
  assert.deepEqual(sbRootRes.globs, ['.storybook/**', '**/*.stories.*', 'stories/**/*.mdx', 'src/**/*.mdx', '*.mdx']);
  assert.equal(isProductDoc('docs/internal.mdx', { productDocs: sbRootRes.globs }), false);
  assert.equal(isProductDoc('Button.stories.tsx', { productDocs: sbRootRes.globs }), true);
  assert.equal(isProductDoc('src/Button.stories.tsx', { productDocs: sbRootRes.globs }), true);
  assert.equal(productGlobMatches('**/*.stories.*', 'Button.stories.tsx'), true);
  assert.equal(productGlobMatches('**/*.stories.*', 'src/Button.stories.tsx'), true);

  const wbRoot = await fixture(t);
  await touch(wbRoot, 'apps/mobile/pubspec.yaml', 'name: app\ndev_dependencies:\n  widgetbook: ^3.0.0\n');
  const wbRes = await detectBuiltDocSurfaces(wbRoot);
  assert.deepEqual(wbRes.globs, ['apps/mobile/widgetbook/**']);
});

test('context.product_docs config validation/normalization and docs_access exemption precedence', () => {
  assert.equal(defaultContextConfig().docs_access, 'block');
  assert.deepEqual(defaultContextConfig().product_docs, []);

  assert.deepEqual(validateContextConfig({ product_docs: ['./website/docs/**'] }, 'policy.yaml:$.context'), []);
  assert.ok(validateContextConfig({ product_docs: ['/abs/docs/**'] }, 'policy.yaml:$.context').length > 0);
  const norm = normalizeContextConfig({ product_docs: ['./website/docs/**'] });
  assert.deepEqual(norm.product_docs, ['website/docs/**']);
  assert.equal(norm.docs_access, 'block');

  const productDocs = ['website/docs/**', 'openapi.yaml'];
  assert.equal(isProductDoc('website/docs/intro.md', { productDocs }), true);
  assert.equal(isProductDoc('docs/internal-runbook.md', { productDocs }), false);
  assert.equal(isProductDocDir('website/docs', { productDocs }), true);
  assert.equal(isProductDocDir('docs', { productDocs }), false);

  const docs = { globs: ['docs/**', 'website/docs/**'], covered: new Set() };
  // Product doc read & edit are both exempted even when matching human_docs
  const prodRead = classifyToolCall(
    { tool_name: 'Read', tool_input: { file_path: '/repo/website/docs/intro.md' } },
    { docs, pathRoot: '/repo', productDocs },
  );
  assert.deepEqual(prodRead.reads, []);
  const prodEdit = classifyToolCall(
    { tool_name: 'Edit', tool_input: { file_path: '/repo/website/docs/intro.md' } },
    { docs, pathRoot: '/repo', productDocs },
  );
  assert.deepEqual(prodEdit.edits, []);

  // Internal human doc read & edit are BOTH blocked when session.asked_at is null
  const humanEdit = classifyToolCall(
    { tool_name: 'Edit', tool_input: { file_path: '/repo/docs/internal-runbook.md' } },
    { docs, pathRoot: '/repo', productDocs },
  );
  assert.deepEqual(humanEdit.edits, ['docs/internal-runbook.md']);
  const decision = decideDocsAccess({
    mode: 'block',
    reads: humanEdit.reads,
    edits: humanEdit.edits,
    session: { asked_at: null, warned: [] },
    productDocs,
  });
  assert.equal(decision.action, 'block');
  assert.deepEqual(decision.paths, ['docs/internal-runbook.md']);
});
