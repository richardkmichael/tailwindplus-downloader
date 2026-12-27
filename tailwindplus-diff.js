#!/usr/bin/env node

/**
 * TailwindPlus Component Diff Tool
 *
 * Compares TailwindPlus component files between downloads, with support for
 * version-specific comparisons (v3 vs v4) and framework-specific diffs.
 *
 * --from and --to name a format outright, so any format can be compared against any other --
 * across frameworks, versions and modes -- including two formats within a single download.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { defaultDownloads } from './default-location.js';

// Configuration
const DIFF_DIR = 'diffs';

// Names this tool gives its diffs: a component and a format, or a pair of them, as `fileLabel` has it.
const DIFF_NAME = /_(?:v\d+(?:_-_v\d+)?_(?:html|react|vue)(?:_[a-z]+)?|(?:html|react|vue)-v\d+(?:-[a-z]+)?_to_(?:html|react|vue)-v\d+(?:-[a-z]+)?)(?:_\d+)?\.diff$/;

// Extension of a snippet's file, which git shows in the header of its diff.
const EXTENSIONS = { html: 'html', react: 'jsx', vue: 'vue' };

// Colour of the header lines in git's output, `\x1b[1m`, which tells them from code.
const GIT_HEADER_COLOR = 'bold';

// The axes a component is downloaded across.  Every component carries a snippet for each
// framework and version; only the mode varies, and eCommerce components have none.
const FRAMEWORKS = ['html', 'react', 'vue'];
const VERSIONS = [3, 4];
const MODES = ['system', 'light', 'dark'];

// Exit codes, as `diff` has them.  A run that compared nothing has no answer, so it counts as trouble.
const EXIT_SAME = 0;
const EXIT_DIFFERENT = 1;
const EXIT_TROUBLE = 2;

// A download under its default name.  The date in it is what makes the names sort by age.
const DOWNLOAD_NAME = /^tailwindplus-components-\d{4}-\d{2}-\d{2}-\d{6}\.json$/;

/**
 * A problem with what the user asked for or supplied, reported without a stack trace
 */
class DiffError extends Error {}

const toCamelCase = (key) => key.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
const toOptionName = (key) => `--${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

/**
 * Parse a format written the way the downloader names formats: `framework-vN-mode`, or
 * `framework-vN` for the mode-less format eCommerce components are downloaded in.
 *
 * @param {string} spec - Format to parse, e.g. `html-v4-dark`
 * @returns {{framework: string, version: number, mode: string|null}} Parsed format
 * @throws {Error} When the spec is not a format the downloader produces
 */
function parseFormat(spec) {
  const match = /^([a-z]+)-v(\d+)(?:-([a-z]+))?$/.exec(String(spec ?? ''));
  const framework = match?.[1];
  const version = match ? parseInt(match[2], 10) : null;
  const mode = match?.[3] ?? null;

  const known = match &&
    FRAMEWORKS.includes(framework) &&
    VERSIONS.includes(version) &&
    (mode === null || MODES.includes(mode));

  if (!known) {
    throw new Error(
      `Invalid format '${spec}'.  Expected <framework>-v<version>[-<mode>]: framework one of ` +
      `${FRAMEWORKS.join(', ')}; version one of ${VERSIONS.join(', ')}; mode one of ` +
      `${MODES.join(', ')}, or left off for components that have no modes.`);
  }

  return { framework, version, mode };
}

/**
 * Render a format the way the downloader names them, so a parsed format round-trips
 *
 * @param {{framework: string, version: number, mode: string|null}} format - Format to render
 * @returns {string} Format name, e.g. `html-v4-dark`
 */
function formatName({ framework, version, mode }) {
  return mode === null ? `${framework}-v${version}` : `${framework}-v${version}-${mode}`;
}

/**
 * Refuse options that would otherwise be ignored
 *
 * @param {Object} options - Options keyed by their camelCase spelling
 * @throws {Error} Naming the options that would have no effect
 */
function rejectIgnoredOptions(options) {
  // yargs collects an option given more than once into an array, which would match no version or
  // framework, or only the first.
  const repeated = Object.keys(options).find(key => key !== '_' && Array.isArray(options[key]));
  if (repeated) {
    throw new Error(`${toOptionName(repeated)} was given more than once`);
  }

  const selecting = ['tw', 'twFrom', 'twTo', 'framework'].filter(key => options[key] !== undefined);
  if (options.namesOnly && selecting.length > 0) {
    throw new Error(`--names-only does not look at versions or frameworks: drop ${selecting.map(toOptionName).join(', ')}, or use --from and --to`);
  }
}

/**
 * Check option combinations, apart from the parser so it can be exercised directly
 *
 * @param {Object} options - Options keyed by their camelCase spelling
 * @returns {true} When the combination is usable
 * @throws {Error} Carrying the message shown to the user, when it is not
 */
function validateOptions(options) {
  const given = (key) => options[key] !== undefined;

  rejectIgnoredOptions(options);

  if (given('from') !== given('to')) {
    throw new Error('Both --from and --to must be specified together');
  }

  if (given('from')) {
    // --from/--to name the framework, version and mode outright, so the options that select those
    // axes have nothing left to say and would only disagree.
    const conflicting = ['tw', 'twFrom', 'twTo', 'framework'].filter(given).map(toOptionName);
    if (conflicting.length > 0) {
      throw new Error(`--from/--to already select the framework, version and mode: drop ${conflicting.join(', ')}`);
    }

    // Parse for the error, which names the format that could not be read.
    parseFormat(options.from);
    parseFormat(options.to);
  }

  if (given('file') && (given('oldFile') || given('newFile'))) {
    throw new Error('--file reads both sides from one file; it cannot be combined with --old-file or --new-file');
  }

  // Without a format pair there is nothing to compare a file against but itself, which reports
  // that it is identical to itself -- a confident answer to a question nobody asked.
  if (given('file') && !given('from')) {
    throw new Error('--file compares two formats within one download: --from and --to are required');
  }

  if (given('tw') && (given('twFrom') || given('twTo'))) {
    throw new Error('--tw cannot be used with --tw-from/--tw-to');
  }

  if (given('twFrom') !== given('twTo')) {
    throw new Error('Both --tw-from and --tw-to must be specified together');
  }

  return true;
}

/**
 * Configure and parse command line arguments with yargs
 *
 * @param {string[]} args - Arguments to parse, defaulting to the process's own
 * @returns {Object} Options, keyed by the camelCase spelling of each declared option
 */
function parseArgs(args = hideBin(process.argv)) {
  const parser = yargs(args)
    .version(false)
    .strict()
    .option('old-file', {
      type: 'string',
      requiresArg: true,
      describe: 'Old component file <file> (auto-detected if not specified)'
    })
    .option('new-file', {
      type: 'string',
      requiresArg: true,
      describe: 'New component file <file> (auto-detected if not specified)'
    })
    .option('file', {
      type: 'string',
      requiresArg: true,
      describe: 'Component file <file> read for both sides, to compare formats within one download'
    })
    .option('from', {
      type: 'string',
      requiresArg: true,
      describe: 'Source format <framework-vN[-mode]>, e.g. html-v4-light (requires --to)'
    })
    .option('to', {
      type: 'string',
      requiresArg: true,
      describe: 'Target format <framework-vN[-mode]>, e.g. html-v4-dark (requires --from)'
    })
    .option('tw', {
      type: 'string',
      choices: VERSIONS.map(String),
      requiresArg: true,
      describe: 'Compare only this version <3|4> between old and new files (default: all)'
    })
    .option('tw-from', {
      type: 'string',
      choices: VERSIONS.map(String),
      requiresArg: true,
      describe: 'Source version <3|4> (requires --tw-to)'
    })
    .option('tw-to', {
      type: 'string',
      choices: VERSIONS.map(String),
      requiresArg: true,
      describe: 'Target version <3|4> (requires --tw-from)'
    })
    .option('framework', {
      type: 'string',
      choices: FRAMEWORKS,
      requiresArg: true,
      describe: 'Only diff this framework <html|react|vue> (default: all)'
    })
    .option('verbose', {
      type: 'boolean',
      describe: 'Show progress, and components and formats without changes'
    })
    .option('names-only', {
      type: 'boolean',
      describe: 'Only list the components added or removed, without comparing their code'
    })
    .check(validateOptions)
    .fail((message, error, usage) => {
      usage.showHelp();
      console.error(`\n${message ?? error.message}`);
      process.exit(EXIT_TROUBLE);
    })
    .usage('Usage: $0 [options]')
    .example('$0 --tw=4', 'Compare v4 components between two most recent downloads')
    .example('$0 --tw-from=3 --tw-to=4', 'Compare v3 to v4 for upgrade planning')
    .example('$0 --old-file=old.json --new-file=new.json --tw=4', 'Compare specific files')
    .example('$0 --file=components.json --from=html-v4-light --to=html-v4-dark', 'Compare two formats within one download')
    .example('$0 --from=html-v4-system --to=react-v4-system', 'Compare frameworks between two downloads')
    .epilog('Options can be specified as --option=value or --option value')
    .help('help')
    .alias('help', 'h')
    .wrap(yargs().terminalWidth());

  const argv = parser.parseSync();

  // Derived rather than listed by hand: a list has to be updated whenever an option is added, and
  // one missed there is accepted on the command line but undefined everywhere it is read, silently,
  // since reading an absent property is not an error.
  //
  // Values come from argv, dropping yargs' own `_` and `$0` and the hyphenated spellings that
  // duplicate the camelCase ones.
  const YARGS_INTERNAL = new Set(['_', '$0']);
  const options = Object.fromEntries(
    Object.entries(argv).filter(([key]) => !YARGS_INTERNAL.has(key) && !key.includes('-'))
  );

  // An option that is declared, unset and has no default is absent from argv entirely.  Add it so
  // every option is present; reading one is undefined either way.  Best-effort: `getOptions` is
  // yargs' own accessor, and losing it would cost only the completeness of the object.
  for (const declared of Object.keys(parser.getOptions().key)) {
    const key = toCamelCase(declared);
    if (key !== 'help' && !(key in options)) {
      options[key] = undefined;
    }
  }

  return options;
}

/**
 * Choose the two files to compare: those named, or the most recent downloads for a side that is not
 *
 * With neither named, two dated downloads in the working directory come before the ones in the default
 * location.
 *
 * @param {string[]} fileNames - Names of the files in the working directory
 * @param {Object} options - Parsed command line options
 * @returns {{oldFile: string, newFile: string}} Files to compare
 * @throws {DiffError} When there is no download to compare with
 */
function chooseFiles(fileNames, { file, oldFile, newFile }) {
  if (file) {
    // One download, two formats: both sides read the same file.
    return { oldFile: file, newFile: file };
  }
  if (oldFile && newFile) {
    return { oldFile, newFile };
  }

  // Names holding a date sort by age.  Any other name, such as a link to the newest download, would
  // sort after them all.
  const downloads = fileNames.filter(name => DOWNLOAD_NAME.test(name)).sort();
  const noneFor = (wanted) => new DiffError(
    `No download ${wanted} found here.  Downloads found: ${downloads.join(', ') || 'none'}.  ` +
    'Name both files with --old-file and --new-file.');

  if (!oldFile && !newFile) {
    if (downloads.length >= 2) {
      return { oldFile: downloads.at(-2), newFile: downloads.at(-1) };
    }
    const { previous, current } = defaultDownloads();
    if (fs.existsSync(previous) && fs.existsSync(current)) {
      return { oldFile: previous, newFile: current };
    }
    throw new DiffError(
      `There are not two downloads to compare: ${previous} and ${current}.  ` +
      'Download again when the components have changed, or name both files with --old-file and --new-file.');
  }

  // A named file that holds a date is compared with the nearest that is older, or the newest that
  // is newer.  One that does not says nothing about its age, so any download will do.
  const named = path.basename(oldFile ?? newFile);
  const dated = DOWNLOAD_NAME.test(named);
  if (oldFile) {
    const newest = downloads.filter(name => !dated || name > named).at(-1);
    if (!newest) {
      throw noneFor(`newer than ${named}`);
    }
    return { oldFile, newFile: newest };
  }

  const older = downloads.filter(name => !dated || name < named).at(-1);
  if (!older) {
    throw noneFor(`older than ${named}`);
  }
  return { oldFile: older, newFile };
}

/**
 * Read a download
 *
 * @param {string} filePath - File to read
 * @returns {{data: Object, components: Object}} The whole file, and its component tree
 * @throws {DiffError} When it cannot be read, or holds no components
 */
function readDownload(filePath) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'EISDIR') {
      throw new DiffError(`${filePath} is a directory: only a download in a single JSON file can be compared`);
    }
    throw new DiffError(`Could not read ${filePath}: ${error.message}`);
  }

  // Early downloads are the component tree alone.
  const components = data?.tailwindplus ?? data;
  if (getComponentPaths(components).length === 0) {
    throw new DiffError(`${filePath} holds no TailwindPlus components`);
  }

  return { data, components };
}

/**
 * Read both sides of a comparison
 *
 * @throws {DiffError} When a file cannot be read, or both are the same one
 */
function loadFiles(options) {
  const { data: oldData, components: oldComponents } = readDownload(options.oldFile);

  // Parsed once and shared, since a file can run to many megabytes and the comparison never
  // changes the trees.
  if (options.file) {
    return { oldData, newData: oldData, oldComponents, newComponents: oldComponents };
  }

  if (!options.from && fs.realpathSync(options.oldFile) === fs.realpathSync(options.newFile)) {
    throw new DiffError(`${options.oldFile} and ${options.newFile} are the same file`);
  }

  const { data: newData, components: newComponents } = readDownload(options.newFile);
  return { oldData, newData, oldComponents, newComponents };
}

/**
 * Print when each file was downloaded, which is what it records as its version
 */
function printVersions(oldData, newData) {
  const oldVersion = oldData.version || 'unknown';
  const newVersion = newData.version || 'unknown';

  console.log(`\nVersions:`);
  console.log(`  Old: ${oldVersion}`);
  console.log(`  New: ${newVersion}`);
  console.log('');
}

/**
 * Run a command and collect what it prints
 *
 * @returns {Promise<{code: number|null, output: string}>} Exit code, or null when the command could
 *   not be started, and its standard output
 */
function run(command, args, cwd) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('error', () => resolve({ code: null, output: '' }));

    // Joined before decoding, since a character can be split across two chunks.
    child.on('close', code => resolve({ code, output: Buffer.concat(chunks).toString('utf8') }));
  });
}

/**
 * Name the diff file of every format that changed
 *
 * @param {Object[]} results - Results from `compareTrees`
 * @returns {Object[]} Diffs to write, each with its `name`, the `format` result it is for, and
 *   whether it is `whitespaceOnly`
 */
function planDiffs(results) {
  // Compared in lower case, as file systems that ignore case do.
  const taken = new Set();
  const uniqueName = (base) => {
    let name = base;
    for (let suffix = 2; taken.has(name.toLowerCase()); suffix++) {
      name = `${base}_${suffix}`;
    }
    taken.add(name.toLowerCase());
    return name;
  };
  const withoutWhitespace = (code) => code.replace(/\s+/g, '');

  return results.flatMap(({ path: componentPath, formats }) => formats
    .filter(({ outcome }) => outcome === 'different')
    .map(format => ({
      name: uniqueName(`${componentPath.join('_')}_${format.comparison.fileLabel}`
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .replace(/__+/g, '_')),
      format,
      whitespaceOnly: withoutWhitespace(format.oldCode) === withoutWhitespace(format.newCode)
    })));
}

/**
 * Split the output of `git diff` over two directories into the part for each file
 *
 * @param {string} output - Output with the header lines in GIT_HEADER_COLOR
 * @returns {Map<string, string>} Parts by file name
 */
function splitGitDiff(output) {
  const parts = new Map();
  for (const part of output.split(/^(?=\x1b\[1mdiff --git )/m)) {
    const name = /^\x1b\[1mdiff --git old\/(\S+) /.exec(part)?.[1];
    if (name) {
      parts.set(name, part);
    }
  }
  return parts;
}

/**
 * Generate diffs in a directory holding the two sides
 *
 * Git compares all the files in one run, since starting it for each takes far longer than comparing.
 * Without git, or for a file it leaves out, `diff` is used.
 *
 * @param {Object[]} diffs - Diffs from `planDiffs`
 * @param {string} workDir - Empty directory to work in
 * @returns {Promise<Map<Object, string>>} Text of each diff; one that could not be generated is absent
 */
async function generateDiffs(diffs, workDir) {
  const texts = new Map();

  // A word diff marks nothing when only whitespace changed, so those are compared by line.
  for (const [group, colorArgs] of [['words', ['--word-diff=color']], ['lines', ['--color=always']]]) {
    const inGroup = diffs.filter(({ whitespaceOnly }) => whitespaceOnly === (group === 'lines'));
    if (inGroup.length === 0) {
      continue;
    }

    const cwd = path.join(workDir, group);
    const fileName = ({ name, format }) => `${name}.${EXTENSIONS[format.comparison.to.framework] ?? 'html'}`;
    fs.mkdirSync(path.join(cwd, 'old'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'new'));
    for (const diff of inGroup) {
      fs.writeFileSync(path.join(cwd, 'old', fileName(diff)), diff.format.oldCode);
      fs.writeFileSync(path.join(cwd, 'new', fileName(diff)), diff.format.newCode);
    }

    // The user's git configuration could otherwise replace the diff or change its headers.
    const { code, output } = await run('git', [
      '-c', `color.diff.meta=${GIT_HEADER_COLOR}`,
      'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--text', '--no-prefix', ...colorArgs, 'old', 'new'
    ], cwd);

    // It exits 1 when the files differ.
    const parts = code === 0 || code === 1 ? splitGitDiff(output) : new Map();

    for (const diff of inGroup) {
      const file = fileName(diff);
      let text = parts.get(file);
      if (!text) {
        const fallback = await run('diff', ['-u', path.join('old', file), path.join('new', file)], cwd);
        text = fallback.code === 1 ? fallback.output : null;
      }
      if (text) {
        texts.set(diff, text);
      }
    }
  }

  return texts;
}

/**
 * Write a diff for every format that changed, replacing those of an earlier run
 *
 * @param {Object[]} results - Results from `compareTrees`
 * @returns {Promise<Map<Object, string|null>>} Path of the diff written for each format that changed,
 *   or null when it could not be generated
 */
async function writeDiffs(results) {
  // Left in place, they would read as changes found by this run.  Only names this tool gives are
  // removed, since the directory is in the user's own.
  if (fs.existsSync(DIFF_DIR)) {
    for (const name of fs.readdirSync(DIFF_DIR).filter(each => DIFF_NAME.test(each))) {
      fs.unlinkSync(path.join(DIFF_DIR, name));
    }
  }

  const diffs = planDiffs(results);
  const paths = new Map();
  if (diffs.length === 0) {
    return paths;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twp-diff-'));
  try {
    const texts = await generateDiffs(diffs, workDir);
    fs.mkdirSync(DIFF_DIR, { recursive: true });
    for (const diff of diffs) {
      const text = texts.get(diff);
      const diffPath = text ? path.join(DIFF_DIR, `${diff.name}.diff`) : null;
      if (diffPath) {
        fs.writeFileSync(diffPath, text);
      }
      paths.set(diff.format, diffPath);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  return paths;
}

/**
 * Return a component's snippets array, or an empty array when it has none
 */
function getSnippets(component) {
  if (component && Array.isArray(component.snippets)) {
    return component.snippets;
  }
  return [];
}

/**
 * Find snippet code matching a format in the component's snippets array
 *
 * @param {Object} component - Component whose snippets are searched
 * @param {{framework: string, version: number, mode: string|null}} format - Format to match
 * @returns {string|null} The snippet's code, or null when the component has no such snippet
 */
function findSnippetCode(component, { framework, version, mode }) {
  const snippet = getSnippets(component).find(s =>
    s.version === version && s.name === framework && s.mode === mode
  );

  return snippet?.code ?? null;
}

/**
 * Walk the nested category > subcategory > group > component structure,
 * invoking callback(componentData, { category, subcategory, group, component })
 * for every leaf component.
 */
function forEachComponent(components, callback) {
  // Anything else is not part of a component tree.
  const entriesOf = (value) => (value && typeof value === 'object' ? Object.entries(value) : []);

  for (const [category, categoryData] of entriesOf(components)) {
    for (const [subcategory, subcategoryData] of entriesOf(categoryData)) {
      for (const [group, groupData] of entriesOf(subcategoryData)) {
        for (const [component, componentData] of entriesOf(groupData)) {
          callback(componentData, { category, subcategory, group, component });
        }
      }
    }
  }
}

/**
 * Render a component's path for display
 */
function pathName(componentPath) {
  return componentPath.join(' > ');
}

/**
 * Sort modes with null first, then alphabetically
 */
function compareModes(a, b) {
  if (a === null) return -1;
  if (b === null) return 1;
  return String(a).localeCompare(String(b));
}

/**
 * Sorted paths of the components satisfying the given test
 */
function componentPathsWhere(components, include) {
  const paths = [];

  forEachComponent(components, (componentData, { category, subcategory, group, component }) => {
    if (include(componentData)) {
      paths.push(pathName([category, subcategory, group, component]));
    }
  });

  return paths.sort();
}

/**
 * Extract all component paths from the nested structure
 */
function getComponentPaths(components) {
  // Only include objects that have a snippets property
  return componentPathsWhere(components, (componentData) =>
    componentData && typeof componentData === 'object' && componentData.snippets);
}

/**
 * Component paths carrying a snippet in the given format
 *
 * @param {Object} components - Nested component structure
 * @param {{framework: string, version: number, mode: string|null}} format - Format to look for
 * @returns {string[]} Sorted component paths
 */
function getComponentPathsAtFormat(components, format) {
  return componentPathsWhere(components, (componentData) => findSnippetCode(componentData, format) !== null);
}

/**
 * Compare component names between old and new files, or between the two requested formats
 *
 * @returns {number} Exit code
 */
function compareComponentNames(oldComponents, newComponents, options) {
  // With a format pair the two sides are the components present at each format, which is the only
  // reading that says anything when both sides come from one file.
  const byFormat = Boolean(options.from && options.to);
  const pathsIn = (components, spec) =>
    byFormat ? getComponentPathsAtFormat(components, parseFormat(spec)) : getComponentPaths(components);

  const oldPaths = pathsIn(oldComponents, options.from);
  const newPaths = pathsIn(newComponents, options.to);
  const oldSide = byFormat ? `${options.oldFile} at ${options.from}` : options.oldFile;
  const newSide = byFormat ? `${options.newFile} at ${options.to}` : options.newFile;

  const oldSet = new Set(oldPaths);
  const newSet = new Set(newPaths);

  const onlyInOld = oldPaths.filter(path => !newSet.has(path));
  const onlyInNew = newPaths.filter(path => !oldSet.has(path));

  console.log(`Comparing component names:`);
  console.log(`  Old: ${oldSide} (${oldPaths.length} components)`);
  console.log(`  New: ${newSide} (${newPaths.length} components)`);
  console.log('');

  if (onlyInOld.length > 0) {
    console.log(`Only in ${byFormat ? oldSide : 'old file'}:`);
    onlyInOld.forEach(path => console.log(path));
    console.log('');
  }

  if (onlyInNew.length > 0) {
    console.log(`Only in ${byFormat ? newSide : 'new file'}:`);
    onlyInNew.forEach(path => console.log(path));
    console.log('');
  }

  if (onlyInOld.length === 0 && onlyInNew.length === 0) {
    console.log(byFormat
      ? 'The same components are present at both formats.'
      : 'Component names are identical between files.');
  } else {
    console.log(`Summary: ${onlyInOld.length} only in old, ${onlyInNew.length} only in new`);
  }

  const inBoth = oldPaths.length - onlyInOld.length;
  return exitCodeFor({ compared: inBoth, changed: 0, added: onlyInNew.length, removed: onlyInOld.length, descriptions: null });
}

/**
 * Collect all unique modes from components
 */
function collectModes(components) {
  const allModes = new Set();

  forEachComponent(components, (component) => {
    getSnippets(component).forEach(snippet => allModes.add(snippet.mode));
  });

  return Array.from(allModes).sort(compareModes);
}

/**
 * Version pairs to compare, from the options or from the versions the files actually carry
 *
 * @param {Object} options - Parsed command line options
 * @param {Object} oldComponents - Components from the old file
 * @param {Object} newComponents - Components from the new file
 * @returns {Object[]} Pairs of `oldVersion`, `newVersion` and a display `label`
 */
function getVersionPairs(options, oldComponents, newComponents) {
  // If specific version comparisons are requested, use those
  if (options.twFrom && options.twTo) {
    return [{
      oldVersion: parseInt(options.twFrom, 10),
      newVersion: parseInt(options.twTo, 10),
      label: `v${options.twFrom} -> v${options.twTo}`
    }];
  }

  if (options.tw) {
    return [{
      oldVersion: parseInt(options.tw, 10),
      newVersion: parseInt(options.tw, 10),
      label: `v${options.tw}`
    }];
  }

  // Auto-detect available versions from both files
  const allVersions = new Set();

  // Scan through all components to find available versions
  function collectVersions(components) {
    forEachComponent(components, (component) => {
      getSnippets(component).forEach(snippet => {
        if (snippet.version) {
          allVersions.add(snippet.version);
        }
      });
    });
  }

  collectVersions(oldComponents);
  collectVersions(newComponents);

  const versions = Array.from(allVersions).sort();

  // Create comparisons for all detected versions
  return versions.map(version => ({
    oldVersion: version,
    newVersion: version,
    label: `v${version}`
  }));
}

/**
 * Expand the options into the list of comparisons to run.  A comparison names a format on each
 * side, so sweeping versions, frameworks and modes is a list of pairs rather than three nested
 * loops carried through the walk.
 *
 * @param {Object} options - Parsed command line options
 * @param {Object} oldComponents - Components from the old file
 * @param {Object} newComponents - Components from the new file
 * @param {Array<string|null>} modes - Modes present across both files
 * @returns {Object[]} Comparisons, each with `from`, `to`, `describe`, `fromLabel`, `toLabel` and
 *   `fileLabel`
 */
function getComparisons(options, oldComponents, newComponents, modes) {
  if (options.from && options.to) {
    const from = parseFormat(options.from);
    const to = parseFormat(options.to);
    const fromLabel = formatName(from);
    const toLabel = formatName(to);

    return [{
      from,
      to,
      describe: `${fromLabel} -> ${toLabel}`,
      fromLabel,
      toLabel,
      fileLabel: `${fromLabel}_to_${toLabel}`
    }];
  }

  const versionPairs = getVersionPairs(options, oldComponents, newComponents);
  const frameworks = options.framework ? [options.framework] : FRAMEWORKS;

  return versionPairs.flatMap(({ oldVersion, newVersion, label }) =>
    frameworks.flatMap(framework =>
      modes.map(mode => {
        const suffix = `.${framework}${mode === null ? '' : `.${mode}`}`;
        return {
          from: { framework, version: oldVersion, mode },
          to: { framework, version: newVersion, mode },
          describe: `${label}${suffix}`,
          fromLabel: `v${oldVersion}${suffix}`,
          toLabel: `v${newVersion}${suffix}`,
          fileLabel: `${label}_${framework}${mode === null ? '' : `_${mode}`}`
        };
      })
    )
  );
}

const SKIP_NO_MODES = 'no mode variants, so a format naming a mode cannot match (eCommerce components have none)';
const SKIP_NOT_PRESENT = 'neither requested format present';

/**
 * Why a component matched none of the requested formats.  A component downloaded without modes --
 * which is how eCommerce components come -- can never match a request naming one, and saying so is
 * the difference between a useful report and a silent absence.
 *
 * @param {Object} component - Component that matched nothing
 * @param {boolean} modeRequested - Whether any comparison names a mode
 * @returns {string} Reason text, for grouping into the summary
 */
function skipReason(component, modeRequested) {
  const snippets = getSnippets(component);
  const modeless = snippets.length > 0 && snippets.every(snippet => snippet.mode === null);

  return modeless && modeRequested ? SKIP_NO_MODES : SKIP_NOT_PRESENT;
}

/**
 * Pair up the components of two files by their path.  Components only in the old file come last.
 *
 * @param {Object} oldComponents - Components from the old file
 * @param {Object} newComponents - Components from the new file
 * @returns {Object[]} Pairs of `path` (category, subcategory, group and component names),
 *   `oldComponent` and `newComponent`; the side a component is missing from is undefined
 */
function pairComponents(oldComponents, newComponents) {
  const pairs = new Map();

  const addSide = (components, side) => {
    forEachComponent(components, (data, { category, subcategory, group, component }) => {
      const componentPath = [category, subcategory, group, component];
      const key = JSON.stringify(componentPath);
      if (!pairs.has(key)) {
        pairs.set(key, { path: componentPath, oldComponent: undefined, newComponent: undefined });
      }
      pairs.get(key)[side] = data;
    });
  };

  addSide(newComponents, 'newComponent');
  addSide(oldComponents, 'oldComponent');

  return [...pairs.values()];
}

/**
 * Compare one format against another for a single component
 *
 * @param {Object} oldComponent - Component from the old file
 * @param {Object} newComponent - Component from the new file
 * @param {Object} comparison - Formats to compare, from `getComparisons`
 * @returns {Object|null} The `comparison`, its `outcome` (`same`, `different`, `missing-old` or
 *   `missing-new`) and the `oldCode` and `newCode`; null when neither side has the format
 */
function compareFormat(oldComponent, newComponent, comparison) {
  const oldCode = findSnippetCode(oldComponent, comparison.from);
  const newCode = findSnippetCode(newComponent, comparison.to);

  if (oldCode === null && newCode === null) {
    return null;
  }

  let outcome = oldCode === newCode ? 'same' : 'different';
  if (oldCode === null) {
    outcome = 'missing-old';
  } else if (newCode === null) {
    outcome = 'missing-new';
  }

  return { comparison, outcome, oldCode, newCode };
}

/**
 * Compare every component of two files, without printing or writing anything
 *
 * @param {Object} oldComponents - Components from the old file
 * @param {Object} newComponents - Components from the new file
 * @param {Object[]} comparisons - Formats to compare, from `getComparisons`
 * @returns {Object[]} One result for each component: its `path`, its `status` (`same`, `changed`,
 *   `added`, `removed` or `skipped`), the `formats` compared, and the `reason` when skipped
 */
function compareTrees(oldComponents, newComponents, comparisons) {
  const modeRequested = comparisons.some(({ from, to }) => from.mode !== null || to.mode !== null);

  return pairComponents(oldComponents, newComponents).map(({ path: componentPath, oldComponent, newComponent }) => {
    const result = { path: componentPath, formats: [] };

    if (!oldComponent || !newComponent) {
      return { ...result, status: oldComponent ? 'removed' : 'added' };
    }

    const formats = comparisons
      .map(comparison => compareFormat(oldComponent, newComponent, comparison))
      .filter(Boolean);

    if (formats.length === 0) {
      return { ...result, status: 'skipped', reason: skipReason(newComponent, modeRequested) };
    }

    const same = formats.every(({ outcome }) => outcome === 'same');
    return { ...result, formats, status: same ? 'same' : 'changed' };
  });
}

/**
 * Count the results of a comparison
 *
 * @param {Object[]} results - Results from `compareTrees`
 * @returns {Object} Numbers of components `compared` (present in both files), `changed`, `added`
 *   and `removed`
 */
function countResults(results) {
  const count = (...statuses) => results.filter(({ status }) => statuses.includes(status)).length;
  return { compared: count('same', 'changed'), changed: count('changed'), added: count('added'), removed: count('removed') };
}

/**
 * List the product and subcategory descriptions that differ between two downloads
 *
 * @param {Object} oldDescriptions - `descriptions` of the old file
 * @param {Object} newDescriptions - `descriptions` of the new file
 * @returns {Object[]} Differences, each with the `name` and `field` of a description and its
 *   `before` and `after` text; the side it is missing from is undefined
 */
function changedDescriptions(oldDescriptions, newDescriptions) {
  const union = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])];
  const changes = [];

  for (const section of union(oldDescriptions, newDescriptions)) {
    const oldSection = oldDescriptions[section] ?? {};
    const newSection = newDescriptions[section] ?? {};

    for (const name of union(oldSection, newSection)) {
      const oldFields = oldSection[name] ?? {};
      const newFields = newSection[name] ?? {};

      for (const field of union(oldFields, newFields)) {
        if (oldFields[field] !== newFields[field]) {
          changes.push({ name, field, before: oldFields[field], after: newFields[field] });
        }
      }
    }
  }

  return changes;
}

/**
 * Compare the descriptions of two downloads, printing each difference.  They belong to no format, so
 * a comparison of one format against another leaves them out.
 *
 * @returns {number|null} How many differ, or null when they were not compared
 */
function compareDescriptions(oldData, newData, options) {
  if (options.from) {
    return null;
  }

  if (!oldData.descriptions || !newData.descriptions) {
    const missing = [[options.oldFile, oldData], [options.newFile, newData]].filter(([, data]) => !data.descriptions);
    console.log(`\nDescriptions were not compared: none in ${missing.map(([file]) => file).join(' or ')}.`);
    return null;
  }

  const changes = changedDescriptions(oldData.descriptions, newData.descriptions);
  for (const { name, field, before, after } of changes) {
    console.log(`${name.replaceAll('.', ' > ')} (${field})`);
    if (before) {
      console.log(`  - ${before}`);
    }
    if (after) {
      console.log(`  + ${after}`);
    }
  }
  return changes.length;
}

/**
 * Exit code for the result of a comparison
 *
 * @param {Object} totals - Totals, as `summarize` takes them
 * @returns {number} Whether the two sides are the same, differ, or could not be compared
 */
function exitCodeFor({ compared, changed, added, removed, descriptions }) {
  if (compared + added + removed === 0) {
    return EXIT_TROUBLE;
  }
  return changed + added + removed + (descriptions ?? 0) > 0 ? EXIT_DIFFERENT : EXIT_SAME;
}

/**
 * Summarize a comparison
 *
 * @param {Object} totals - Numbers of components `compared` (present in both files), `changed`,
 *   `added` and `removed`, of `diffs` written, and of `descriptions` changed; the last is null when
 *   they were not compared
 * @returns {string} Summary to print
 */
function summarize({ compared, changed, added, removed, diffs, descriptions }) {
  const lines = compared + added + removed === 0
    ? ['Nothing was compared: no component carries a requested format.']
    : [`${compared} ${compared === 1 ? 'component' : 'components'} compared: ${changed} changed, ${added} added, ${removed} removed.`];

  if (descriptions !== null) {
    lines.push(`Descriptions: ${descriptions} changed.`);
  }
  if (diffs > 0) {
    lines.push(`Generated ${diffs} diff files in '${DIFF_DIR}/' directory.`);
  }
  if (exitCodeFor({ compared, changed, added, removed, descriptions }) === EXIT_SAME) {
    lines.push('TailwindPlus components are identical.');
  }
  return lines.join('\n');
}

/**
 * Print the category, subcategory and group being processed, where they differ from the last ones
 *
 * @param {string[]} groupPath - Category, subcategory and group names
 * @param {string[]} lastGroupPath - The same, for the component before; empty for the first
 * @returns {string[]} `groupPath`, to pass in for the next component
 */
function reportProgress(groupPath, lastGroupPath) {
  const firstChange = groupPath.findIndex((name, depth) => name !== lastGroupPath[depth]);
  if (firstChange !== -1) {
    ['category', 'subcategory', 'group'].forEach((level, depth) => {
      if (depth >= firstChange) {
        console.log(`${'  '.repeat(depth)}Processing ${level}: ${groupPath[depth]}`);
      }
    });
  }
  return groupPath;
}

/**
 * Report the components no comparison could reach, grouped by why
 *
 * @param {Object[]} skipped - Results from `compareTrees` for components that matched nothing
 * @param {Object} options - Parsed command line options
 */
function reportSkipped(skipped, options) {
  const byReason = new Map();
  for (const { path: componentPath, reason } of skipped) {
    if (!byReason.has(reason)) {
      byReason.set(reason, []);
    }
    byReason.get(reason).push(pathName(componentPath));
  }

  for (const [reason, paths] of byReason) {
    const plural = paths.length === 1 ? 'component' : 'components';
    console.log(`\nSkipped ${paths.length} ${plural}: ${reason}.`);

    if (options.verbose) {
      paths.forEach(componentPath => console.log(`  ${componentPath}`));
    } else {
      console.log('  Run again with --verbose to list them.');
    }
  }
}

/**
 * Print what differs
 *
 * @param {Object[]} results - Results from `compareTrees`
 * @param {Map<Object, string|null>} diffPaths - Diffs from `writeDiffs`
 * @param {Object} options - Parsed command line options
 */
function reportResults(results, diffPaths, options) {
  let lastGroupPath = [];

  for (const { path: componentPath, status, formats } of results) {
    if (options.verbose) {
      lastGroupPath = reportProgress(componentPath.slice(0, -1), lastGroupPath);
    }
    if (status === 'skipped' || (status === 'same' && !options.verbose)) {
      continue;
    }

    console.log(pathName(componentPath));

    if (status === 'added' || status === 'removed') {
      console.log(`  Component not found in ${status === 'added' ? 'old' : 'new'} file`);
    }

    for (const format of formats) {
      const { comparison, outcome } = format;
      if (outcome === 'different') {
        const diffPath = diffPaths.get(format);
        console.log(diffPath ? `  Diff saved: ${diffPath}` : `  Changed in ${comparison.describe}, but no diff could be generated`);
      } else if (outcome === 'missing-old') {
        console.log(`  Missing ${comparison.fromLabel} in ${options.oldFile}`);
      } else if (outcome === 'missing-new') {
        console.log(`  Missing ${comparison.toLabel} in ${options.newFile}`);
      } else if (options.verbose) {
        console.log(`  No changes in ${comparison.describe}`);
      }
    }
  }
}

/**
 * Main execution
 */
async function main() {
  const options = parseArgs();
  Object.assign(options, chooseFiles(fs.readdirSync('.'), options));

  const { oldData, newData, oldComponents, newComponents } = loadFiles(options);

  if (options.namesOnly) {
    // Names-only mode: compare component names without content comparison
    process.exitCode = compareComponentNames(oldComponents, newComponents, options);
    return;
  }

  // Counted here rather than read from `component_count`, so a file written by another tool, or
  // an older downloader that did not record it, still reports.
  const oldCount = getComponentPaths(oldComponents).length;
  const newCount = getComponentPaths(newComponents).length;
  const delta = newCount - oldCount;

  console.log(`Comparing:`);
  console.log(`  Old: ${options.oldFile} (${oldCount} components)`);
  console.log(`  New: ${options.newFile} (${newCount} components)${delta === 0 ? '' : ` — ${delta > 0 ? '+' : ''}${delta}`}`);

  printVersions(oldData, newData);

  const modes = [...new Set([...collectModes(oldComponents), ...collectModes(newComponents)])].sort(compareModes);
  const comparisons = getComparisons(options, oldComponents, newComponents, modes);
  const versions = [...new Set(comparisons.flatMap(({ from, to }) => [from.version, to.version]))];
  console.log(`Tailwind CSS versions: ${versions.map(version => `v${version}`).join(', ')}`);
  console.log(`Available modes: ${modes.map(mode => mode ?? 'none').join(', ')}\n`);

  const results = compareTrees(oldComponents, newComponents, comparisons);
  const diffPaths = await writeDiffs(results);
  reportResults(results, diffPaths, options);
  reportSkipped(results.filter(({ status }) => status === 'skipped'), options);

  const descriptions = compareDescriptions(oldData, newData, options);

  const diffs = [...diffPaths.values()].filter(Boolean).length;
  const totals = { ...countResults(results), diffs, descriptions };
  console.log(`\n${summarize(totals)}`);
  process.exitCode = exitCodeFor(totals);

  if (diffs < diffPaths.size) {
    throw new DiffError(`${diffPaths.size - diffs} diffs could not be generated: neither git nor diff could compare the files`);
  }
}

// Exported for unit tests.  These are the pure parts: no file reading, no subprocess, so they can
// be called directly rather than through a comparison run.
export {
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
};

// Run only when executed, not when imported.  `npm` installs the bin as a symlink, so both sides
// are resolved to their real paths before comparing.
const executedDirectly = process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (executedDirectly) {
  // The reader of a pipe, such as `head`, may stop before the output ends.
  process.stdout.on('error', () => process.exit(EXIT_TROUBLE));

  const exitWithError = (error) => {
    if (error instanceof DiffError) {
      console.error(`Error: ${error.message}`);
    } else {
      console.error('[FATAL]', error);
    }
    process.exit(EXIT_TROUBLE);
  };

  // Node exits 1 for an error that nothing handles, which would read as a difference.
  process.on('uncaughtException', exitWithError);
  main().catch(exitWithError);
}
