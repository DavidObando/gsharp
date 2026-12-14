import {test, expect, type Page} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import rawBenchmark from '../../static/data/concurrency-bench.json';
import type {Snapshot} from '../../src/components/ConcurrencyBenchmarks';
import release from '../../src/data/release.json';
import versions from '../../versions.json';
import {expectHydrated} from './hydration';

const benchmark: Snapshot = rawBenchmark;

async function expectThemeTokensApplied(
  page: Page,
  colorScheme: 'light' | 'dark',
  surface: string,
): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('body')).toHaveCSS(
    'color',
    colorScheme === 'dark' ? 'rgb(241, 245, 249)' : 'rgb(15, 23, 42)',
  );
  // Linux WebKit can leave the article or dialog subtree styled with the other
  // theme's tokens for a couple of seconds after load or theme switch, even
  // though data-theme and <body> are already correct (the CI trace shows the
  // article text painted the light text color on the dark canvas and the search
  // dialog painted the light primary color on the dark surface, then correcting
  // itself).
  // axe must not sample that window, so wait until no text-bearing element
  // rendered on the page reads (as axe does) the other theme's text or primary
  // colour, and the article/dialog roots resolve the root's theme tokens.
  const staleColors =
    colorScheme === 'dark'
      ? ['rgb(15, 23, 42)', 'rgb(201, 51, 22)']
      : ['rgb(241, 245, 249)'];
  await expect
    .poll(
      () =>
        page.evaluate((otherColors) => {
          const rootStyle = getComputedStyle(document.documentElement);
          const tokens = ['--gs-text', '--ifm-color-primary'].map((name) => [
            name,
            rootStyle.getPropertyValue(name).trim(),
          ]);
          const stale: string[] = [];
          for (const selector of ['article', 'dialog, [role="dialog"]']) {
            const container = document.querySelector(selector);
            if (!container) {
              continue;
            }
            const containerStyle = getComputedStyle(container);
            const staleToken = tokens.find(
              ([name, value]) => containerStyle.getPropertyValue(name).trim() !== value,
            );
            if (staleToken) {
              stale.push(`${selector}: ${staleToken[0]}`);
            }
          }
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          let previous: Element | null = null;
          for (let node = walker.nextNode(); node && stale.length < 5; node = walker.nextNode()) {
            const element = node.parentElement;
            if (!element || element === previous || !node.textContent?.trim()) {
              continue;
            }
            previous = element;
            if (
              !element.checkVisibility({visibilityProperty: true}) ||
              element.closest('[aria-hidden="true"]')
            ) {
              continue;
            }
            const style = getComputedStyle(element);
            const colors = [style.color, style.getPropertyValue('-webkit-text-fill-color')];
            const match = colors.find((color) => otherColors.includes(color));
            if (match) {
              stale.push(`${element.tagName.toLowerCase()}: ${match}`);
            }
          }
          return stale;
        }, staleColors),
      {
        message: `${colorScheme} theme fully applied before the accessibility scan: ${surface}`,
        timeout: 10000,
        intervals: [250, 500, 1000],
      },
    )
    .toEqual([]);
}

test('home, examples, and primary navigation', async ({page}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('./');
  await expect(page.getByRole('heading', {level: 1})).toContainText('A fresh way');
  await expect(page.getByRole('link', {name: 'Get started', exact: true})).toHaveAttribute(
    'href',
    '/gsharp/docs/getting-started/install',
  );
  await expect(page.locator('header')).toContainText('release.gs');
  await expect(page.locator('header')).toContainText('G# (v1.0)');
  await page.getByRole('tab', {name: 'Useful data', exact: true}).click();
  await expect(page.getByRole('tabpanel')).toContainText('point.gs');
  await expect(page.getByRole('tabpanel')).not.toContainText('release.gs');
  await page.getByRole('tab', {name: 'Structured concurrency', exact: true}).click();
  await expect(page.getByRole('tabpanel')).toContainText('Start together. Finish together.');
  await expect(page.getByRole('tabpanel')).toContainText('42');
  const vsCSharp = page.getByRole('tabpanel').getByRole('button', {name: 'vs C#', exact: true});
  await vsCSharp.click();
  await vsCSharp.hover();
  await expect(vsCSharp).toHaveCSS('color', 'rgb(255, 255, 255)');
  await expect(page.getByRole('tabpanel')).toContainText('Channel.CreateBounded');
  await expect(page.getByRole('tabpanel')).toContainText('Expected G# output');
  await page.getByRole('tabpanel').getByRole('button', {name: 'vs Go', exact: true}).click();
  await expect(page.getByRole('tabpanel')).toContainText('sync.WaitGroup');
  await page.getByRole('tabpanel').getByRole('button', {name: 'G#', exact: true}).click();
  await expect(page.getByRole('tabpanel')).not.toContainText('sync.WaitGroup');
  await expect(page.getByRole('link', {name: 'Tour', exact: true})).toHaveAttribute(
    'href',
    '/gsharp/docs/tour',
  );
  await expect(page.getByRole('link', {name: 'Showcase', exact: true})).toHaveAttribute(
    'href',
    '/gsharp/showcase',
  );
  await expect(page.getByRole('link', {name: 'Concurrency', exact: true})).toHaveAttribute(
    'href',
    '/gsharp/concurrency',
  );
  await expect(page.getByRole('link', {name: 'Explore the showcase', exact: true})).toHaveAttribute(
    'href',
    '/gsharp/showcase',
  );
  await page.getByRole('tab', {name: '.NET libraries', exact: true}).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', {name: 'Structured concurrency', exact: true})).toBeFocused();
  for (const [route, destination] of [
    ['learn', '/gsharp/docs/tutorials/trail'],
    ['reference', '/gsharp/docs/ref/quick-reference'],
    ['tooling', '/gsharp/trail'],
    ['project', 'https://github.com/DavidObando/Oahu'],
  ]) {
    await page.goto(route);
    await expect(page.getByRole('heading', {level: 1})).toBeVisible();
    await expect(page.locator(`main a[href="${destination}"]`).first()).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test('Next article links keep the development version', async ({page}) => {
  await page.goto('docs/next/intro');
  await expect(page.getByRole('link', {name: 'Learn', exact: true})).toHaveClass(
    /navbar__link--active/,
  );
  await page.locator('article').getByRole('link', {name: 'Install G#', exact: true}).click();
  await expect(page).toHaveURL(/\/docs\/next\/getting-started\/install/);
  await page
    .locator('article')
    .getByRole('link', {name: 'Quickstart: Hello, G#', exact: true})
    .click();
  await expect(page).toHaveURL(/\/docs\/next\/getting-started\/quickstart/);
});

test('showcase figures load with credits and fit narrow and wide layouts', async ({page}) => {
  // Keep regressions offline. Set SHOWCASE_LIVE_IMAGES=1 to load the pinned upstream images.
  const live = process.env.SHOWCASE_LIVE_IMAGES === '1';
  if (!live) {
    await page.route('https://raw.githubusercontent.com/**', async (route) => {
      expect(route.request().url()).toMatch(/\/[a-f0-9]{40}\//);
      await route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="1320" height="840"><rect width="1320" height="840" fill="#655f65"/></svg>',
      });
    });
  }
  await page.goto('showcase');
  await expectHydrated(page);
  const figures = page.locator('main figure');
  await expect(figures).toHaveCount(17);
  await expect(figures.locator('img')).toHaveCount(4);
  await expect(figures.getByRole('img')).toHaveCount(17);
  for (const width of [375, 1280]) {
    await page.setViewportSize({width, height: 900});
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => document.documentElement.setAttribute('data-theme', value), theme);
      for (const image of await figures.locator('img').all()) {
        await image.scrollIntoViewIfNeeded();
        await expect(image).toHaveAttribute('alt', /.+/);
        await expect.poll(() => image.evaluate((img: HTMLImageElement) =>
          img.complete && img.naturalWidth > 0)).toBe(true);
        if (live) {
          expect(await image.evaluate((img: HTMLImageElement) =>
            [img.naturalWidth, img.naturalHeight])).toEqual([
            Number(await image.getAttribute('width')),
            Number(await image.getAttribute('height')),
          ]);
        }
        const caption = image.locator('xpath=ancestor::figure/figcaption');
        await expect(caption.getByRole('link', {name: 'Image source'})).toBeVisible();
        await expect(caption.getByRole('link', {name: /license/i})).toBeVisible();
      }
      expect(await figures.evaluateAll((elements) => elements.every((figure) => {
        const bounds = figure.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth &&
          figure.scrollWidth <= figure.clientWidth;
      }))).toBe(true);
      const accessibility = await new AxeBuilder({page}).include('main figure').analyze();
      expect(accessibility.violations.map(({id, nodes}) => [id, nodes.length])).toEqual([]);
    }
  }
});

test('showcase projects appear in version-filtered site search', async ({page}) => {
  await page.goto('docs/next/intro');
  await expectHydrated(page);
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('searchbox').fill('Oahu');
  const profile = dialog.locator('.gs-search-result > a[href*="/showcase"]');
  await expect(profile.first()).toBeVisible();
  await dialog.getByRole('combobox').selectOption(release.docsVersion);
  await expect(profile.first()).toBeVisible();
});

test('released, archived, and Next routes retain their own installation guidance', async ({page}) => {
  for (const [route, version, sdk] of [
    ['docs/getting-started/install', release.docsVersion, release.version],
    ['docs/0.4/getting-started/install', '0.4', '0.4.591'],
    ['docs/0.3/intro', '0.3', null],
    ['docs/next/getting-started/install', 'Next', release.version],
  ] as const) {
    await page.goto(route);
    await expect(page.locator('article')).toBeVisible();
    await expect(page.locator('.navbar__item.dropdown').filter({hasText: version}).first()).toBeVisible();
    if (sdk) await expect(page.locator('article')).toContainText(`Gsharp.NET.Sdk/${sdk}`);
  }
  await page.goto('trail');
  await expect(page.getByText('Captured in Visual Studio Code', {exact: false})).toContainText(
    'gsharplang.vscode-gsharp 0.5.767',
  );
  await expect(page.getByText('Captured in Visual Studio Code', {exact: false})).toContainText(
    'G# SDK 0.5.767',
  );
});

test('local search is lazy, version-aware, and keyboard accessible', async ({page}) => {
  const indexRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/pagefind/')) indexRequests.push(request.url());
  });
  await page.goto('docs/next/intro');
  await expectHydrated(page);
  expect(indexRequests).toEqual([]);
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('combobox')).toHaveValue('current');
  const input = dialog.getByRole('searchbox');
  await expect(input).toBeVisible();
  await input.fill('GS0154');
  await expect(dialog.locator('.gs-search-result')).not.toHaveCount(0);
  await expect(dialog.locator('.gs-search-result').first()).toContainText('Next');
  await expect(
    dialog.locator(
      '.gs-search-result > a:not(.gs-search-section)[href*="/docs/next/ref/diagnostics"]',
    ),
  ).toBeAttached();
  for (const version of versions) {
    await dialog.getByRole('combobox').selectOption(version);
    await expect(dialog.getByRole('searchbox')).toHaveValue('GS0154');
    await expect(dialog.locator('.gs-search-result')).not.toHaveCount(0);
    await expect(dialog.locator('.gs-search-result').first()).toContainText(version);
    await expect(dialog.locator('.gs-search-result a[href*="/docs/next/"]')).toHaveCount(0);
  }
  await dialog.getByRole('button', {name: '?. safe access', exact: true}).click();
  await expect(dialog.getByRole('searchbox')).toHaveValue('null conditional access');
  await expect(dialog.locator('.gs-search-result')).not.toHaveCount(0);
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({colorScheme});
    await expect(dialog).toHaveAttribute('data-pf-theme', colorScheme);
    await expectThemeTokensApplied(page, colorScheme, 'search dialog');
    const accessibility = await new AxeBuilder({page})
      .include('dialog')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(accessibility.violations).toEqual([]);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.getByRole('button', {name: 'Search documentation', exact: true})).toBeFocused();
});

test('search failures provide a usable fallback', async ({page}) => {
  await page.route('**/pagefind/**', (route) => route.abort());
  await page.goto('./');
  await expectHydrated(page);
  await page.getByRole('button', {name: 'Search documentation', exact: true}).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Search is unavailable');
  await expect(page.getByRole('dialog').getByRole('link', {name: 'Browse Learn'})).toBeVisible();
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`${colorScheme} theme: released, archived, and Next reference pages hydrate`, async ({page}) => {
    test.setTimeout(120000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
    for (const route of ['docs/ref/spec', 'docs/0.4/ref/spec', 'docs/next/ref/spec']) {
      await page.goto(route);
      await expectHydrated(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    }
    expect(errors).toEqual([]);
  });

  test(`${colorScheme} theme: responsive layout and accessible surfaces`, async ({page}) => {
    test.setTimeout(180000);
    await page.emulateMedia({colorScheme, reducedMotion: 'reduce'});
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({width, height: 960});
      await page.goto('./');
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      expect(overflow, `Homepage overflow at ${width}px`).toBe(false);
      await expect(page.getByRole('link', {name: 'Get started', exact: true})).toBeVisible();
    }
    for (const route of [
      './',
      'learn',
      'docs/getting-started/install',
      'docs/ref/spec',
      'docs/ref/diagnostics',
      'trail',
      'docs/bridges/gsharp-for-kotlin-developers',
      'docs/bridges/gsharp-for-swift-developers',
      'concurrency',
    ]) {
      await page.goto(route);
      await expectHydrated(page);
      await expectThemeTokensApplied(page, colorScheme, route);
      if (route === 'docs/ref/diagnostics') {
        const emphasizedCode = page.locator('article td > strong > code').filter({
          hasText: /^unsafe$/,
        });
        await expect(emphasizedCode).toHaveCount(1);
        await expect(emphasizedCode).toHaveCSS(
          'color',
          colorScheme === 'dark' ? 'rgb(241, 245, 249)' : 'rgb(15, 23, 42)',
        );
      }
      const results = await new AxeBuilder({page})
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(
        results.violations.map(({id, nodes}) => ({
          id,
          count: nodes.length,
          examples: nodes.slice(0, 5).map(({target, failureSummary, any, all, none}) => ({
            target,
            failureSummary,
            checks: [...any, ...all, ...none].map(({id, data}) => ({id, data})),
          })),
        })),
        `${colorScheme} theme: ${route}`,
      ).toEqual([]);
    }
  });
}

test('Kotlin bridge and downloadable Trail form a complete learning path', async ({
  page,
  request,
}) => {
  await page.goto('learn');
  await page.getByRole('link', {name: /For Kotlin developers/}).click();
  await expect(page).toHaveURL(/\/docs\/bridges\/gsharp-for-kotlin-developers/);
  await expect(page.getByRole('heading', {level: 1})).toHaveText('G# for Kotlin developers');
  await page.locator('article').getByRole('link', {name: 'Trail walkthrough', exact: true}).click();
  await expect(page).toHaveURL(/\/docs\/tutorials\/trail/);
  const download = page.locator('article a[href$=".zip"]');
  const response = await request.get((await download.getAttribute('href'))!);
  expect(response.status()).toBe(200);
  expect((await response.body()).subarray(0, 2).toString()).toBe('PK');
  await page.goto('trail');
  await page.getByText('Inspect the full JSON report', {exact: true}).click();
  await expect(page.locator('main')).toContainText('"failed": 0');
  await page.getByText('Read the complete Program.gs', {exact: true}).click();
  await expect(page.locator('main')).toContainText('func inspectAll');
});

test('zoom and touch-sized controls preserve navigation', async ({page}) => {
  await page.setViewportSize({width: 1280, height: 960});
  await page.goto('docs/getting-started/install');
  await page.evaluate(() => {
    document.documentElement.style.zoom = '2';
  });
  await expect(page.getByRole('heading', {level: 1})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.evaluate(() => {
    document.documentElement.style.zoom = '';
  });
  await page.setViewportSize({width: 390, height: 844});
  await page.getByRole('button', {name: 'Search documentation', exact: true}).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('searchbox').fill('scope');
  await expect(dialog.locator('.gs-search-result')).not.toHaveCount(0);
  await dialog.locator('[class*="results_"]').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(dialog.getByRole('button', {name: 'Close search'})).toBeInViewport();
  await expect(dialog.getByRole('searchbox')).toBeInViewport();
});
test('narrow navigation and command copying stay usable', async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.goto('./');
  await page.getByRole('button', {name: 'Toggle navigation bar'}).click();
  await expect(page.locator('.navbar-sidebar')).toBeVisible();
  const sidebarBox = await page.locator('.navbar-sidebar').boundingBox();
  expect(sidebarBox?.height ?? 0).toBeGreaterThanOrEqual(800);
  await page.locator('.navbar-sidebar').getByRole('link', {name: 'Learn', exact: true}).click();
  await expect(page).toHaveURL(/\/learn$/);
  await page.goto('./');
  const commands = await page.getByLabel('Installation commands').innerText();
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.documentElement.dataset.copied = text;
        },
      },
    }),
  );
  await page.getByRole('button', {name: 'Copy commands'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-copied', commands);
  await expect(page.getByRole('status')).toHaveText('Commands copied to clipboard.');
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {writeText: () => Promise.reject(new Error('Unavailable'))},
    }),
  );
  await page.getByRole('button', {name: 'Copied', exact: true}).click();
  await expect(page.getByRole('alert')).toContainText('Select and copy');
});

test('Swift and all ten pattern pairs are discoverable and runnable downloads', async ({
  page,
  request,
}) => {
  await page.goto('learn');
  await page.getByRole('link', {name: /For Swift developers/}).click();
  await expect(page.getByRole('heading', {level: 1})).toHaveText('G# for Swift developers');
  await page.locator('article').getByRole('link', {name: 'ten runnable Go/G# patterns'}).click();
  await expect(page).toHaveURL(/\/concurrency/);
  await expect(page.locator('section[aria-labelledby^="pattern-"]')).toHaveCount(10);
  await expect(page.locator('main')).toContainText('Whole-pattern performance: not measured.');
  const pool = page.locator('section[aria-labelledby="pattern-worker-pool"]');
  await pool.getByText('Compare the Go and G# implementations', {exact: true}).click();
  await expect(pool).toContainText('WaitGroup');
  await expect(pool).toContainText('scope');
  await expect(pool).toContainText('worker-pool count=40 sum=1560 empty=0');
  const link = page.getByRole('link', {name: 'Download all ten pairs'});
  const response = await request.get((await link.getAttribute('href'))!);
  expect(response.status()).toBe(200);
  expect((await response.body()).subarray(0, 2).toString()).toBe('PK');
  if (benchmark.status === 'available' && benchmark.measurement) {
    await expect(
      page.getByRole('heading', {name: 'What the benchmark actually measured.'}),
    ).toBeVisible();
    await expect(page.locator('.gs-benchmark')).toContainText('not a 95% confidence interval');
    if (benchmark.scenarios.some((row) => row.goScenario === null)) {
      await expect(page.locator('.gs-benchmark')).toContainText('Not paired');
    }
    if (!benchmark.measurement.comparable) {
      await expect(page.locator('.gs-benchmark')).toContainText('Report-only aggregate');
    }
  } else {
    await expect(page.locator('.gs-benchmark')).toContainText('Measurements unavailable');
  }
});
