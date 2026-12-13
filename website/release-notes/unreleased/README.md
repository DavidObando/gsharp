# Unreleased release-note entries

Each pull request adds its release note as one file in this folder, instead of editing
`website/docs/release-notes.md`. A new file cannot conflict with another pull request.

- Name the file `<issue>-<short-name>-<guid>.md`, for example
  `6501-release-note-files-09efca63-d35a-47ac-b34a-9ef04127def6.md`. Use lowercase letters,
  digits, and hyphens in the short name. Make the GUID with
  `node -e "console.log(crypto.randomUUID())"`.
- Write one line in the existing format: `- **Summary** (Fixes #N). Details.` Use
  `(Fixes #N)` or `(Part of #N)`, with the issue number from the file name.

The site build shows the entries at the top of the "Unreleased" section, in place of the line
`{/* unreleased-release-note-entries */}`. The most recently merged entry comes first; the
build reads the merge times from the Git history. At a release cut, run
`node website/scripts/release-note-entries.js collect`. It writes the entries into
`website/docs/release-notes.md` in the same order and deletes the files.
