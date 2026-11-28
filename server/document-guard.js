// document-guard.js — what a route that serves a stored file from a trip's directories checks before it opens it.
//
// The directories are filled by whoever writes the trip store (the worker; today nobody else), and a member can read what comes
// out of them, so a link planted in one must never be followed out of the trip: `documents/x.pdf -> <the site's secrets file>`
// would otherwise be served to any member (boundary review of PR #706, 2026-11-28). stat() and createReadStream() both follow
// links, and so does sendFile(). Every route of this kind goes through here.
const fs = require('fs');
const path = require('path');

// A link in the path ABOVE the intended directory's last component is followed, on purpose and by decision: the parents are the
// deployment's own mounts and may be links (a temp dir on macOS, a bind mount), and `realpath` of the root resolves them. What
// is refused is a link AT the root (`documents -> elsewhere`), a link below it, and a link as the file itself. Whoever can
// replace a parent of the root already owns the trip's store, and no check here can stop that.
//
// The directory check is made before the open and not atomically with it. The only writer is the process that fills these
// directories, and the file itself is opened O_NOFOLLOW, so a swap in the gap cannot turn the last component into a link; an
// intermediate directory swapped in the gap is the residual (a full fix needs openat-style resolution).

// Is `root` a real directory rather than a link? path.resolve first: lstat on `documents/` (a trailing slash, as an env var may
// carry) resolves the link and reports a directory, so the check would pass for exactly the case it exists for.
function rootIsPlainDirectory(root) {
  try {
    const stat = fs.lstatSync(path.resolve(root));
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch { return false; }
}

// Does `file` sit in the directory the route meant to serve from?
//   - the intended directory (`root`) must itself be a real directory, not a link (unless `nested`, see below);
//   - the directory the file is really in must be that directory, or under it when the route serves a tree (`nested`, the site
//     directory, which may itself be a link in a deployment). A link between two directories inside the site that stays inside
//     it is fine; one that leaves it is not.
function documentDirIsIntended(file, root, { nested = false } = {}) {
  try {
    if (!nested && !rootIsPlainDirectory(root)) return false;
    const intended = fs.realpathSync(root);
    const actual = fs.realpathSync(path.dirname(file));
    return actual === intended || (nested && actual.startsWith(intended.endsWith(path.sep) ? intended : intended + path.sep));
  } catch { return false; }
}

// A regular file that is not a link, in the directory it was meant to be in. lstat, not stat: a link is never chosen.
// A hard link (st_nlink > 1) is deliberately accepted: trips provisioned before #706 have each document hard-linked from the
// control plane's store, and refusing them would break those live trips' documents. A hard link cannot leave the filesystem
// and only someone who can already write the store can make one.
function isPlainDocument(file, root, options) {
  try { return fs.lstatSync(file).isFile() && documentDirIsIntended(file, root, options); } catch { return false; }
}

// A request-derived path in a log line is JSON-quoted, so a name carrying a newline or a NUL cannot forge a log line.
const logged = (filePath) => JSON.stringify(String(filePath));

// Errors that mean "there is no such file", whether the cause is the file or the name asked for (a NUL byte, a name longer than
// the filesystem allows). The base answered 404 for all of them. EACCES and the like are the site's own fault and stay 500.
const NO_SUCH_FILE = new Set(['ENOENT', 'ELOOP', 'ENOTDIR', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE', 'ERR_INVALID_ARG_TYPE']);

// Opens `filePath` for reading if, and only if, it is a regular file, not a link, really in `root`.
// Returns { fd } — the caller owns it — or { status, error } to send as JSON. The path and errno are never in `error`.
function openDocument(filePath, root, { nested = false } = {}) {
  if (typeof root !== 'string' || root === '') throw new Error('a document is served from a named directory; none was given');
  const notFound = { status: 404, error: 'not found' };
  if (!documentDirIsIntended(filePath, root, { nested })) {
    // Silence here would hide a deployment whose document directory is a link (every document would 404 with nothing to read).
    console.error(`document refused (not in its directory): ${logged(filePath)}`);
    return notFound;
  }
  // O_NOFOLLOW: a link as the last component fails with ELOOP instead of being followed. O_NONBLOCK so that a FIFO planted in
  // the store cannot hold the request open waiting for a writer; it does nothing to a regular file.
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (error.code === 'ELOOP') console.error(`document refused (a link): ${logged(filePath)}`);
    if (NO_SUCH_FILE.has(error.code)) return notFound;
    // A mode the site's uid cannot read, a store that went away: one request fails.
    console.error(`document read failed (${error.code || 'error'}): ${logged(filePath)}`);
    return { status: 500, error: 'could not read the document' };
  }
  try {
    if (!fs.fstatSync(fd).isFile()) { fs.closeSync(fd); return notFound; }
  } catch {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    return { status: 500, error: 'could not read the document' };
  }
  return { fd };
}

// Streams an opened descriptor to the client. A read that fails part-way must not take the process down (an unhandled 'error'
// event on a stream exits it; first vm-container run, 2026-11-28): answer the one request, never with the path or errno.
// `headers` are removed again if the failure comes before the first byte, so an error is not a download.
function streamDocument(res, fd, filePath, headers) {
  const stream = fs.createReadStream(null, { fd });
  stream.on('error', (error) => {
    console.error(`document read failed (${error.code || 'error'}): ${logged(filePath)}`);
    if (res.headersSent) return res.destroy();
    for (const header of headers) res.removeHeader(header);
    return error.code === 'ENOENT'
      ? res.status(404).json({ error: 'not found' })
      : res.status(500).json({ error: 'could not read the document' });
  });
  res.on('close', () => stream.destroy());
  return stream.pipe(res);
}

module.exports = { rootIsPlainDirectory, documentDirIsIntended, isPlainDocument, openDocument, streamDocument };
