import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {Prism} from 'prism-react-renderer';

const site = fileURLToPath(new URL('../', import.meta.url));
const release = JSON.parse(readFileSync(path.join(site, 'src/data/release.json'), 'utf8'));
const versions = JSON.parse(readFileSync(path.join(site, 'versions.json'), 'utf8'));
function documents(directory) {
  return readdirSync(directory).flatMap((name) => {
    const file = path.join(directory, name);
    return statSync(file).isDirectory() ? documents(file) : /\.mdx?$/.test(name) ? [file] : [];
  });
}

function registerGrammar() {
  const source = readFileSync(path.join(site, 'src/theme/prism-include-languages.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, esModuleInterop: true},
  }).outputText;
  const module = {exports: {}};
  runInNewContext(compiled, {
    module,
    exports: module.exports,
    require(name) {
      assert.equal(name, '@generated/docusaurus.config');
      return {themeConfig: {prism: {additionalLanguages: []}}};
    },
  });
  module.exports.default(Prism);
}

const grammarCases = JSON.parse(readFileSync(path.join(site,
  '../src/vscode-gsharp/src/test/grammar-cases.json'), 'utf8'));
const syntaxFacts = readFileSync(path.join(site,
  '../src/Core/CodeAnalysis/Syntax/SyntaxFacts.gs'), 'utf8');
const reserved = [...syntaxFacts.matchAll(/case\s+"([a-zA-Z]+)"\s*\{/g)].map((match) => match[1]).sort();
assert.ok(reserved.length > 40);
grammarCases.push({
  name: 'compiler reserved vocabulary',
  source: reserved.join('; '),
  tokens: reserved.map((text) => [text, ['true', 'false', 'nil'].includes(text) ? 'constant' : 'keyword']),
}, {
  name: 'all reserved words can be escaped identifiers',
  source: reserved.map((text) => `$${text}`).join(' '),
  tokens: reserved.map((text) => [`$${text}`, 'identifier']),
});
for (const {name, source, tokens, absent = [], format} of grammarCases) {
  test(`Prism lexical parity: ${name}`, () => {
    registerGrammar();
    const categories = {
      keyword: ['keyword'], identifier: ['identifier', 'function', 'class-name'],
      type: ['builtin', 'class-name'], function: ['function'], number: ['number'],
      operator: ['operator'], string: ['string', 'raw-string', 'byte-string'], format: ['format'],
      char: ['char'], interpolation: ['interpolation'], escape: ['char', 'string-escape', 'dollar-escape', 'byte-escape'],
      annotation: ['attr-name'], constant: ['constant', 'boolean'], comment: ['comment'],
    };
    const scopes = [];
    function flatten(items, parents = []) {
      for (const token of items) {
        if (typeof token === 'string') {
          for (let i = 0; i < token.length; i++) scopes.push(parents);
        } else {
          const kinds = [...parents, token.type, ...[token.alias ?? []].flat()];
          flatten(Array.isArray(token.content) ? token.content : [token.content], kinds);
        }
      }
    }
    flatten(Prism.tokenize(source, Prism.languages.gsharp));
    for (const [text, kind] of tokens) {
      const start = source.indexOf(text);
      assert.ok(start >= 0, `${name}: fixture contains ${text}`);
      for (let i = start; i < start + text.length; i++) {
        assert.ok(scopes[i].some((scope) => categories[kind].includes(scope)),
          `${name}: ${text} at ${i}: ${scopes[i]}`);
      }
    }
    for (const [text, kind] of absent) {
      const start = source.indexOf(text);
      assert.ok(start >= 0, `${name}: fixture contains ${text}`);
      for (let i = start; i < start + text.length; i++) {
        assert.ok(!scopes[i].some((scope) => categories[kind].includes(scope)),
          `${name}: ${text} at ${i} must not be ${kind}: ${scopes[i]}`);
      }
    }
    if (format !== undefined) {
      const start = source.lastIndexOf(format);
      assert.ok(start >= 0, `${name}: fixture contains ${format}`);
      for (let i = 0; i < source.length; i++) {
        if (scopes[i].includes('format')) {
          assert.ok(i >= start && i < start + format.length,
            `${name}: unexpected format scope at ${i}: ${scopes[i]}`);
        }
      }
    }
  });
}

test('Prism keeps exact byte literals distinct from CLR string interpolation', () => {
  registerGrammar();
  function types(tokens) {
    return tokens.flatMap((token) => typeof token === 'string'
      ? [] : [token.type, ...(Array.isArray(token.content) ? types(token.content) : [])]);
  }
  for (const input of ['b"$name${literal}"', 'b"${"', 'b"\\xFF\\0"']) {
    const actual = types(Prism.tokenize(input, Prism.languages.gsharp));
    assert.ok(actual.includes('byte-string'), input);
    assert.ok(!actual.includes('interpolation'), input);
  }
  for (const input of ['ab"x"', '$b"x"', 'b "x"', 'éb"x"']) {
    assert.ok(!types(Prism.tokenize(input, Prism.languages.gsharp)).includes('byte-string'), input);
  }
  assert.ok(types(Prism.tokenize('"${name}"', Prism.languages.gsharp)).includes('interpolation'));
});

test('Prism distinguishes function parameter modifiers from singleton named tuples', () => {
  registerGrammar();
  for (const modifier of ['ref', 'out', 'in']) {
    const valid = `"${'${'}value as ((${modifier} int32) -> void)? ?? fallback:G}"`;
    assert.match(Prism.highlight(valid, Prism.languages.gsharp, 'gsharp'), /class="token format\b/);
  }
  for (const name of ['element', 'ref', 'out', 'in']) {
    const invalid = `"${'${'}value as (${name} int32)? ?? fallback:G}"`;
    assert.doesNotMatch(Prism.highlight(invalid, Prism.languages.gsharp, 'gsharp'), /class="token format\b/);
  }
});

test('Prism retains the empty bracket guard when accepting trailing type commas', () => {
  registerGrammar();
  const highlight = (type) => Prism.highlight(`"${'${'}value as ${type}? ?? fallback:G}"`, Prism.languages.gsharp, 'gsharp');
  assert.match(highlight('List[int32,]'), /class="token format\b/);
  assert.doesNotMatch(highlight('List[]'), /class="token format\b/);
});

const requireCjs = createRequire(import.meta.url);
const releaseNoteEntries = requireCjs('../scripts/release-note-entries.js');
const remarkReleaseNoteEntries = requireCjs('../scripts/remark-release-note-entries.js');
const releaseNotesSource = () => readFileSync(releaseNoteEntries.releaseNotesFile, 'utf8').replace(/\r\n/g, '\n');
const builtReleaseNotes = path.join(site, 'build/docs/next/release-notes/index.html');
const builtSnapshotReleaseNotes = path.join(site, 'build/docs/release-notes/index.html');
const entryGuid = (n) => `0000000${n}-0000-4000-8000-000000000000`;

test('each release-note entry file contains one entry that references its issue', () => {
  const directory = releaseNoteEntries.entriesDirectory;
  const files = readdirSync(directory).filter((name) => name !== 'README.md');
  for (const name of files) {
    assert.match(name, releaseNoteEntries.entryFileName, `${name}: named <issue>-<short-name>-<guid>.md`);
    const issue = releaseNoteEntries.entryFileName.exec(name)[1];
    const lines = readFileSync(path.join(directory, name), 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '');
    assert.equal(lines.length, 1, `${name}: exactly one entry`);
    assert.match(lines[0], /^- \*\*[^*]/, `${name}: the entry starts with a bold summary`);
    assert.match(lines[0], new RegExp(`\\((?:Fixes|Part of) #${issue}\\)`), `${name}: (Fixes #${issue}) or (Part of #${issue})`);
  }
  assert.equal(releaseNoteEntries.readEntries(directory, {warn() {}}).length, files.length);
});

test('the release-note entry marker directly follows the Unreleased heading', () => {
  const source = releaseNotesSource();
  assert.equal(source.split(releaseNoteEntries.marker).length - 1, 1);
  assert.equal(releaseNoteEntries.insertEntries(source, []), source);
});

test('release-note entries are ordered by merge time, newest first', () => {
  const repository = mkdtempSync(path.join(tmpdir(), 'release-note-entries-'));
  try {
    const git = (args, date) =>
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
        cwd: repository,
        env: {...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date},
      });
    const directory = path.join(repository, 'unreleased');
    mkdirSync(directory);
    const write = (name, issue) => writeFileSync(path.join(directory, name), `- **Entry ${issue}** (Fixes #${issue}).\n`);
    // The older merge has the larger issue number and the earlier file name.
    const older = `9-older-${entryGuid(1)}.md`;
    const newer = `1-newer-${entryGuid(2)}.md`;
    const pending = `5-pending-${entryGuid(3)}.md`;
    git(['init', '-q']);
    write(older, 9);
    git(['add', '.']);
    git(['commit', '-q', '-m', 'older'], '2026-01-01T00:00:00Z');
    write(newer, 1);
    git(['add', '.']);
    git(['commit', '-q', '-m', 'newer'], '2026-02-01T00:00:00Z');
    write(pending, 5);
    assert.deepEqual(
      releaseNoteEntries.readEntries(directory).map((entry) => entry.file),
      [pending, newer, older],
    );
    rmSync(path.join(repository, '.git'), {recursive: true, force: true});
    const warnings = [];
    assert.deepEqual(
      releaseNoteEntries.readEntries(directory, {warn: (message) => warnings.push(message)}).map((entry) => entry.file),
      [newer, pending, older],
    );
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(repository, {recursive: true, force: true});
  }
});

test('the remark plugin puts the entries at the start of the Unreleased list', async () => {
  const [{unified}, {default: remarkParse}, {default: remarkMdx}] = await Promise.all([
    import('unified'),
    import('remark-parse'),
    import('remark-mdx'),
  ]);
  const file = path.join(site, 'docs/release-notes.md');
  const entries = [{file: 'a', text: '- **New** (Fixes #20).'}, {file: 'b', text: '- **Older** (Fixes #10).'}];
  const run = (source, options) => {
    const processor = unified().use(remarkParse).use(remarkMdx).use(remarkReleaseNoteEntries, {file, entries: () => entries, ...options});
    return processor.runSync(processor.parse(source), {path: options?.path ?? file});
  };
  const text = (node) => (node.value ?? '') + (node.children ?? []).map(text).join('');
  const marker = releaseNoteEntries.marker;

  const loose = run(`## Unreleased (0.6 line)\n\n${marker}\n\n- First.\n\n- Second.\n\n## 0.5.767\n`);
  assert.deepEqual(loose.children.map((node) => node.type), ['heading', 'list', 'heading']);
  assert.equal(loose.children[1].spread, true);
  assert.deepEqual(loose.children[1].children.map(text), ['New (Fixes #20).', 'Older (Fixes #10).', 'First.', 'Second.']);

  const tight = run(`## Unreleased (0.6 line)\n\n${marker}\n\n- First.\n- Second.\n`);
  assert.equal(tight.children[1].spread, false);
  assert.equal(tight.children[1].children.length, 4);

  const empty = run(`## Unreleased (0.6 line)\n\n${marker}\n\n## 0.5.767\n`);
  assert.deepEqual(empty.children.map((node) => node.type), ['heading', 'list', 'heading']);
  assert.deepEqual(empty.children[1].children.map(text), ['New (Fixes #20).', 'Older (Fixes #10).']);

  const none = run(`## Unreleased (0.6 line)\n\n${marker}\n\n- First.\n`, {entries: () => []});
  assert.deepEqual(none.children.map((node) => node.type), ['heading', 'list']);

  const snapshot = run(`## Unreleased (0.6 line)\n\n${marker}\n\n- First.\n`, {path: path.join(site, 'versioned_docs/version-0.5/release-notes.md')});
  assert.deepEqual(snapshot.children.map((node) => node.type), ['heading', 'mdxFlowExpression', 'list']);

  assert.throws(() => run(`## 0.5.767\n\n${marker}\n`), /Unreleased/);
});

test('collect writes the entries below the marker in the order shown', () => {
  const source = `# Release notes\n\n## Unreleased (0.6 line)\n\n${releaseNoteEntries.marker}\n\n`;
  const entries = [{text: '- **New** (Fixes #20).'}, {text: '- **Older** (Fixes #10).'}];
  const lines = `${entries[0].text}\n${entries[1].text}\n`;
  assert.equal(
    releaseNoteEntries.insertEntries(`${source}- Existing.\n\n## 0.5.767\n`, entries),
    `${source}${lines}- Existing.\n\n## 0.5.767\n`,
  );
  assert.equal(releaseNoteEntries.insertEntries(`${source}## 0.5.767\n`, entries), `${source}${lines}\n## 0.5.767\n`);
  // A CRLF checkout (core.autocrlf=true) is accepted and keeps its line endings.
  const crlf = (text) => text.replace(/\n/g, '\r\n');
  assert.equal(
    releaseNoteEntries.insertEntries(crlf(`${source}- Existing.\n\n## 0.5.767\n`), entries),
    crlf(`${source}${lines}- Existing.\n\n## 0.5.767\n`),
  );
  assert.equal(releaseNoteEntries.insertEntries(crlf(`${source}## 0.5.767\n`), entries), crlf(`${source}${lines}\n## 0.5.767\n`));
  assert.equal(releaseNoteEntries.insertEntries(crlf(`${source}## 0.5.767\n`), []), crlf(`${source}## 0.5.767\n`));
  assert.throws(() => releaseNoteEntries.insertEntries('## Unreleased (0.6 line)\n\n- Existing.\n\n', entries), /Unreleased/);
});

test(
  'the built release notes show the entry files first in the Unreleased list',
  {skip: !existsSync(builtReleaseNotes) && 'run npm run build first'},
  () => {
    const plain = (html) =>
      html
        .replace(/<[^>]+>/g, '')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;|&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
    const summary = (line) => /^- \*\*(.+?)\*\*/.exec(line)[1].replace(/`/g, '');
    const html = readFileSync(builtReleaseNotes, 'utf8');
    assert.doesNotMatch(html, /unreleased-release-note-entries/);
    const heading = html.search(/<h2[^>]*>Unreleased\b/);
    assert.ok(heading >= 0, 'Unreleased heading');
    const nextHeading = html.indexOf('<h2', heading + 1);
    const section = html.slice(heading, nextHeading);
    const lists = section.match(/<ul[\s>]/g) ?? [];
    const entries = releaseNoteEntries.readEntries(undefined, {warn() {}});
    const existing = /^- .*$/m.exec(releaseNotesSource().split(releaseNoteEntries.marker)[1].split(/^## /m)[0]);
    if (entries.length === 0 && !existing) {
      return;
    }
    assert.equal(lists.length, 1, 'one list in the Unreleased section');
    const list = plain(section.slice(section.search(/<ul[\s>]/), section.lastIndexOf('</ul>')));
    let previous = -1;
    for (const line of [...entries.map((entry) => entry.text), ...(existing ? [existing[0]] : [])]) {
      const at = list.indexOf(summary(line), previous + 1);
      assert.ok(at > previous, `${summary(line)}: listed in order`);
      previous = at;
    }
    if (existsSync(builtSnapshotReleaseNotes)) {
      const snapshot = plain(readFileSync(builtSnapshotReleaseNotes, 'utf8'));
      for (const entry of entries) {
        assert.ok(!snapshot.includes(summary(entry.text)), `${entry.file}: not in the released snapshot`);
      }
    }
  },
);

test('release metadata and installation stay aligned', () => {
  assert.equal(release.docsVersion, versions[0]);
  assert.equal(release.tag, `v${release.version}`);
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    const install = readFileSync(path.join(site, directory, 'getting-started/install.md'), 'utf8');
    assert.ok(install.includes(`Gsharp.Templates::${release.version}`));
    assert.ok(install.includes(`Gsharp.NET.Sdk/${release.version}`));
    const notes = readFileSync(path.join(site, directory, 'release-notes.md'), 'utf8');
    assert.ok(notes.includes(`commit \`${release.sourceCommit}\``), `${directory}: published tag commit`);
  }
});

test('released byte-string guidance includes scalar and code-point APIs', () => {
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    const spec = readFileSync(path.join(site, directory, 'ref/spec.md'), 'utf8')
      .split('### Byte-string literals')[1].split('### Boolean and nil literals')[0];
    const tour = readFileSync(path.join(site, directory, 'tour/types.md'), 'utf8')
      .split('## Immutable byte strings')[1].split('\n## ')[0];
    const feature = readFileSync(path.join(site, directory, 'ref/feature-matrix.md'), 'utf8')
      .split('\n').find((line) => line.startsWith('| Immutable byte strings |'));
    const library = readFileSync(path.join(site, directory, 'ref/standard-library.md'), 'utf8')
      .split('\n').find((line) => line.startsWith('| Immutable bytes |'));
    for (const source of [spec, tour, feature, library]) {
      assert.ok(source.includes('DecodeUtf8Scalars'), `${directory}: scalar iteration`);
      assert.ok(source.includes('FromCodePoints'), `${directory}: code-point encoding`);
      assert.ok(source.includes('DecodeCodePoints'), `${directory}: code-point decoding`);
      assert.doesNotMatch(source, /Next[- ]only|remain[s]? deferred|not included in this tag/i);
    }
  }
});

test('all current and released articles have intentional descriptions', () => {
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    const files = documents(path.join(site, directory));
    assert.ok(files.length >= 47, `${directory}: non-vacuous inventory`);
    for (const file of files) {
      const frontMatter = readFileSync(file, 'utf8').split('---')[1];
      assert.match(frontMatter, /^description: ".+"/m, file);
    }
  }
});

test('released native features retain legacy anchors without preview-only guidance', () => {
  const sections = [
    ['guide/types-and-values.md', 'Native protocols', 'native-protocols-next-adr-0205'],
    ['ref/spec.md', 'UTF-8 span literals', 'utf-8-span-literals-next'],
    ['ref/clr-interop.md', 'Native CLR span aliases', 'native-clr-span-aliases-next'],
    ['ref/clr-interop.md', 'Native protocol contract boundary', 'native-protocol-contract-boundary-next'],
    ['ref/diagnostics.md', 'Fixed-array ABI imports', 'fixed-array-abi-imports-next-adr-0210-f1'],
    ['ref/diagnostics.md', 'Native protocols', 'native-protocols-next-adr-0205'],
    ['ref/diagnostics.md', 'Native CLR span aliases', 'native-clr-span-aliases-next-adr-0211'],
  ];
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    for (const [page, title, anchor] of sections) {
      const source = readFileSync(path.join(site, directory, page), 'utf8');
      assert.doesNotMatch(source, new RegExp(`^#{2,3} ${title}[^\\n]*Next`, 'm'), `${directory}/${page}`);
      assert.ok(source.includes(`{/* #${anchor} */}`), `${directory}/${page}: legacy ${anchor}`);
    }
    const guide = readFileSync(path.join(site, directory, 'guide/types-and-values.md'), 'utf8')
      .split('## Native protocols')[1].split('```')[0];
    assert.match(guide, /available in the published SDK/);
    assert.doesNotMatch(guide, /development feature|0\.5\.212/);
    const spec = readFileSync(path.join(site, directory, 'ref/spec.md'), 'utf8')
      .split('### UTF-8 span literals')[1].split('### Byte-string literals')[0];
    assert.match(spec, /available in the published SDK/);
    assert.doesNotMatch(spec, /unreleased compiler feature/);
    const matrix = readFileSync(path.join(site, directory, 'ref/feature-matrix.md'), 'utf8')
      .split('\n').find((line) => line.startsWith('| Native protocols'));
    assert.ok(matrix);
    assert.doesNotMatch(matrix, /\(Next\)/);
  }
});

test('ordinary documentation links retain their version', () => {
  for (const directory of [
    'docs',
    ...versions.map((version) => `versioned_docs/version-${version}`),
  ]) {
    for (const file of documents(path.join(site, directory))) {
      const prose = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
      assert.doesNotMatch(prose, /\]\(\/docs\/(?!next\/|0\.\d+\/)/, file);
    }
  }
});

test('current and released diagnostic catalogues contain one row per ID', () => {
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    const source = readFileSync(path.join(site, directory, 'ref/diagnostics.md'), 'utf8');
    const ids = [...source.matchAll(/^\|\s*(GS\d{4})\s*\|/gm)].map((match) => match[1]);
    assert.ok(ids.length > 400, `${directory}: non-vacuous diagnostic inventory`);
    assert.equal(new Set(ids).size, ids.length, `${directory}: duplicate diagnostic rows`);
  }
});

test('active delegate documentation uses standalone declarations, not type aliases', () => {
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    for (const page of ['guide/declarations-and-packages.md', 'guide/types-and-values.md']) {
      const source = readFileSync(path.join(site, directory, page), 'utf8');
      assert.ok(
        source.includes('standalone `delegate Name(parameters) ReturnType;`'),
        `${directory}/${page}: canonical declaration`,
      );
      assert.doesNotMatch(
        source,
        /type alias whose RHS is `delegate|Named-delegate declarations keep the `func`|aliases .* and named delegates|[.:];/,
        `${directory}/${page}: obsolete or malformed delegate guidance`,
      );
    }
    const spec = readFileSync(path.join(site, directory, 'ref/spec.md'), 'utf8');
    assert.match(spec, /DelegateDecl\s+= Visibility\? "delegate" identifier .* ";" \./);
    assert.match(spec, /DelegateDecl\s+::= 'delegate' identifier .* ';'/);
    assert.doesNotMatch(spec, /DelegateAliasDecl|DelegateAliasTail|alias and named-delegate forms/);
    const diagnostics = readFileSync(path.join(site, directory, 'ref/diagnostics.md'), 'utf8');
    const delegates = diagnostics
      .split('## Named delegate type diagnostics (GS0233)')[1]
      .split('\n## ')[0];
    assert.ok(delegates.includes('delegate Predicate[T any](value T) bool;'));
    assert.doesNotMatch(delegates, /right-hand side|type Predicate/);
    assert.doesNotMatch(diagnostics, /`delegate func\(\.\.\.\)` named-delegate declarations/);
  }
});

test('tutorial source and output match the canonical showcase fixture', () => {
  const checkedDocs = {
    WebsiteData: ['tutorials/getting-started.md'],
    WebsiteBindings: ['guide/effective-gsharp.md'],
    WebsiteKotlin: ['bridges/gsharp-for-kotlin-developers.md'],
    WebsiteSwift: ['bridges/gsharp-for-swift-developers.md'],
    WebsiteFallthrough: ['tour/control-flow.md'],
    WebsiteConcurrency: ['guide/concurrency.md', 'tour/concurrency.md', 'tutorials/concurrency.md'],
    WebsiteNativeSlices: ['tour/types.md'],
  };
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    for (const [sample, pages] of Object.entries(checkedDocs)) {
      const source = readFileSync(path.join(site, `../samples/${sample}.gs`), 'utf8').replace(/\r\n/g, '\n').trim();
      const output = readFileSync(path.join(site, `../samples/${sample}.golden`), 'utf8').replace(/\r\n/g, '\n').trim();
      for (const page of pages) {
        const tutorial = readFileSync(path.join(site, directory, page), 'utf8').replace(/\r\n/g, '\n');
        assert.ok(tutorial.includes(source), `${directory}/${page}: source must match ${sample}`);
        assert.ok(
          tutorial.includes(`\`\`\`text\n${output}\n\`\`\``),
          `${directory}/${page}: expected output`,
        );
      }
    }
  }
});

test('the ten-pattern comparison matches its executed bundle and benchmark source', () => {
  const examples = JSON.parse(
    readFileSync(path.join(site, 'src/data/concurrency-examples.json'), 'utf8'),
  );
  const checks = JSON.parse(
    readFileSync(path.join(site, 'static/data/concurrency-checks.json'), 'utf8'),
  );
  const measurements = JSON.parse(
    readFileSync(path.join(site, 'static/data/concurrency-bench.json'), 'utf8'),
  );
  assert.equal(examples.patterns.length, 10);
  assert.equal(new Set(examples.patterns.map((p) => p.id)).size, 10);
  assert.equal(checks.bundleSha256, examples.bundleSha256);
  assert.equal(checks.sdkVersion, release.version);
  for (const pattern of examples.patterns) {
    assert.ok(checks.patterns.some((entry) => entry.id === pattern.id && entry.passed));
    for (const name of pattern.benchmarks) {
      if (measurements.status === 'available')
        assert.ok(measurements.scenarios.some((row) => row.name === name));
    }
  }
  if (measurements.status === 'available') {
    assert.equal(measurements.source.commit.length, 40);
    assert.equal(measurements.measurement.wholeRuns, 3);
    for (const row of measurements.scenarios) {
      if (!row.goScenario) {
        assert.equal(row.go, null);
        assert.equal(row.jitOverGo, null);
        assert.equal(row.aotOverGo, null);
      }
    }
  } else {
    assert.ok(measurements.reason);
    assert.equal(measurements.scenarios.length, 0);
  }
});

test('active teaching pages do not recommend the retired concurrency gate', () => {
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    for (const name of ['guide/effective-gsharp.md', 'tutorials/concurrency.md']) {
      const text = readFileSync(path.join(site, directory, name), 'utf8');
      assert.doesNotMatch(
        text,
        /which opt in with|is an opt-in\s+extension|is an\s+opt-in extension/,
      );
      assert.doesNotMatch(text, /let count int = 0/);
    }
  }
});

test('active control-flow documentation describes supported explicit fallthrough', () => {
  const pages = [
    'ref/spec.md',
    'ref/feature-matrix.md',
    'tour/control-flow.md',
    'tutorials/control-flow.md',
    'bridges/gsharp-for-go-developers.md',
    'guide/expressions-and-statements.md',
  ];
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    for (const page of pages) {
      const text = readFileSync(path.join(site, directory, page), 'utf8');
      assert.doesNotMatch(
        text,
        /does not support fallthrough|fallthrough.{0,60}reserved.{0,80}(?:diagnostic|unsupported)|FallthroughStmt[^\n]*unsupported/i,
        `${directory}/${page}`,
      );
    }
    const matrix = readFileSync(path.join(site, directory, 'ref/feature-matrix.md'), 'utf8');
    assert.match(matrix, /\| `fallthrough` \| Supported \|/);
  }
});

test('Trail uses the release while authentic editor evidence remains explicitly historical', () => {
  const source = readFileSync(path.join(site, '../samples/Trail/Program.gs'), 'utf8').replace(/\r\n/g, '\n');
  const project = readFileSync(path.join(site, '../samples/Trail/Trail.gsproj'), 'utf8');
  const capture = JSON.parse(readFileSync(path.join(site, 'static/img/trail-editor.json'), 'utf8'));
  assert.ok(project.includes(`Gsharp.NET.Sdk/${release.version}`));
  assert.equal(capture.applicationSdk, '0.4.591');
  assert.equal(capture.extension, 'gsharplang.vscode-gsharp 0.4.591');
  assert.equal(capture.sourceSha256, createHash('sha256').update(source).digest('hex'));
  const component = readFileSync(path.join(site, 'src/components/EditorProof/index.tsx'), 'utf8');
  assert.match(component, /Historical capture:/);
  assert.match(component, /extension \{capture\.extension\}/);
  assert.match(component, /application SDK\{' '\}/);
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    const tutorial = readFileSync(path.join(site, directory, 'tutorials/trail.md'), 'utf8');
    assert.ok(tutorial.includes(`trail-${release.version}.zip`));
    for (const [, excerpt] of tutorial.matchAll(/```gsharp\n([\s\S]*?)\n```/g)) {
      const unindentedSource = source
        .toString()
        .split('\n')
        .map((line) => line.trim())
        .join('\n');
      const unindentedExcerpt = excerpt
        .split('\n')
        .map((line) => line.trim())
        .join('\n');
      assert.ok(unindentedSource.includes(unindentedExcerpt), `${directory}: Trail source excerpt`);
    }
  }
});

test('release refresh preserves legacy anchors at their replacement sections', () => {
  const anchors = {
    'design-decisions.md': ['04-adrs-0157-0165'],
    'extensions/go-builtins.md': [
      'length-and-capacity--len--cap',
      'append--append',
      'delete--delete',
    ],
    'ref/spec.md': ['go-style-built-ins-import-gsharpextensionsgo'],
    'ref/diagnostics.md': [
      'go-flavored-concurrency-requires-import-gsharpextensionsgo-gs0316',
      'go-style-built-ins-require-import-gsharpextensionsgo-gs0317',
    ],
    'ref/standard-library.md': ['intrinsic-functions-and-operations', 'gsharpextensionsgo'],
  };
  for (const [file, ids] of Object.entries(anchors)) {
    const source = readFileSync(path.join(site, 'versioned_docs/version-0.4', file), 'utf8');
    for (const id of ids) assert.ok(source.includes(`id="${id}"`), `${file}: ${id}`);
  }
});
