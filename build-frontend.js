const fs = require('fs');
const path = require('path');

const config = {
  serverUrl: process.env.DUO_SERVER_URL || '',
  callUrl: process.env.MIROTALK_URL || ''
};
const safeConfig = JSON.stringify(config).replace(/</g, '\\u003c');
const outputPath = path.join(__dirname, 'public', 'runtime-config.js');

fs.writeFileSync(outputPath, `window.DUO_CONFIG = Object.freeze(${safeConfig});\n`);
console.log('DuoPrivate frontend configuration generated.');
