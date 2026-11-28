// Static check (no browser): the label dialog must not close on a click outside the box; only the Close button closes it.
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../../web/label-dialog.js'), 'utf8');
const closesOnBackdrop = /back\.addEventListener\(\s*'(click|mousedown|mouseup|pointerdown)'/.test(src) || /target\s*===\s*back/.test(src);
console.log(closesOnBackdrop ? 'FAIL label dialog closes on a click outside the box' : 'PASS label dialog stays open on a click outside the box');
process.exit(closesOnBackdrop ? 1 : 0);
