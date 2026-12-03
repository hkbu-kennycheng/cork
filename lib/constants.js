'use strict';

// Legacy Node.js `constants` module: flat merge of os, fs, and crypto constants.
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const constants = {};
if (os && os.constants) {
  if (os.constants.errno) Object.assign(constants, os.constants.errno);
  if (os.constants.signals) Object.assign(constants, os.constants.signals);
  if (os.constants.priority) Object.assign(constants, os.constants.priority);
}
if (fs && fs.constants) Object.assign(constants, fs.constants);
if (crypto && crypto.constants) Object.assign(constants, crypto.constants);

module.exports = constants;
