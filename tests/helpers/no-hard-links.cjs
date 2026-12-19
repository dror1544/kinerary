// Fault injection for a server child (NODE_OPTIONS=--require=<this file>): every hard link fails as it does on a volume that cannot link
// across devices (EXDEV), so the album's name for a web-chat photo has to be a separate copy.
const fs = require('fs');
fs.linkSync = () => { const error = new Error('EXDEV: cross-device link not permitted (injected)'); error.code = 'EXDEV'; throw error; };
