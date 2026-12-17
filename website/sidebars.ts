import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';

// Explicit sidebars mirror the documentation information architecture.
// Three top-level surfaces: Learn, Reference, Tooling.
const sidebars: SidebarsConfig = {
  learnSidebar: [
    'intro',
    {
      type: 'category',
      label: 'Get started',
      collapsed: false,
      items: ['getting-started/install', 'getting-started/quickstart'],
    },
    {
      type: 'category',
      label: 'Tour of G#',
      link: {type: 'doc', id: 'tour/index'},
      items: [
        'tour/basics',
        'tour/types',
        'tour/control-flow',
        'tour/concurrency',
        'tour/dotnet-interop',
      ],
    },
    {
      type: 'category',
      label: 'Core language guide',
      items: [
        'guide/effective-gsharp',
        'guide/lexical-structure',
        'guide/declarations-and-packages',
        'guide/types-and-values',
        'guide/expressions-and-statements',
        'guide/concurrency',
        'guide/errors-and-cleanup',
        {
          type: 'category',
          label: 'Go-style extensions',
          items: ['extensions/go-concurrency', 'extensions/go-builtins'],
        },
      ],
    },
    {
      type: 'category',
      label: 'Tutorials',
      items: [
        {
          type: 'category',
          label: 'Guided projects',
          items: [
            'tutorials/trail',
            'tutorials/getting-started',
            'tutorials/project-and-packages',
          ],
        },
        {
          type: 'category',
          label: 'Topic walkthroughs',
          items: [
            'tutorials/data-and-types',
            'tutorials/control-flow',
            'tutorials/concurrency',
            'tutorials/async-and-sequences',
            'tutorials/dotnet-interop',
          ],
        },
      ],
    },
    {
      type: 'category',
      label: 'Coming from another language',
      items: [
        'bridges/gsharp-for-csharp-developers',
        'bridges/gsharp-for-go-developers',
        'bridges/gsharp-for-kotlin-developers',
        'bridges/gsharp-for-swift-developers',
      ],
    },
  ],

  referenceSidebar: [
    'ref/quick-reference',
    'ref/spec',
    'ref/standard-library',
    'ref/clr-interop',
    'ref/feature-matrix',
    'ref/diagnostics',
    'design-decisions',
    'release-notes',
    'faq',
  ],

  toolingSidebar: [
    'tooling/sdk-projects',
    'tooling/vscode',
    'tooling/visual-studio',
    'tooling/repl',
    'tooling/gsfmt',
    'tooling/debugging',
    'tooling/analyzers',
    'tooling/gsgen',
    'tooling/cs2gs',
    'tooling/go2gs',
    'tooling/gsc',
    'tooling/lsp',
    'tooling/compiler-library',
    'tooling/compiler-architecture',
    'playground',
  ],
};

export default sidebars;
