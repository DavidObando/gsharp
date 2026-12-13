import {useState, type ReactNode} from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import CodeBlock from '@theme/CodeBlock';
import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import InstallCommands from '@site/src/components/InstallCommands';
import {heroExample, languageExamples, type LanguageExample} from '@site/src/data/examples';
import EditorProof from '@site/src/components/EditorProof';
import release from '@site/src/data/release.json';
import styles from './index.module.css';

type CompareMode = 'gsharp' | 'csharp' | 'go';

const pillars = [
  {
    title: 'Concise & expressive',
    description:
      'Data classes, copy-with-update, top-level statements, and type inference keep focus on intent instead of ceremony.',
    icon: (
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m13 2-9 12h7l-1 8 9-12h-7l1-8Z" />
      </svg>
    ),
  },
  {
    title: 'Null-safe by default',
    description:
      'Explicit T? types, if let narrowing, and platform-type CLR interop make missing values visible at compile time.',
    icon: (
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
        <path d="m9 12 2 2 4-4" />
      </svg>
    ),
  },
  {
    title: 'Structured concurrency',
    description:
      'Channels, go, select, and scope join child work cleanly and propagate cancellation and errors over .NET tasks.',
    icon: (
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="6" cy="6" r="3" />
        <circle cx="18" cy="6" r="3" />
        <circle cx="12" cy="18" r="3" />
        <path d="M6 9v2a4 4 0 0 0 4 4h4a4 4 0 0 0 4-4V9" />
        <path d="M12 15v0" />
      </svg>
    ),
  },
  {
    title: 'Full .NET ecosystem',
    description:
      'Compile ordinary managed assemblies, use NuGet and LINQ directly, and mix G# with C# or F# in the same solution.',
    icon: (
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" />
        <path d="m12 12 8-4.5M12 12v9M12 12 4 7.5" />
      </svg>
    ),
  },
];

const showcaseHighlights = [
  {
    tag: 'Self-hosting',
    title: 'G# Compiler & Toolchain',
    description:
      'The compiler, language server, formatter, and migration tools are written in G# and built with the N-1 release.',
    to: '/showcase#g-the-language-builds-its-own-toolchain',
  },
  {
    tag: 'C# migration · Desktop + CLI',
    title: 'Oahu',
    description:
      'An Audible library manager with desktop and terminal clients over shared G# libraries, migrated from 15 C# projects.',
    to: '/showcase#oahu-an-existing-application-takes-the-migration-route',
  },
  {
    tag: 'Desktop application',
    title: 'Waikiki',
    description:
      'Resumable audiobook and music uploader for Yoto players with chapter extraction, auth, and persistent job state.',
    to: '/showcase#waikiki-from-an-audio-folder-to-a-yoto-playlist',
  },
  {
    tag: 'GUI framework · Vulkan',
    title: 'Goo',
    description:
      'A declarative, Vulkan-rendered desktop UI framework authored in G# and consumable from C#, F#, and G#.',
    to: '/showcase#goo-a-g-framework-with-a-multilingual-audience',
  },
];

function ExamplePanel({example}: {example: LanguageExample}): ReactNode {
  const [compare, setCompare] = useState<CompareMode>('gsharp');
  const activeComparison = compare === 'gsharp' ? null : example.comparisons[compare];

  return (
    <div className={styles.exampleGrid}>
      <div className={styles.exampleText}>
        <Heading as="h3">{example.title}</Heading>
        <p>{example.description}</p>
        <Link className="gs-text-link" to={example.to}>
          {example.link} <span aria-hidden="true">&rarr;</span>
        </Link>
        <p className="gs-small">Complete, verified G# sample.</p>
      </div>
      <div className={styles.exampleCode}>
        <div className={styles.compareBar} role="group" aria-label={`Compare ${example.label} code`}>
          <button
            type="button"
            className={compare === 'gsharp' ? styles.compareActive : undefined}
            aria-pressed={compare === 'gsharp'}
            onClick={() => setCompare('gsharp')}>
            G#
          </button>
          <button
            type="button"
            className={compare === 'csharp' ? styles.compareActive : undefined}
            aria-pressed={compare === 'csharp'}
            onClick={() => setCompare('csharp')}>
            vs C#
          </button>
          <button
            type="button"
            className={compare === 'go' ? styles.compareActive : undefined}
            aria-pressed={compare === 'go'}
            onClick={() => setCompare('go')}>
            vs Go
          </button>
        </div>
        {activeComparison ? (
          <div className={styles.comparePair}>
            <div className={styles.comparePane}>
              <CodeBlock language="gsharp" title={`G# — ${example.file}`}>
                {example.source}
              </CodeBlock>
            </div>
            <div className={styles.comparePane}>
              <CodeBlock
                language={activeComparison.language}
                title={`${activeComparison.label} — ${activeComparison.file}`}>
                {activeComparison.source}
              </CodeBlock>
            </div>
          </div>
        ) : (
          <CodeBlock language="gsharp" title={example.file}>
            {example.source}
          </CodeBlock>
        )}
        <div className={styles.exampleOutput}>
          <span>{activeComparison ? 'Expected G# output' : 'Expected output'}</span>
          <pre>{example.output}</pre>
        </div>
      </div>
    </div>
  );
}

export default function Home(): ReactNode {
  const artworkLight = useBaseUrl('/img/ember-facets.svg');
  const artworkDark = useBaseUrl('/img/ocean-facets.svg');
  return (
    <Layout
      title="A fresh way to build on .NET"
      description="Meet G#: expressive data types, explicit nullability, and structured concurrency on .NET. Explore real examples and run your first project.">
      <main className={styles.home} data-pagefind-body data-pagefind-filter="version:general">
        <header className={styles.hero}>
          <img
            className={`${styles.artwork} ${styles.artworkLight}`}
            src={artworkLight}
            alt=""
            aria-hidden="true"
            width="800"
            height="800"
          />
          <img
            className={`${styles.artwork} ${styles.artworkDark}`}
            src={artworkDark}
            alt=""
            aria-hidden="true"
            width="800"
            height="800"
          />
          <div className="gs-container">
            <Link className={styles.release} to="/docs/release-notes">
              G# {release.version} <span aria-hidden="true">/</span> See what&apos;s new{' '}
              <span aria-hidden="true">&rarr;</span>
            </Link>
            <div className={styles.heroGrid}>
              <div>
                <p className="gs-eyebrow">Different syntax. Familiar ground.</p>
                <Heading as="h1">
                  A fresh way to
                  <br className={styles.desktopBreak} /> build on <span>.NET.</span>
                </Heading>
                <p className={styles.lede}>
                  Expressive code. Explicit nullability. Concurrency with structure. All on the
                  runtime you already know.
                </p>
                <div className="gs-actions">
                  <Link className="gs-button gs-button-brand" to="/docs/getting-started/install">
                    Get started <span aria-hidden="true">&rarr;</span>
                  </Link>
                  <Link className="gs-button gs-button-ghost" to="/docs/tour">
                    Take the tour
                  </Link>
                </div>
                <p className={styles.heroNote}>Open source. Built for .NET. Yours to explore.</p>
              </div>
              <div className={styles.heroCode}>
                <div className={styles.codeCaption}>
                  <span className={styles.codeDot} /> A little G# goes a long way.
                </div>
                <CodeBlock language="gsharp" title={heroExample.file}>
                  {heroExample.source}
                </CodeBlock>
                <div className={styles.output}>
                  <span>Expected output</span>
                  <pre>{heroExample.output}</pre>
                </div>
              </div>
            </div>
            <div className={styles.heroFoot}>
              <span>
                Write <strong>.gs</strong>
              </span>
              <span>
                Build with <strong>dotnet</strong>
              </span>
              <span>
                Use <strong>.NET libraries</strong>
              </span>
            </div>
          </div>
        </header>

        <section className={`gs-section ${styles.pillarsSection}`} aria-labelledby="why-heading">
          <div className="gs-container">
            <p className="gs-eyebrow">Why G#?</p>
            <Heading as="h2" id="why-heading">
              Modern ergonomics. Proven runtime.
            </Heading>
            <div className={styles.pillarsGrid}>
              {pillars.map((pillar) => (
                <div className={styles.pillarCard} key={pillar.title}>
                  <span className={styles.pillarIcon}>{pillar.icon}</span>
                  <Heading as="h3">{pillar.title}</Heading>
                  <p>{pillar.description}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className={`gs-section ${styles.language}`} aria-labelledby="language-heading">
          <div className="gs-container">
            <div className={styles.sectionIntro}>
              <p className="gs-eyebrow">The language, in practice</p>
              <Heading as="h2" id="language-heading">
                Less ceremony.
                <br />
                More of what you mean.
              </Heading>
              <p>
                Ideas from Go, Kotlin, and Swift, shaped for .NET. Explore the G# snippets or
                compare them side by side with C# and Go.
              </p>
            </div>
            <Tabs groupId="homepage-examples" queryString="example" defaultValue="concurrency">
              {languageExamples.map((example) => (
                <TabItem key={example.id} value={example.id} label={example.label}>
                  <ExamplePanel example={example} />
                </TabItem>
              ))}
            </Tabs>
          </div>
        </section>

        <section className="gs-section" aria-labelledby="start-heading">
          <div className={`gs-container ${styles.installGrid}`}>
            <div>
              <p className="gs-eyebrow">From curious to compiling</p>
              <Heading as="h2" id="start-heading">
                Your first G# project.
                <br />
                Your usual terminal.
              </Heading>
              <p>
                Install the {release.sdk}, then create a console app. No new build system to learn.
              </p>
              <Link className="gs-text-link" to="/docs/getting-started/install">
                Installation and prerequisites <span aria-hidden="true">&rarr;</span>
              </Link>
              <p className="gs-small">Commands use the published {release.version} release.</p>
            </div>
            <InstallCommands />
          </div>
        </section>

        <section className={`gs-section ${styles.showcase}`} aria-labelledby="showcase-heading">
          <div className="gs-container">
            <div className={styles.showcaseHeader}>
              <div>
                <p className="gs-eyebrow">Built with G#</p>
                <Heading as="h2" id="showcase-heading">
                  Real software, running on .NET.
                </Heading>
              </div>
              <Link className="gs-button gs-button-outline" to="/showcase">
                Explore the showcase <span aria-hidden="true">&rarr;</span>
              </Link>
            </div>
            <div className={styles.showcaseGrid}>
              {showcaseHighlights.map((item) => (
                <Link className="gs-card" key={item.title} to={item.to}>
                  <span className="gs-card-number">{item.tag}</span>
                  <Heading as="h3">{item.title}</Heading>
                  <p>{item.description}</p>
                  <span className="gs-text-link">
                    Read story <span aria-hidden="true">&rarr;</span>
                  </span>
                </Link>
              ))}
            </div>
          </div>
        </section>

        <section className="gs-section" aria-labelledby="workflow-heading">
          <div className={`gs-container ${styles.workflowGrid}`}>
            <EditorProof />
            <div>
              <p className="gs-eyebrow">Build something real</p>
              <Heading as="h2" id="workflow-heading">
                A useful project.
                <br />
                Your familiar editor.
              </Heading>
              <p>
                Trail turns local files into a JSON inventory using data classes, nullable filters,
                channels, and a bounded worker pool. Inspect real .NET APIs in your editor, then run
                the complete project with the published SDK.
              </p>
              <div className="gs-actions">
                <Link className="gs-button gs-button-outline" to="/trail">
                  Explore Trail
                </Link>
                <Link className="gs-text-link" to="/docs/tutorials/trail">
                  Build it step by step <span aria-hidden="true">&rarr;</span>
                </Link>
              </div>
            </div>
          </div>
        </section>

        <section className={`gs-section ${styles.paths}`} aria-labelledby="paths-heading">
          <div className="gs-container">
            <p className="gs-eyebrow">Find your starting point</p>
            <Heading as="h2" id="paths-heading">
              Bring what you know.
            </Heading>
            <div className={`gs-card-grid ${styles.audienceGrid}`}>
              <Link className="gs-card" to="/docs/tour">
                <span className={styles.langBadge}>Tour</span>
                <Heading as="h3">New to G#?</Heading>
                <p>
                  Start with small, complete programs. Get a feel for the language one idea at a
                  time.
                </p>
                <span className="gs-text-link">
                  Take the tour <span aria-hidden="true">&rarr;</span>
                </span>
              </Link>
              <Link className="gs-card" to="/docs/bridges/gsharp-for-csharp-developers">
                <span className={styles.langBadge}>C#</span>
                <Heading as="h3">Coming from C#?</Heading>
                <p>
                  Keep your .NET knowledge. Learn the syntax, data shapes, and conventions that
                  differ.
                </p>
                <span className="gs-text-link">
                  The C# developer&apos;s guide <span aria-hidden="true">&rarr;</span>
                </span>
              </Link>
              <Link className="gs-card" to="/docs/bridges/gsharp-for-go-developers">
                <span className={styles.langBadge}>Go</span>
                <Heading as="h3">Coming from Go?</Heading>
                <p>
                  Recognize packages and channels. Get oriented to nullable types, exceptions, and
                  the CLR.
                </p>
                <span className="gs-text-link">
                  The Go developer&apos;s guide <span aria-hidden="true">&rarr;</span>
                </span>
              </Link>
              <Link className="gs-card" to="/docs/bridges/gsharp-for-kotlin-developers">
                <span className={styles.langBadge}>Kt</span>
                <Heading as="h3">Coming from Kotlin?</Heading>
                <p>
                  Bring your data-class and nullable-flow intuition. Learn the .NET runtime and the
                  differences that matter.
                </p>
                <span className="gs-text-link">
                  The Kotlin developer&apos;s guide <span aria-hidden="true">&rarr;</span>
                </span>
              </Link>
              <Link className="gs-card" to="/docs/bridges/gsharp-for-swift-developers">
                <span className={styles.langBadge}>Sw</span>
                <Heading as="h3">Coming from Swift?</Heading>
                <p>
                  Start with familiar optionals and value types. Learn where .NET lifetime,
                  libraries, and concurrency differ.
                </p>
                <span className="gs-text-link">
                  The Swift developer&apos;s guide <span aria-hidden="true">&rarr;</span>
                </span>
              </Link>
            </div>
          </div>
        </section>

        <section className="gs-section" aria-labelledby="project-heading">
          <div className={`gs-container ${styles.projectGrid}`}>
            <div>
              <p className="gs-eyebrow">Open source</p>
              <Heading as="h2" id="project-heading">
                Built in the open.
                <br />
                Transparent by default.
              </Heading>
              <p>
                G# is MIT-licensed and actively evolving toward 1.0. Explore the feature matrix,
                design decisions, and benchmarked concurrency patterns alongside the compiler source.
              </p>
              <Link className="gs-text-link" to="/project">
                Get to know the project <span aria-hidden="true">&rarr;</span>
              </Link>
            </div>
            <div className={styles.projectLinks}>
              <Link to="/docs/release-notes">
                <span>Release notes</span>
                <small>What changed and how to update</small>
                <span aria-hidden="true">&rarr;</span>
              </Link>
              <Link to="/docs/ref/feature-matrix">
                <span>Feature support</span>
                <small>Capabilities and known limitations</small>
                <span aria-hidden="true">&rarr;</span>
              </Link>
              <Link to="/concurrency">
                <span>Go / G# concurrency</span>
                <small>Ten patterns, correctness, and measured operations</small>
                <span aria-hidden="true">&rarr;</span>
              </Link>
            </div>
          </div>
        </section>

        <section className={styles.closing} aria-labelledby="closing-heading">
          <div className="gs-container">
            <p className="gs-eyebrow">Make something with G#</p>
            <Heading as="h2" id="closing-heading">
              Your next idea starts here.
            </Heading>
            <Link className="gs-button gs-button-brand" to="/docs/getting-started/install">
              Create your first project <span aria-hidden="true">&rarr;</span>
            </Link>
          </div>
        </section>
      </main>
    </Layout>
  );
}
