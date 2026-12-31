import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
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
      operator: ['operator'], string: ['string', 'raw-string', 'byte-string', 'utf8-string'], format: ['format'],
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

test('Prism keeps UTF-8 span literals distinct, text-escaped, and non-interpolating', () => {
  registerGrammar();
  function types(tokens) {
    return tokens.flatMap((token) => typeof token === 'string'
      ? [] : [token.type, ...(Array.isArray(token.content) ? types(token.content) : [])]);
  }
  for (const input of ['u8"$name${literal}"', 'u8"${"', 'u8"\\xF\\U0001F600"']) {
    const actual = types(Prism.tokenize(input, Prism.languages.gsharp));
    assert.ok(actual.includes('utf8-string'), input);
    assert.ok(!actual.includes('interpolation'), input);
  }
  for (const input of ['au8"x"', 'éu8"x"', '$u8"x"', 'U8"x"', 'u8 "x"']) {
    assert.ok(!types(Prism.tokenize(input, Prism.languages.gsharp)).includes('utf8-string'), input);
  }
});

test('Prism handles all 11 annotation targets, dotted names, doc comments, extension methods, and calls', () => {
  registerGrammar();
  function flatTokens(tokens) {
    return tokens.flatMap((token) => typeof token === 'string'
      ? []
      : [{type: token.type, alias: token.alias, content: typeof token.content === 'string' ? token.content : ''},
        ...(Array.isArray(token.content) ? flatTokens(token.content) : [])]);
  }
  const targets = [
    'assembly', 'module', 'file', 'field', 'param',
    'return', 'type', 'method', 'property', 'event', 'genericparam',
  ];
  for (const target of targets) {
    const items = flatTokens(Prism.tokenize(`@${target}:System.Example`, Prism.languages.gsharp));
    assert.ok(items.some((t) => t.type === 'annotation-target' && t.content === target), target);
    assert.ok(items.some((t) => t.type === 'targeted-annotation' && t.content === 'System.Example'), target);
  }
  const dotted = flatTokens(Prism.tokenize('@System.Obsolete', Prism.languages.gsharp));
  assert.ok(dotted.some((t) => t.type === 'annotation' && t.content === '@System.Obsolete'));

  // `=>` is not a G# operator: it must split into `=` and `>`.
  const arrow = flatTokens(Prism.tokenize('=>', Prism.languages.gsharp));
  assert.deepEqual(arrow.map((t) => t.content), ['=', '>']);

  // PascalCase calls highlight as functions, not class names; keywords stay keywords.
  const call = flatTokens(Prism.tokenize('Console.WriteLine("hi")', Prism.languages.gsharp));
  assert.ok(call.some((t) => t.type === 'class-name' && t.content === 'Console'));
  assert.ok(call.some((t) => t.type === 'function' && t.content === 'WriteLine'));
  assert.ok(!call.some((t) => t.type === 'class-name' && t.content === 'WriteLine'));
  const kwCall = flatTokens(Prism.tokenize('if (ok) { typeof(int32) }', Prism.languages.gsharp));
  assert.ok(kwCall.some((t) => t.type === 'keyword' && t.content === 'if'));
  assert.ok(kwCall.some((t) => t.type === 'contextual-keyword' && t.content === 'typeof'));

  // Extension methods (including nested generic constraints and contextual names) highlight as function,
  // while function literals with ordinary or function-type returns preserve keyword/type scopes.
  const ext = flatTokens(Prism.tokenize('func (value int32) Echo[T](item T) T { return item }', Prism.languages.gsharp));
  assert.ok(ext.some((t) => t.type === 'extension-function-declaration' && t.content === 'Echo'));
  const nestedExt = flatTokens(Prism.tokenize('func (s B) N[T IComparable[T]](x T) int32 { return 2 }', Prism.languages.gsharp));
  assert.ok(nestedExt.some((t) => t.type === 'extension-function-declaration' && t.content === 'N'));
  assert.ok(!nestedExt.some((t) => t.type === 'class-name' && t.content === 'N'));
  for (const name of ['init', 'make', 'ref', 'unmanaged']) {
    const ctxExt = flatTokens(Prism.tokenize(`func (s Box) ${name}(x int32) int32 { return x }`, Prism.languages.gsharp));
    assert.ok(ctxExt.some((t) => t.type === 'extension-function-declaration' && t.content === name), name);
  }
  const refZeroArgExt = flatTokens(Prism.tokenize('func (s Box) ref() int32 { return 1 }', Prism.languages.gsharp));
  assert.ok(refZeroArgExt.some((t) => t.type === 'extension-function-declaration' && t.content === 'ref'));
  const unmanagedArrowObjExt = flatTokens(Prism.tokenize('func (s Box) unmanaged() -> object {}', Prism.languages.gsharp));
  assert.ok(unmanagedArrowObjExt.some((t) => t.type === 'extension-function-declaration' && t.content === 'unmanaged'));
  for (const code of [
    'func (s Box) Echo[T](scoped []int32) {}',
    'func (s Box) Echo(scoped (int32, int32)) {}',
    'func (s Box) Echo(scoped () -> int32) {}',
    'func (s Box) Echo(scoped ref x int32) {}',
  ]) {
    const tokens = flatTokens(Prism.tokenize(code, Prism.languages.gsharp));
    assert.ok(tokens.some((t) => t.type === 'extension-function-declaration' && t.content === 'Echo'), code);
    assert.ok(!tokens.some((t) => t.type === 'class-name' && t.content === 'Echo'), code);
  }
  const lam = flatTokens(Prism.tokenize('func (x int32) int32 { return x }', Prism.languages.gsharp));
  assert.ok(!lam.some((t) => t.type === 'extension-function-declaration'));
  assert.ok(lam.filter((t) => t.type === 'builtin-type' && t.content === 'int32').length === 2);
  for (const [label, code, expectedKeyword, expectedCount] of [
    ['func return', 'func (x int32) func() int32 { return nil }', 'func', 2],
    ['async arrow return', 'func (x int32) async () -> int32 { return nil }', 'async', 1],
    ['ref tuple return', 'func (i int32) ref (int32, int32) { return ref pairs[i] }', 'ref', 2],
    ['expr ref named-tuple return', 'let f = func (i int32) ref (a int32, b int32) { return ref pairs[i] }', 'ref', 2],
    ['unmanaged pointer return', 'func (x int32) unmanaged[Cdecl](int32) -> int32 { return p }', 'unmanaged', 1],
    ['expr unmanaged pointer return', 'let f = func (x int32) unmanaged[Cdecl](int32) -> int32 { return p }', 'unmanaged', 1],
    ['unmanaged zero-arg pointer return', 'func (x int32) unmanaged[Cdecl]() -> int32 { return p }', 'unmanaged', 1],
  ]) {
    const tokens = flatTokens(Prism.tokenize(code, Prism.languages.gsharp));
    assert.ok(!tokens.some((t) => t.type === 'extension-function-declaration'), label);
    assert.equal(
      tokens.filter((t) => (t.type === 'keyword' || t.type === 'contextual-keyword') && t.content === expectedKeyword).length,
      expectedCount,
      label,
    );
  }

  // Doc comments highlight KDoc tags.
  const tags = ['@summary', '@remarks', '@param', '@typeparam', '@returns', '@value', '@exception', '@seealso', '@inheritdoc'];
  for (const tag of tags) {
    const doc = flatTokens(Prism.tokenize(`/// ${tag} description`, Prism.languages.gsharp));
    assert.ok(doc.some((t) => t.type === 'doc-comment'), tag);
    assert.ok(doc.some((t) => t.type === 'doc-tag' && t.content === tag), tag);
  }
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

test('each diagram has an accessible title', () => {
  for (const directory of ['docs', `versioned_docs/version-${release.docsVersion}`]) {
    for (const file of documents(path.join(site, directory))) {
      for (const [, diagram] of readFileSync(file, 'utf8').matchAll(/^```mermaid\n([\s\S]*?)^```/gm)) {
        assert.match(diagram, /^\s*accTitle: \S/m, `${path.relative(site, file)}: add accTitle to the diagram`);
      }
    }
  }
});

test('released native features avoid preview-only guidance and drop dev-only anchors in Next', () => {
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
      const cleanHeading = new RegExp(`^#{2,3} ${title}$`, 'm');
      const legacyHeading = new RegExp(`^#{2,3} ${title} \\{/\\* #${anchor} \\*/\\}$`, 'm');
      assert.doesNotMatch(source, new RegExp(`^#{2,3} ${title}[^\\n]*Next`, 'm'), `${directory}/${page}`);
      if (directory === 'docs') {
        assert.match(source, cleanHeading, `${directory}/${page}: clean heading for ${title}`);
        assert.ok(!source.includes(`{/* #${anchor} */}`), `${directory}/${page}: dev-only anchor ${anchor} removed`);
      } else {
        assert.ok(
          cleanHeading.test(source) || legacyHeading.test(source),
          `${directory}/${page}: expected clean or legacy heading for ${title}`,
        );
      }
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
        // A released snapshot keeps the layout of its release: it must match the sample
        // except for white space, which gsfmt can change after the release.
        const compact = (text) => text.replace(/\s+/g, '');
        assert.ok(
          directory === 'docs' ? tutorial.includes(source) : compact(tutorial).includes(compact(source)),
          `${directory}/${page}: source must match ${sample}`,
        );
        assert.ok(
          tutorial.includes(`\`\`\`text\n${output}\n\`\`\``),
          `${directory}/${page}: expected output`,
        );
      }
    }
  }
});

test('the Go bridge example matches its G# and Go samples', () => {
  // Current docs only: the released snapshots must not change.
  const read = (file) =>
    readFileSync(path.join(site, '../samples', file), 'utf8').replace(/\r\n/g, '\n').trim();
  const page = readFileSync(path.join(site, 'docs/bridges/gsharp-for-go-developers.md'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  assert.ok(
    page.includes(`\`\`\`gsharp title="counter.gs"\n${read('WebsiteGo.gs')}\n\`\`\``),
    'G# source must match WebsiteGo.gs',
  );
  assert.ok(
    page.includes(`\`\`\`text\n${read('WebsiteGo.golden')}\n\`\`\``),
    'output must match WebsiteGo.golden',
  );
  assert.ok(
    page.includes(`\`\`\`go title="main.go"\n${read('GoBridge/main.go')}\n\`\`\``),
    'Go source must match GoBridge/main.go',
  );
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

// Lines between `// hide-start` and `// hide-end`, and the line after
// `// hide-next-line`, compile with a block but are not shown (#6524).
function visibleCode(code) {
  return `${code.replace(/\r\n/g, '\n')}\n`
    .replace(/^[ \t]*\/\/ hide-start\n[\s\S]*?^[ \t]*\/\/ hide-end\n/gm, '')
    .replace(/^[ \t]*\/\/ hide-next-line\n.*\n/gm, '')
    .replace(/\n$/, '');
}

test('Trail uses the release and editor captures match the current SDK and source', () => {
  const source = readFileSync(path.join(site, '../samples/Trail/Program.gs'), 'utf8').replace(/\r\n/g, '\n');
  const project = readFileSync(path.join(site, '../samples/Trail/Trail.gsproj'), 'utf8');
  const capture = JSON.parse(
    readFileSync(path.join(site, 'static/img/trail-editor-0.5.767.json'), 'utf8'),
  );
  assert.ok(project.includes(`Gsharp.NET.Sdk/${release.version}`));
  assert.equal(capture.applicationSdk, '0.5.767');
  assert.equal(capture.extension, 'gsharplang.vscode-gsharp 0.5.767');
  assert.equal(capture.sourceSha256, createHash('sha256').update(source).digest('hex'));
  const component = readFileSync(path.join(site, 'src/components/EditorProof/index.tsx'), 'utf8');
  assert.match(component, /Captured in \{capture\.editor\}/);
  assert.match(component, /\{capture\.extension\}/);
  assert.match(component, /G# SDK \{capture\.applicationSdk\}/);
  for (const directory of ['docs', `versioned_docs/version-${versions[0]}`]) {
    const tutorial = readFileSync(path.join(site, directory, 'tutorials/trail.md'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(tutorial.includes(`trail-${release.version}.zip`));
    for (const [, excerpt] of tutorial.matchAll(/```gsharp\n([\s\S]*?)\n```/g)) {
      const unindentedSource = source
        .toString()
        .split('\n')
        .map((line) => line.trim())
        .join('\n');
      const unindentedExcerpt = visibleCode(excerpt)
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

test('design-decisions index covers all ADRs without duplicates, broken links, or stale status', () => {
  const adrFiles = readdirSync(path.join(site, '../docs/adr'))
    .filter((name) => name.endsWith('.md') && name !== '0000-template.md')
    .sort();
  assert.ok(adrFiles.length > 200, 'non-vacuous ADR inventory');
  const adrFileSet = new Set(adrFiles);
  const companionFiles = new Set(['0208-narrowing-probe-corpus.md']);
  const allowedStatuses = new Set([
    'Accepted',
    'Amended',
    'Partially superseded',
    'Superseded',
    'Proposed',
    'Withdrawn',
  ]);
  const targets = [
    {directory: 'docs', ref: 'main', requireFullCoverage: true},
    {directory: `versioned_docs/version-${versions[0]}`, ref: release.tag, requireFullCoverage: false},
  ];
  for (const {directory, ref, requireFullCoverage} of targets) {
    const source = readFileSync(path.join(site, directory, 'design-decisions.md'), 'utf8');
    const prefix = `https://github.com/DavidObando/gsharp/blob/${ref}/docs/adr/`;
    const rowFiles = [];
    const companionLinks = new Set();
    let currentSection = '';
    let previousNum = -1;
    let tableHeaders = 0;

    for (const match of source.matchAll(
      /https:\/\/github\.com\/DavidObando\/gsharp\/(blob|tree)\/([^/\s)]+)\/docs\/adr(?:\/([^)\s#]+))?/g,
    )) {
      const [, kind, urlRef, file] = match;
      assert.equal(urlRef, ref, `${directory}: ADR link must use ref ${ref}, found ${match[0]}`);
      if (kind === 'blob') {
        assert.ok(file && adrFileSet.has(file), `${directory}: broken ADR link ${match[0]}`);
        if (companionFiles.has(file)) companionLinks.add(file);
      }
    }

    for (const [index, rawLine] of source.split('\n').entries()) {
      const lineNumber = index + 1;
      const line = rawLine.trim();
      if (line.startsWith('## ')) {
        currentSection = line.slice(3).trim();
        previousNum = -1;
        continue;
      }
      if (line.startsWith('| ADR |')) {
        assert.equal(
          line,
          '| ADR | Status | Title | Summary |',
          `${directory}:${lineNumber} [${currentSection}]: unified 4-column table header`,
        );
        tableHeaders++;
        continue;
      }
      if (line === '| --- | --- | --- | --- |') {
        continue;
      }
      const isTableOrSectionAdrLine =
        line.startsWith('|') || (currentSection !== '' && line.includes('/docs/adr/'));
      if (!isTableOrSectionAdrLine) {
        continue;
      }
      const row = line.match(/^\|\s*\[(\d{4})\]\(([^)]+)\)\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]+)\|$/);
      assert.ok(
        row,
        `${directory}:${lineNumber} [${currentSection}]: malformed ADR table row: ${line}`,
      );
      const [, numText, url, status, title, summary] = row.map((part) => part.trim());
      assert.ok(url.startsWith(prefix), `${directory}:${lineNumber}: ${numText} must link to ${ref} (${url})`);
      const file = url.slice(prefix.length);
      assert.ok(adrFileSet.has(file), `${directory}:${lineNumber}: ${numText} points to existing file ${file}`);
      assert.equal(
        file.slice(0, 4),
        numText,
        `${directory}:${lineNumber}: displayed number ${numText} must match filename ${file}`,
      );
      assert.ok(allowedStatuses.has(status), `${directory}:${lineNumber}: unexpected status "${status}" on ${file}`);
      assert.ok(title.length > 0 && summary.length > 0, `${directory}:${lineNumber}: non-empty title/summary on ${file}`);
      const num = Number(numText);
      assert.ok(num >= previousNum, `${directory}:${lineNumber} [${currentSection}]: out-of-order ADR ${numText} after ${previousNum}`);
      previousNum = num;
      rowFiles.push(file);
    }

    assert.ok(tableHeaders >= 9, `${directory}: expected topical ADR tables`);
    assert.ok(rowFiles.length > 200, `${directory}: non-vacuous ADR row count`);
    assert.equal(new Set(rowFiles).size, rowFiles.length, `${directory}: duplicate ADR rows`);
    if (requireFullCoverage) {
      const covered = new Set([...rowFiles, ...companionLinks]);
      const missing = adrFiles.filter((file) => !covered.has(file));
      assert.deepEqual(missing, [], `${directory}: unindexed files in docs/adr/`);
    }
    for (const anchor of ['03-adrs-0105-0146', '04-adrs-0157-0165', '04-adrs-0157-0166']) {
      assert.ok(source.includes(`id="${anchor}"`), `${directory}: legacy anchor ${anchor}`);
    }
    assert.doesNotMatch(
      source,
      /scalar APIs and release adoption remain separate|until three nightlies have run|emits the soft `GS0315` warning before removal/i,
      `${directory}: stale ADR summary text`,
    );
  }
});

test('Reference navbar activeBaseRegex covers design-decisions and release-notes', () => {
  const config = readFileSync(path.join(site, 'docusaurus.config.ts'), 'utf8');
  const match = config.match(/to:\s*'\/reference',\s*activeBaseRegex:\s*\n?\s*'([^']+)'/);
  assert.ok(match, 'Reference navbar activeBaseRegex found');
  const regex = new RegExp(match[1]);
  for (const route of [
    '/reference',
    '/docs/ref/spec',
    '/docs/faq',
    '/docs/design-decisions',
    '/docs/next/design-decisions',
    `/docs/${versions[0]}/design-decisions`,
    '/docs/release-notes',
    '/docs/next/release-notes',
  ]) {
    assert.ok(regex.test(route), `Reference activeBaseRegex must match ${route}`);
  }
  assert.ok(!regex.test('/docs/tour'), 'Reference activeBaseRegex must not match unrelated routes');
});

test('current docs stay free of factual regressions, stale release callouts, and inline ADR citations', () => {
  const docsDir = path.join(site, 'docs');
  const spec = readFileSync(path.join(docsDir, 'ref/spec.md'), 'utf8');
  const stdlib = readFileSync(path.join(docsDir, 'ref/standard-library.md'), 'utf8');
  const interop = readFileSync(path.join(docsDir, 'ref/clr-interop.md'), 'utf8');
  const designDecisions = readFileSync(path.join(docsDir, 'design-decisions.md'), 'utf8');

  const specProse = spec.replace(/```[\s\S]*?```/g, '');
  assert.doesNotMatch(specProse, /backslash escapes are not interpreted|doubled quotes, as in/i);
  assert.match(specProse, /interpret the same backslash escapes as character literals/);
  assert.doesNotMatch(specProse, /Top-level variables become heap-rooted\s+static fields and cannot hold CLR ref structs/);
  assert.match(specProse, /entry-point-local IL slots inside `<Main>\$`/);
  assert.doesNotMatch(specProse, /(?:^|\s)\/\s\s|implicit  rule|for the design rationale|\(\.\/diagnostics\)|byte-string-literals-development/m);

  assert.doesNotMatch(stdlib, /not built-in primitive names/i);
  assert.match(stdlib, /Signed integers: unary `\+`, unary `-`, `~`;[^\n]*`>>>`/);
  assert.match(stdlib, /Unsigned integers: unary `\+`, `~`;[^\n]*`>>>`/);
  assert.match(stdlib, /`>>>=`/);

  const unsupportedInterop = interop.split('## Unsupported interop surface')[1];
  assert.ok(unsupportedInterop);
  assert.doesNotMatch(unsupportedInterop, /default parameter values in G# declarations/i);
  assert.doesNotMatch(interop, /\(\.\/diagnostics\)/);

  const adr0233Row = designDecisions.split('\n').find((line) => line.includes('[0233]('));
  assert.ok(adr0233Row);
  assert.match(adr0233Row, /\|\s*Accepted\s*\|/);
  assert.doesNotMatch(adr0233Row, /\|\s*Proposed\s*\|/);

  const allDocs = documents(docsDir);
  assert.ok(allDocs.length >= 47, 'non-vacuous docs inventory');
  for (const file of allDocs) {
    const rel = path.relative(docsDir, file);
    if (rel === 'release-notes.md') continue;
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\b0\.5\.(?:212|767|803)\b|separate\s+repository SDK-pin update/i, rel);
    if (rel !== 'design-decisions.md') {
      assert.doesNotMatch(text, /\bADR-\d{4}\b/, rel);
    }
  }
});
