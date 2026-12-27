// Unit tests for the diff tool's pure logic: no downloads read, no subprocess spawned, so these run in
// milliseconds alongside the downloader's unit tests and gate the slow smoke suite.
//
// Run with `node --test test/`, or through `npm test` which runs these first.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defaultDownloads } from '../default-location.js';

import {
  parseFormat,
  formatName,
  validateOptions,
  parseArgs,
  chooseFiles,
  getComparisons,
  getComponentPaths,
  getComponentPathsAtFormat,
  pairComponents,
  compareTrees,
  countResults,
  planDiffs,
  DIFF_NAME,
  changedDescriptions,
  exitCodeFor,
  summarize,
  collectModes,
  skipReason,
  SKIP_NO_MODES,
  SKIP_NOT_PRESENT
} from '../tailwindplus-diff.js';

// A component carrying every framework, version and mode, as marketing components are downloaded.
const fullComponent = () => ({
  name: 'Simple centered',
  snippets: ['html', 'react', 'vue'].flatMap(framework =>
    [3, 4].flatMap(version =>
      ['system', 'light', 'dark'].map(mode => ({
        name: framework,
        version,
        mode,
        code: `${framework}-v${version}-${mode}`
      }))))
});

// A component with no mode variants, as eCommerce components are downloaded.
const modelessComponent = () => ({
  name: 'With inline price',
  snippets: ['html', 'react', 'vue'].flatMap(framework =>
    [3, 4].map(version => ({
      name: framework,
      version,
      mode: null,
      code: `${framework}-v${version}`
    })))
});

const components = () => ({
  Marketing: { Sections: { Heroes: { 'Simple centered': fullComponent() } } },
  Ecommerce: { Components: { 'Product lists': { 'With inline price': modelessComponent() } } }
});

describe('parseFormat', () => {
  test('reads framework, version and mode', () => {
    assert.deepEqual(parseFormat('html-v4-dark'), { framework: 'html', version: 4, mode: 'dark' });
  });

  test('reads the mode-less format', () => {
    assert.deepEqual(parseFormat('react-v3'), { framework: 'react', version: 3, mode: null });
  });

  test('rejects an unknown framework, version or mode', () => {
    assert.throws(() => parseFormat('svelte-v4-dark'), /Invalid format/);
    assert.throws(() => parseFormat('html-v5-dark'), /Invalid format/);
    assert.throws(() => parseFormat('html-v4-sepia'), /Invalid format/);
  });

  test('rejects a spec that is not in the downloader\'s form', () => {
    assert.throws(() => parseFormat('html-4-dark'), /Invalid format/);
    assert.throws(() => parseFormat('html'), /Invalid format/);
    assert.throws(() => parseFormat(''), /Invalid format/);
    assert.throws(() => parseFormat(undefined), /Invalid format/);
  });

  test('round-trips through formatName', () => {
    for (const spec of ['html-v4-dark', 'vue-v3-system', 'react-v4']) {
      assert.equal(formatName(parseFormat(spec)), spec);
    }
  });
});

describe('validateOptions', () => {
  test('accepts a format pair', () => {
    assert.equal(validateOptions({ from: 'html-v4-light', to: 'html-v4-dark' }), true);
  });

  test('requires a format pair alongside --file', () => {
    // Without one there is nothing to compare the file against but itself, which the default sweep
    // does happily and reports as identical.
    assert.throws(() => validateOptions({ file: 'components.json' }), /--from and --to are required/);
  });

  test('accepts --file with a format pair', () => {
    assert.equal(
      validateOptions({ file: 'components.json', from: 'html-v4-light', to: 'html-v4-dark' }),
      true
    );
  });

  test('requires both sides of the format pair', () => {
    assert.throws(() => validateOptions({ from: 'html-v4-light' }), /--from and --to/);
    assert.throws(() => validateOptions({ to: 'html-v4-dark' }), /--from and --to/);
  });

  test('rejects options that select the same axes as the format pair', () => {
    assert.throws(
      () => validateOptions({ from: 'html-v4-light', to: 'html-v4-dark', framework: 'vue' }),
      /drop --framework/
    );
    assert.throws(
      () => validateOptions({ from: 'html-v4-light', to: 'html-v4-dark', twFrom: '3', twTo: '4' }),
      /drop --tw-from, --tw-to/
    );
  });

  test('rejects an unreadable format', () => {
    assert.throws(() => validateOptions({ from: 'html-v4-light', to: 'nonsense' }), /Invalid format/);
  });

  test('rejects --file alongside a named side', () => {
    assert.throws(() => validateOptions({ file: 'a.json', oldFile: 'b.json' }), /--file/);
    assert.throws(() => validateOptions({ file: 'a.json', newFile: 'b.json' }), /--file/);
  });

  test('keeps the version option rules', () => {
    assert.throws(() => validateOptions({ tw: '4', twFrom: '3' }), /--tw cannot be used/);
    assert.throws(() => validateOptions({ twFrom: '3' }), /--tw-from and --tw-to/);
    assert.equal(validateOptions({ tw: '4' }), true);
  });

  test('rejects an option given more than once', () => {
    assert.throws(() => validateOptions({ _: [], tw: ['3', '4'] }), /--tw was given more than once/);
    assert.throws(() => validateOptions({ _: [], oldFile: ['a', 'b'] }), /--old-file was given more than once/);
  });

  test('rejects a version or framework alongside --names-only, which ignores them', () => {
    assert.throws(() => validateOptions({ namesOnly: true, tw: '4', framework: 'html' }), /drop --tw, --framework/);
    assert.equal(validateOptions({ namesOnly: true, from: 'html-v4-light', to: 'html-v4-dark' }), true);
    assert.equal(validateOptions({ namesOnly: false, tw: '4' }), true);
  });

  test('accepts no options at all', () => {
    assert.equal(validateOptions({}), true);
  });
});

// An option accepted on the command line but never carried through to the run is invisible:
// reading an absent property is not an error, so the value behaves as though it were never passed.
describe('parseArgs', () => {
  test('carries every option through to the returned object', () => {
    const options = parseArgs([
      '--file=components.json',
      '--from=html-v4-light',
      '--to=html-v4-dark',
      '--verbose',
      '--names-only'
    ]);

    assert.equal(options.file, 'components.json');
    assert.equal(options.from, 'html-v4-light');
    assert.equal(options.to, 'html-v4-dark');
    assert.equal(options.verbose, true);
    assert.equal(options.namesOnly, true);
  });

  test('carries the version and framework options through', () => {
    const options = parseArgs(['--old-file=a.json', '--new-file=b.json', '--tw-from=3', '--tw-to=4', '--framework=vue']);

    assert.equal(options.oldFile, 'a.json');
    assert.equal(options.newFile, 'b.json');
    assert.equal(options.twFrom, '3');
    assert.equal(options.twTo, '4');
    assert.equal(options.framework, 'vue');
  });

  test('lists every declared option, set or not', () => {
    const options = parseArgs([]);

    assert.deepEqual(
      Object.keys(options).sort(),
      ['file', 'framework', 'from', 'namesOnly', 'newFile', 'oldFile', 'to', 'tw', 'twFrom', 'twTo', 'verbose']
    );
  });

  test('keeps only the camelCase spelling', () => {
    const options = parseArgs(['--old-file=a.json', '--tw-from=3', '--tw-to=4']);

    assert.ok(!('old-file' in options));
    assert.ok(!('tw-from' in options));
  });
});

// Runs a function with the default location in an empty folder.
function withDataHome(callback) {
  const name = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME';
  const saved = process.env[name];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'twp-diff-'));
  process.env[name] = directory;
  try {
    callback();
  } finally {
    if (saved === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

describe('chooseFiles', () => {
  const [july, october, december] = ['2026-07-11-085304', '2026-10-29-174026', '2026-12-27-123901']
    .map(date => `tailwindplus-components-${date}.json`);
  const here = ['tailwindplus-components-latest.json', december, july, 'notes.json', october, `${december}.bak`];

  test('takes the two newest downloads, ignoring a link to the latest', () => {
    assert.deepEqual(chooseFiles(here, {}), { oldFile: october, newFile: december });
  });

  test('compares a named download with the one before it, or the newest after it', () => {
    assert.deepEqual(chooseFiles(here, { newFile: october }), { oldFile: july, newFile: october });
    assert.deepEqual(chooseFiles(here, { newFile: `../elsewhere/${october}` }), { oldFile: july, newFile: `../elsewhere/${october}` });
    assert.deepEqual(chooseFiles(here, { oldFile: july }), { oldFile: july, newFile: december });
  });

  test('compares a file whose name holds no date with the newest download', () => {
    assert.deepEqual(chooseFiles([december], { oldFile: 'mine.json' }), { oldFile: 'mine.json', newFile: december });
    assert.deepEqual(chooseFiles([december], { newFile: 'mine.json' }), { oldFile: december, newFile: 'mine.json' });
  });

  test('never chooses the named file for the other side', () => {
    assert.throws(() => chooseFiles(here, { oldFile: december }), /No download newer than .*2026-12-27/);
    assert.throws(() => chooseFiles(here, { newFile: july }), /No download older than .*2026-07-11/);
  });

  test('needs two downloads when neither is named', () => {
    withDataHome(() => {
      assert.throws(() => chooseFiles([december], {}), /not two downloads to compare/);
      assert.throws(() => chooseFiles([], {}), /not two downloads to compare/);
    });
  });

  test('takes the downloads in the default location when there are not two here', () => {
    withDataHome(() => {
      const { previous, current } = defaultDownloads();
      fs.mkdirSync(path.dirname(current), { recursive: true });
      fs.writeFileSync(current, '');
      fs.writeFileSync(previous, '');
      assert.deepEqual(chooseFiles([december], {}), { oldFile: previous, newFile: current });
      assert.deepEqual(chooseFiles(here, {}), { oldFile: october, newFile: december });
    });
  });

  test('uses the files that are named', () => {
    assert.deepEqual(chooseFiles([], { oldFile: 'a', newFile: 'b' }), { oldFile: 'a', newFile: 'b' });
    assert.deepEqual(chooseFiles([], { file: 'a' }), { oldFile: 'a', newFile: 'a' });
  });
});

describe('getComparisons', () => {
  const modes = [null, 'dark', 'light', 'system'];

  test('a format pair is one comparison, whatever the modes present', () => {
    const comparisons = getComparisons({ from: 'html-v4-light', to: 'react-v3' }, {}, {}, modes);

    assert.equal(comparisons.length, 1);
    assert.deepEqual(comparisons[0].from, { framework: 'html', version: 4, mode: 'light' });
    assert.deepEqual(comparisons[0].to, { framework: 'react', version: 3, mode: null });
  });

  test('a format pair labels both sides and the diff file by format', () => {
    const [comparison] = getComparisons({ from: 'html-v4-light', to: 'html-v4-dark' }, {}, {}, modes);

    assert.equal(comparison.describe, 'html-v4-light -> html-v4-dark');
    assert.equal(comparison.fromLabel, 'html-v4-light');
    assert.equal(comparison.toLabel, 'html-v4-dark');
    assert.equal(comparison.fileLabel, 'html-v4-light_to_html-v4-dark');
  });

  test('a within-file comparison names a diff file the between-file one cannot', () => {
    const [withinFile] = getComparisons({ from: 'html-v4-light', to: 'html-v4-dark' }, {}, {}, modes);
    const [betweenFiles] = getComparisons({ tw: '4' }, {}, {}, ['dark']);

    assert.notEqual(withinFile.fileLabel, betweenFiles.fileLabel);
  });

  test('--tw sweeps every framework and mode at one version', () => {
    const comparisons = getComparisons({ tw: '4' }, {}, {}, ['light', 'dark']);

    assert.equal(comparisons.length, 6);
    assert.ok(comparisons.every(({ from, to }) => from.version === 4 && to.version === 4));
    assert.deepEqual(
      [...new Set(comparisons.map(c => c.from.framework))],
      ['html', 'react', 'vue']
    );
  });

  test('--framework narrows the sweep to one framework', () => {
    const comparisons = getComparisons({ tw: '4', framework: 'vue' }, {}, {}, ['light', 'dark']);

    assert.equal(comparisons.length, 2);
    assert.ok(comparisons.every(({ from }) => from.framework === 'vue'));
  });

  test('--tw-from and --tw-to hold the framework and mode while the version moves', () => {
    const comparisons = getComparisons({ twFrom: '3', twTo: '4', framework: 'html' }, {}, {}, ['dark']);

    assert.equal(comparisons.length, 1);
    assert.deepEqual(comparisons[0].from, { framework: 'html', version: 3, mode: 'dark' });
    assert.deepEqual(comparisons[0].to, { framework: 'html', version: 4, mode: 'dark' });
    assert.equal(comparisons[0].fromLabel, 'v3.html.dark');
    assert.equal(comparisons[0].toLabel, 'v4.html.dark');
    assert.equal(comparisons[0].fileLabel, 'v3 -> v4_html_dark');
  });

  test('detects the versions present when no version is asked for', () => {
    const comparisons = getComparisons({ framework: 'html' }, components(), {}, [null]);

    assert.deepEqual(comparisons.map(c => c.from.version), [3, 4]);
  });
});

describe('getComponentPathsAtFormat', () => {
  test('lists only the components carrying that format', () => {
    assert.deepEqual(
      getComponentPathsAtFormat(components(), parseFormat('html-v4-dark')),
      ['Marketing > Sections > Heroes > Simple centered']
    );
  });

  test('the mode-less format reaches the components that have no modes', () => {
    assert.deepEqual(
      getComponentPathsAtFormat(components(), parseFormat('html-v4')),
      ['Ecommerce > Components > Product lists > With inline price']
    );
  });

  test('is a subset of every component path', () => {
    const all = getComponentPaths(components());
    const atFormat = getComponentPathsAtFormat(components(), parseFormat('vue-v3-system'));

    assert.equal(all.length, 2);
    assert.ok(atFormat.every(path => all.includes(path)));
  });
});

describe('pairComponents', () => {
  const tree = (...names) => ({ Marketing: { Sections: { Heroes: Object.fromEntries(names.map(name => [name, { name }])) } } });

  test('pairs a component with itself, and leaves the missing side undefined', () => {
    const pairs = pairComponents(tree('Kept', 'Removed'), tree('Added', 'Kept'));

    assert.deepEqual(pairs.map(({ path, oldComponent, newComponent }) => [path.at(-1), oldComponent?.name, newComponent?.name]), [
      ['Added', undefined, 'Added'],
      ['Kept', 'Kept', 'Kept'],
      ['Removed', 'Removed', undefined]
    ]);
  });

  test('finds a component whose whole category is gone', () => {
    const [pair] = pairComponents(tree('Removed'), {});
    assert.deepEqual(pair.path, ['Marketing', 'Sections', 'Heroes', 'Removed']);
    assert.equal(pair.newComponent, undefined);
  });
});

describe('compareTrees', () => {
  const html = (code, mode = 'light') => ({ name: 'html', version: 4, mode, code });
  const tree = (named) => ({ Marketing: { Sections: { Heroes: Object.fromEntries(
    Object.entries(named).map(([name, snippets]) => [name, { name, snippets }])) } } });
  const compare = (before, after) => {
    const results = compareTrees(tree(before), tree(after), getComparisons({ tw: '4', framework: 'html' }, {}, {}, ['light', 'dark']));
    return { results, byName: Object.fromEntries(results.map(result => [result.path.at(-1), result])) };
  };

  test('gives each component one status, and counts them', () => {
    const { results, byName } = compare(
      { Same: [html('a')], Changed: [html('a')], Removed: [html('a')], Unreached: [html('a', 'system')] },
      { Same: [html('a')], Changed: [html('b')], Added: [html('a')], Unreached: [html('b', 'system')] }
    );

    assert.deepEqual(Object.fromEntries(Object.entries(byName).map(([name, { status }]) => [name, status])),
      { Same: 'same', Changed: 'changed', Added: 'added', Removed: 'removed', Unreached: 'skipped' });
    assert.equal(byName.Unreached.reason, SKIP_NOT_PRESENT);
    assert.deepEqual(countResults(results), { compared: 2, changed: 1, added: 1, removed: 1 });
  });

  test('names the format that changed, or that one side is missing', () => {
    const { byName } = compare(
      { One: [html('a'), html('a', 'dark')], Two: [html('a')] },
      { One: [html('a'), html('b', 'dark')], Two: [html('a', 'dark')] }
    );
    const outcomes = ({ formats }) => formats.map(({ comparison, outcome }) => [comparison.to.mode, outcome]);

    assert.deepEqual(outcomes(byName.One), [['light', 'same'], ['dark', 'different']]);
    assert.deepEqual(outcomes(byName.Two), [['light', 'missing-new'], ['dark', 'missing-old']]);
  });

  test('an empty snippet is present, not missing', () => {
    const { byName } = compare({ One: [html('')] }, { One: [html('a')] });
    assert.deepEqual(byName.One.formats.map(({ outcome }) => outcome), ['different']);
  });
});

describe('planDiffs', () => {
  const result = (component, comparison, oldCode = 'a', newCode = 'b') =>
    ({ path: ['P', 'C', 'S', component], formats: [{ comparison, outcome: 'different', oldCode, newCode }] });
  const [first] = getComparisons({ tw: '4', framework: 'html' }, {}, {}, ['light']);

  test('gives different names to components that differ only in case or punctuation', () => {
    const names = planDiffs(['With image', 'With, image', 'With Image'].map(name => result(name, first))).map(({ name }) => name);
    assert.deepEqual(names, ['P_C_S_With_image_v4_html_light', 'P_C_S_With_image_v4_html_light_2', 'P_C_S_With_Image_v4_html_light_3']);
  });

  test('tells a change of whitespace alone from any other', () => {
    const plan = planDiffs([result('One', first, '<p>\n  a</p>', '<p> a</p>\n'), result('Two', first, '<p>a</p>', '<p>b</p>')]);
    assert.deepEqual(plan.map(({ whitespaceOnly }) => whitespaceOnly), [true, false]);
  });

  test('every name it gives is one it recognises as its own, and no other is', () => {
    const everyWay = [{ tw: '4' }, { twFrom: '3', twTo: '4' }, { from: 'html-v3', to: 'vue-v4-dark' }]
      .flatMap(options => getComparisons(options, {}, {}, [null, 'light']));
    for (const comparison of everyWay) {
      for (const { name } of planDiffs([result('One', comparison), result('one', comparison)])) {
        assert.match(`${name}.diff`, DIFF_NAME);
      }
    }
    for (const other of ['my-change.diff', 'fix_v4.diff', 'P_C_S_One_v4_html_light.txt']) {
      assert.doesNotMatch(other, DIFF_NAME);
    }
  });
});

describe('changedDescriptions', () => {
  const descriptions = (heroes) => ({ products: { Marketing: { description: 'Same' } }, subcategories: heroes });

  test('reports a changed field, and nothing when all are the same', () => {
    const before = descriptions({ 'Marketing.Sections.Heroes': { description: 'Old', introduction: 'Same' } });
    const after = descriptions({ 'Marketing.Sections.Heroes': { description: 'New', introduction: 'Same' } });

    assert.deepEqual(changedDescriptions(before, before), []);
    assert.deepEqual(changedDescriptions(before, after),
      [{ name: 'Marketing.Sections.Heroes', field: 'description', before: 'Old', after: 'New' }]);
  });

  test('reports descriptions on only one side', () => {
    const one = descriptions({ 'A.B.C': { description: 'Text' } });
    assert.deepEqual(changedDescriptions(one, descriptions({})), [{ name: 'A.B.C', field: 'description', before: 'Text', after: undefined }]);
    assert.deepEqual(changedDescriptions({}, { products: { P: { description: 'Text' } } }),
      [{ name: 'P', field: 'description', before: undefined, after: 'Text' }]);
  });
});

describe('exitCodeFor', () => {
  const none = { compared: 0, changed: 0, added: 0, removed: 0, descriptions: null };

  test('is 0 only when something was compared and nothing differs', () => {
    assert.equal(exitCodeFor({ ...none, compared: 5 }), 0);
    assert.equal(exitCodeFor({ ...none, compared: 5, descriptions: 0 }), 0);
  });

  test('is 1 for a difference of any kind', () => {
    for (const kind of ['changed', 'added', 'removed', 'descriptions']) {
      assert.equal(exitCodeFor({ ...none, compared: 5, [kind]: 1 }), 1, kind);
    }
    assert.equal(exitCodeFor({ ...none, removed: 1 }), 1);
  });

  test('is 2 when nothing was compared', () => {
    assert.equal(exitCodeFor(none), 2);
  });
});

describe('summarize', () => {
  const none = { compared: 0, changed: 0, added: 0, removed: 0, diffs: 0, descriptions: null };

  test('says so when nothing differs', () => {
    assert.equal(summarize({ ...none, compared: 657 }),
      '657 components compared: 0 changed, 0 added, 0 removed.\nTailwindPlus components are identical.');
  });

  test('counts what differs, and never calls it identical', () => {
    assert.equal(summarize({ compared: 1, changed: 1, added: 2, removed: 3, diffs: 18, descriptions: null }),
      '1 component compared: 1 changed, 2 added, 3 removed.\nGenerated 18 diff files in \'diffs/\' directory.');
    assert.doesNotMatch(summarize({ ...none, compared: 5, removed: 1 }), /identical/);
  });

  test('a changed description is a difference', () => {
    assert.equal(summarize({ ...none, compared: 5, descriptions: 1 }),
      '5 components compared: 0 changed, 0 added, 0 removed.\nDescriptions: 1 changed.');
    assert.match(summarize({ ...none, compared: 5, descriptions: 0 }), /Descriptions: 0 changed\.\nTailwindPlus components are identical/);
  });

  test('a run that reached no component compared nothing', () => {
    assert.match(summarize(none), /Nothing was compared/);
    assert.doesNotMatch(summarize({ ...none, removed: 1 }), /Nothing was compared/);
  });
});

describe('skipReason', () => {
  test('a mode-less component asked for a mode is reported as having none', () => {
    assert.equal(skipReason(modelessComponent(), true), SKIP_NO_MODES);
  });

  test('a mode-less component not asked for a mode is an ordinary absence', () => {
    assert.equal(skipReason(modelessComponent(), false), SKIP_NOT_PRESENT);
  });

  test('a component with modes is an ordinary absence', () => {
    assert.equal(skipReason(fullComponent(), true), SKIP_NOT_PRESENT);
  });

  test('a component with no snippets at all is an ordinary absence', () => {
    assert.equal(skipReason({ snippets: [] }, true), SKIP_NOT_PRESENT);
  });
});

describe('collectModes', () => {
  test('gathers the modes present, null first', () => {
    assert.deepEqual(collectModes(components()), [null, 'dark', 'light', 'system']);
  });
});
