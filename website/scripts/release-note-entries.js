// Release-note entries for unreleased changes are kept one per file in
// website/release-notes/unreleased, so that pull requests do not edit the same lines of
// website/docs/release-notes.md (issue #6501). The remark plugin in
// remark-release-note-entries.js shows them on the page; `collect` moves them into the page
// at a release cut.
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const entriesDirectory = path.resolve(__dirname, '../release-notes/unreleased');
const releaseNotesFile = path.resolve(__dirname, '../docs/release-notes.md');
const marker = '{/* unreleased-release-note-entries */}';
const entryFileName =
  /^(\d+)-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.md$/;

// Returns a map from file name to the time, in seconds, of the first-parent commit that added
// the file. Pull requests are squash-merged, so on main this is the time the pull request
// merged. Returns null when the Git history is not available.
function mergeTimes(directory) {
  let output;
  try {
    if (execFileSync('git', ['-C', directory, 'rev-parse', '--is-shallow-repository'], {encoding: 'utf8'}).trim() === 'true') {
      return null;
    }
    output = execFileSync(
      'git',
      ['-C', directory, 'log', '--first-parent', '--diff-filter=A', '--format=%x00%ct', '--name-only', '--relative', '--', '.'],
      {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024},
    );
  } catch {
    return null;
  }
  const times = new Map();
  let time = 0;
  for (const line of output.split('\n')) {
    if (line.startsWith('\0')) {
      time = Number(line.slice(1));
    } else if (line !== '' && !times.has(line)) {
      // git log lists the newest commit first; keep the most recent addition.
      times.set(line, time);
    }
  }
  return times;
}

// Reads the entry files, newest merge first. A file that no commit has added yet (for example
// the entry of the pull request being built) counts as the newest.
function readEntries(directory = entriesDirectory, {warn = console.warn} = {}) {
  if (!fs.existsSync(directory)) {
    return [];
  }
  const entries = fs
    .readdirSync(directory)
    .filter((name) => name !== 'README.md')
    .map((name) => {
      const match = entryFileName.exec(name);
      if (!match) {
        throw new Error(`${name}: an entry file is named <issue>-<short-name>-<guid>.md`);
      }
      const lines = fs
        .readFileSync(path.join(directory, name), 'utf8')
        .replace(/\r\n/g, '\n')
        .split('\n')
        .filter((line) => line.trim() !== '');
      if (lines.length !== 1 || !lines[0].startsWith('- ')) {
        throw new Error(`${name}: an entry file contains exactly one line that starts with "- "`);
      }
      return {file: name, issue: Number(match[1]), text: lines[0]};
    });
  if (entries.length === 0) {
    return entries;
  }
  const times = mergeTimes(directory);
  if (times === null) {
    warn('release-note entries: no Git history, so the entries are ordered by file name');
  }
  const time = (entry) => times?.get(entry.file) ?? Number.POSITIVE_INFINITY;
  return entries.sort((a, b) => {
    const order = times === null ? 0 : time(b) - time(a);
    return (Number.isNaN(order) ? 0 : order) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  });
}

// Inserts the entry lines directly below the marker line, which must directly follow the
// "## Unreleased" heading. The marker stays for later entries. The result keeps the line
// endings of the source, so a CRLF checkout stays CRLF.
function insertEntries(original, entries) {
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const source = original.replace(/\r\n/g, '\n');
  const heading = /^## Unreleased\b.*\n\n(.*)\n\n/m.exec(source);
  if (!heading || heading[1] !== marker) {
    throw new Error(`release-notes.md has no "## Unreleased" heading followed by the line ${marker}`);
  }
  if (entries.length === 0) {
    return original;
  }
  const at = heading.index + heading[0].length;
  const rest = source.slice(at);
  const separator = rest.startsWith('- ') ? '' : '\n';
  const result = source.slice(0, at) + entries.map((entry) => `${entry.text}\n`).join('') + separator + rest;
  return newline === '\n' ? result : result.replace(/\n/g, newline);
}

function collect() {
  const entries = readEntries();
  const source = fs.readFileSync(releaseNotesFile, 'utf8');
  fs.writeFileSync(releaseNotesFile, insertEntries(source, entries));
  for (const entry of entries) {
    fs.unlinkSync(path.join(entriesDirectory, entry.file));
  }
  console.log(`Moved ${entries.length} release-note entries into ${path.relative(process.cwd(), releaseNotesFile)}`);
}

module.exports = {entriesDirectory, releaseNotesFile, marker, entryFileName, readEntries, insertEntries};

if (require.main === module) {
  if (process.argv[2] !== 'collect') {
    console.error('usage: node website/scripts/release-note-entries.js collect');
    process.exit(2);
  }
  collect();
}
