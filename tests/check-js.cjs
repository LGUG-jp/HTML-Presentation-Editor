const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Script } = require('node:vm');

const file = path.join(__dirname, '..', 'html-presentation-editor.html');
const html = fs.readFileSync(file, 'utf8');
const opener = '<script>';
const start = html.indexOf(opener);
const end = html.lastIndexOf('</script>');
assert.ok(start >= 0 && end > start, 'The editor script was not found');
const lineOffset = html.slice(0, start).split('\n').length - 1;
new Script(html.slice(start + opener.length, end), { filename: file, lineOffset });
