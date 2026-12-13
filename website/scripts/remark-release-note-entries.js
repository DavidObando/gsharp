// Remark plugin for website/docs/release-notes.md (issue #6501). It replaces the marker line
// below the "## Unreleased" heading with the entries from website/release-notes/unreleased.
// The entries go at the start of the list that follows the marker, so the page shows one list,
// as when the entries were written in the file. Other files, including versioned snapshots, are
// left unchanged; there the marker is an MDX comment and renders nothing.
const path = require('node:path');
const {releaseNotesFile, marker, readEntries} = require('./release-note-entries');

const markerValue = marker.slice(1, -1);

function remarkReleaseNoteEntries({file: target = releaseNotesFile, entries: getEntries = () => readEntries()} = {}) {
  const processor = this;
  return (tree, file) => {
    if (!file.path || path.resolve(file.path) !== path.resolve(target)) {
      return;
    }
    const at = tree.children.findIndex((node) => node.type === 'mdxFlowExpression' && node.value === markerValue);
    const heading = tree.children[at - 1];
    if (at < 1 || heading.type !== 'heading' || heading.depth !== 2 || !/^Unreleased\b/.test(heading.children?.[0]?.value ?? '')) {
      throw new Error(`${file.path}: the line ${marker} must directly follow the "## Unreleased" heading`);
    }
    const items = getEntries().flatMap((entry) => {
      const parsed = processor.parse(entry.text).children;
      if (parsed.length !== 1 || parsed[0].type !== 'list' || parsed[0].children.length !== 1) {
        throw new Error(`${entry.file}: the entry is not one list item`);
      }
      return parsed[0].children;
    });
    const next = tree.children[at + 1];
    if (next?.type === 'list' && !next.ordered) {
      next.children.unshift(...items);
      tree.children.splice(at, 1);
    } else if (items.length > 0) {
      tree.children.splice(at, 1, {type: 'list', ordered: false, spread: false, children: items});
    } else {
      tree.children.splice(at, 1);
    }
  };
}

module.exports = remarkReleaseNoteEntries;
