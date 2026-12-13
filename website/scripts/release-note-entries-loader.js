// Webpack pre-loader for website/docs/release-notes.md. It does not change the source. The
// remark plugin in remark-release-note-entries.js reads the entry files, but remark plugins
// cannot declare file dependencies, so this loader declares the entry folder. The persistent
// build cache and the development server then rebuild the page when an entry file is added,
// changed, or removed.
const {entriesDirectory} = require('./release-note-entries');

module.exports = function releaseNoteEntriesDependency(source) {
  this.addContextDependency(entriesDirectory);
  return source;
};
